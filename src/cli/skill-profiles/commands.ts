import { realpath } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import type { CommandInvocation, CommandStreams } from '../contracts.ts';
import { SetupContext, setupPaths } from '../setup/context.ts';
import type { WindowsSandboxBackend } from '../runtime/sandbox.ts';
import { discoverSkills } from './catalog.ts';
import { FileSkillProfiles, type LaunchPreferences } from './store.ts';
import { skillLaunchOptions } from './launch-options.ts';
import { inspectProfiles, profileHelp, requireProfile } from './inspect.ts';
import { profileSkillRules, type SkillProfile } from './model.ts';
import { editProfiles, pickProfile, type EditorPorts } from './tui.ts';

async function profilePorts(invocation: CommandInvocation, streams: CommandStreams,
  discovery: readonly string[] = []): Promise<EditorPorts & { store: FileSkillProfiles; cwd: string }> {
  const cwd = await realpath(invocation.cwd);
  const ownershipHelper = process.platform === 'win32' ? fileURLToPath(new URL('./native/gestalt-owned-process.exe', import.meta.url)) : undefined;
  const paths = await setupPaths(invocation.environment, ownershipHelper);
  const context = new SetupContext(invocation, streams, paths, '1');
  const store = new FileSkillProfiles(context);
  return {
    store, cwd, list: () => store.list(), defaults: () => store.defaults(cwd),
    ...(store.customHome ? { fromDefault: (name: string) => store.fromDefault(name) } : {}),
    discover: () => discoverSkills({ ...invocation, cwd }, streams, discovery),
    save: profile => store.save(profile), delete: name => store.delete(name),
  };
}

/** Start the standalone editor in the current Codex workspace. */
export async function manageSkillProfiles(invocation: CommandInvocation, streams: CommandStreams,
  interactive: boolean): Promise<number> {
  if (invocation.argv.length && ['--help', '-h'].includes(invocation.argv[0]!)) {
    await streams.stdout(Buffer.from(profileHelp));
    return 0;
  }
  if (invocation.argv.length) return inspectProfiles(invocation.argv, await profilePorts(invocation, streams), streams);
  if (!interactive) throw new Error('The skill-profile manager requires an interactive terminal.');
  await editProfiles(await profilePorts(invocation, streams));
  return 0;
}

/** Build a launch-only override. Existing Codex flags and config files stay intact. */
export async function prepareProfileLaunch(invocation: CommandInvocation, streams: CommandStreams,
  interactive: boolean, logins?: { account: string; names(): Promise<string[]>; select(name: string): void }): Promise<{ argv: readonly string[]; skillRules?: string; windowsSandbox?: WindowsSandboxBackend } | undefined> {
  const options = skillLaunchOptions(invocation.argv, invocation.cwd);
  const launch = { argv: options.argv };
  if (!options.profile && (!options.prompt || !interactive)) return launch;
  const ports = await profilePorts({ ...invocation, cwd: options.cwd }, streams, options.discovery);
  let profile: SkillProfile | undefined;
  let windowsSandbox: WindowsSandboxBackend | undefined;
  let account = logins?.account ?? 'default';
  let preferences: LaunchPreferences | undefined;
  if (options.profile) {
    profile = requireProfile(await ports.list(), options.profile);
  } else {
    const accounts = await logins?.names() ?? [account];
    preferences = await ports.store.preferences(ports.cwd);
    while (true) {
      const choice = await pickProfile(await ports.list(), process.platform === 'win32' && !options.explicitWindowsSandbox,
        { ...preferences, cwd: ports.cwd, accounts, account, explicitSandbox: options.explicitWindowsSandbox,
          suggested: preferences.account ?? account });
      if (!choice) return undefined;
      if (choice.kind === 'account') {
        if (logins && accounts.includes(choice.name) && choice.name !== account) {
          logins.select(choice.name);
          account = choice.name;
        }
        continue;
      }
      if (choice.kind === 'manage') { await editProfiles(ports); continue; }
      profile = choice.kind === 'profile' ? choice.profile : undefined;
      windowsSandbox = choice.windowsSandbox;
      break;
    }
  }
  const catalog = await ports.discover();
  if (preferences) {
    const next = { ...preferences, profile: profile?.name ?? ':none', account,
      ...(windowsSandbox ? { sandbox: windowsSandbox } : {}) };
    if (preferences.profile !== next.profile || preferences.account !== account || preferences.sandbox !== next.sandbox) {
      try { await ports.store.remember(ports.cwd, next); }
      catch { await streams.stderr(Buffer.from('gestalt: Could not remember workspace preferences. Check permissions with gestalt doctor.\n')); }
    }
  }
  const effective = profileSkillRules(catalog.skills, profile?.skills);
  for (const warning of catalog.warnings) await streams.stderr(Buffer.from(`gestalt: ${warning.replace(/[\r\n\x1b]/g, ' ')}\n`));
  for (const skill of effective.missing) await streams.stderr(Buffer.from(`gestalt: skill profile entry is missing and disabled: ${skill.path}\n`));
  return { ...launch, skillRules: JSON.stringify(effective.rules), ...(windowsSandbox ? { windowsSandbox } : {}) };
}
