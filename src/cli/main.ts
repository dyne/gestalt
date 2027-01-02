#!/usr/bin/env node
import type { Writable } from 'node:stream';
import { execFileSync } from 'node:child_process';
import { existsSync, realpathSync, statSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { runCli } from './dispatch.ts';
import type { Bytes, CommandInvocation, CommandStreams, OwnedProcessPort } from './contracts.ts';
import { createSetupHandlers } from './setup/commands.ts';
import { createRuntimeHandlers } from './runtime/index.ts';
import type { WindowsSandboxBackend } from './runtime/sandbox.ts';
import { selectInteractiveRuntime } from './platform/interactive.ts';
import { setupPaths } from './setup/context.ts';
import { checkSkillProfileDirectories } from './skill-profiles/directories.ts';
import { assertLegacyCodexInstallation } from './accounts/runtime.ts';
export { scratchHookHandler as associateSessionScratch } from './runtime/scratch.ts';
export const SESSION_SCRATCH_API_VERSION = 1;

declare const GESTALT_BUILD_VERSION: string;
declare const GESTALT_BUILD_ORG_PLAN_GOAL: string;
declare const GESTALT_BUILD_HELP: string;
export const UPDATED_MANAGER_API_VERSION = 1;
export const UPDATED_MANAGER_API_CAPABILITIES = ['host-filesystem-v1', 'async-owned-commands-v1', 'cancellation-v1'] as const;

// The installed Windows entry and its continuation each bind their own
// packaged helper. Unbundled handler callers can omit this binding.
function packagedWindowsHelper(): string | undefined {
  return process.platform === 'win32' ? fileURLToPath(new URL('./native/gestalt-owned-process.exe', import.meta.url)) : undefined;
}

/** Versioned host-side handoff. Filesystem orchestration never enters a mapped
 * user namespace; only the injected external command capability does. */
export async function continueUpdatedManager(invocation: CommandInvocation, streams: CommandStreams,
  options: { readonly commands: OwnedProcessPort & { readonly apiVersion: number }; readonly signal: AbortSignal }) {
  if (options.commands?.apiVersion !== 1 || typeof options.commands.launch !== 'function' ||
      !options.signal || invocation.argv[0] !== '__updated-manager') throw new Error('invalid managed updated-manager handoff');
  let unknown = false;
  const metadata = { version: GESTALT_BUILD_VERSION, help: GESTALT_BUILD_HELP };
  const status = await runCli({ argv: [...invocation.argv], cwd: invocation.cwd, environment: { ...invocation.environment } }, streams,
    metadata, createSetupHandlers(metadata, undefined, false, { commands: options.commands, signal: options.signal, unknown: () => { unknown = true; } },
      process.platform, packagedWindowsHelper()));
  return { apiVersion: UPDATED_MANAGER_API_VERSION, status, ownership: { kind: unknown ? 'unknown' : 'released' } };
}

function write(stream: Writable, bytes: Bytes): Promise<void> {
  return new Promise((resolve, reject) => {
    stream.write(bytes, error => error ? reject(error) : resolve());
  });
}

export async function main(): Promise<number> {
  const streams: CommandStreams = {
    stdin: process.stdin,
    stdout: bytes => write(process.stdout, bytes),
    stderr: bytes => write(process.stderr, bytes),
  };
  const interactive = Boolean(process.stdin.isTTY && process.stdout.isTTY);
  const subcommand = process.argv[2];
  let argv = process.argv.slice(2);
  if (subcommand === '/org-plan-goal' || (subcommand === 'cli' && argv[1] === '/org-plan-goal')) {
    const args = argv.slice(subcommand === 'cli' ? 2 : 1);
    if (args.length !== 1) throw new Error('usage: gestalt cli /org-plan-goal PLAN.org');
    const path = realpathSync(args[0]!);
    if (!/\.org$/i.test(path) || !statSync(path).isFile()) throw new Error('select an existing .org file');
    await streams.stdout(Buffer.from('/goal ' + GESTALT_BUILD_ORG_PLAN_GOAL.replace('{plan}', () => JSON.stringify(path)) + '\n'));
    return 0;
  }
  const topic = subcommand === 'help' ? argv[1] : argv.length === 2 && ['--help', '-h'].includes(argv[1]!) ? subcommand : undefined;
  if (topic === 'cli' || topic === 'skill-profiles') {
    const { cliHelp, profileHelp } = await import('./skill-profiles/inspect.ts');
    await streams.stdout(Buffer.from(topic === 'cli' ? cliHelp : profileHelp));
    return 0;
  }
  if (subcommand === 'help' && topic && /^[a-z][a-z-]*$/.test(topic)) {
    const commands = GESTALT_BUILD_HELP.split('Commands:\n')[1]?.split('\n\n')[0] ?? '';
    const entries = commands.split(/\n(?=  \S)/).filter(entry => entry.trimStart().split(/\s/)[0] === topic);
    if (entries.length) {
      await streams.stdout(Buffer.from(`Usage: gestalt ${topic} [options]\n\n${entries.join('\n')}\n`));
      return 0;
    }
  }
  const environment = { ...process.env };
  delete environment.GESTALT_LAUNCH_SKILL_RULES;
  const unixLauncher = fileURLToPath(new URL('./legacy/gestalt', import.meta.url));
  let account = 'default';
  const baseEnvironment = { ...environment };
  function selectLogin(name: string, admin: string[] = []) {
    environment.CODEX_HOME = execFileSync(unixLauncher, ['__local-login', 'select', name, ...admin],
      { encoding: 'utf8', env: baseEnvironment, stdio: ['ignore', 'pipe', 'inherit'] });
    account = name;
    for (const key of ['OPENAI_API_KEY', 'CODEX_API_KEY', 'CODEX_ACCESS_TOKEN', 'OPENAI_ACCESS_TOKEN']) {
      if (name === 'default' && baseEnvironment[key] !== undefined) environment[key] = baseEnvironment[key];
      else delete environment[key];
    }
  }
  const explicitAccount = argv[1] === '--account' || argv[1]?.startsWith('--account=');
  // Select before skill discovery, which itself calls Codex. Both Unix
  // distributions use the same local profile resolver and downgrade fence.
  if (subcommand === 'cli' && process.platform !== 'win32' &&
      (argv[1] === '--account' || argv[1]?.startsWith('--account='))) {
    const separate = argv[1] === '--account';
    const name = separate ? argv[2] : argv[1]!.slice('--account='.length);
    if (!name) throw new Error('usage: gestalt cli --account NAME|list');
    const rest = argv.slice(separate ? 3 : 2);
    const paths = await setupPaths(environment);
    await assertLegacyCodexInstallation(environment, rest, paths.gestaltHome);
    if (name === 'list') {
      process.execve!(unixLauncher, [unixLauncher, 'cli', ...argv.slice(1)], process.env);
      throw new Error('Could not launch account list');
    }
    const args = rest[0] === '--' ? rest.slice(1) : rest;
    const admin = args[0] === 'login' || args[0] === 'logout' ? args.slice(0, 2) : [];
    try { selectLogin(name, admin); } catch { return 1; }
    argv = ['cli', ...rest];
  }
  if (['cli', '__cli-owned', '__codex-app-server', 'install', 'update', 'update-restart', '__update-restart-worker', 'codex'].includes(subcommand ?? '')) {
    const paths = await setupPaths(environment);
    await assertLegacyCodexInstallation(environment, argv.slice(1), paths.gestaltHome, subcommand === '__cli-owned');
  }
  let windowsSandbox: WindowsSandboxBackend | undefined;
  if (subcommand === 'doctor') {
    const paths = await setupPaths(environment);
    await checkSkillProfileDirectories(paths.gestaltHome);
  }
  if (subcommand === 'skill-profiles' || subcommand === 'cli') {
    const { manageSkillProfiles, prepareProfileLaunch } = await import('./skill-profiles/commands.ts');
    const request = { argv: argv.slice(1), cwd: process.cwd(), environment };
    if (subcommand === 'skill-profiles') return manageSkillProfiles(request, streams, interactive);
    const logins = {
      account,
      async names() {
        if (explicitAccount || process.platform === 'win32') return [account];
        const paths = await setupPaths(baseEnvironment);
        if (!existsSync(paths.codexHome + '.accounts')) return [account];
        const result = execFileSync(unixLauncher, ['__local-login', 'list', '--json'],
          { encoding: 'utf8', env: baseEnvironment, stdio: ['ignore', 'pipe', 'inherit'] });
        const rows: { label: string; status: string }[] = JSON.parse(result).accounts;
        return [...new Set([account, ...rows.filter(row => row.status === 'active').map(row => row.label)])];
      },
      select: selectLogin,
    };
    const prepared = await prepareProfileLaunch(request, streams, interactive, logins);
    if (!prepared) return 130;
    argv = [subcommand, ...prepared.argv];
    if (prepared.skillRules) environment.GESTALT_LAUNCH_SKILL_RULES = prepared.skillRules;
    windowsSandbox = prepared.windowsSandbox;
  }
  // A direct Unix entry replaces itself before reading stdin or acquiring any
  // persistent JS-owned resource. An optional picker has already closed; the
  // legacy launcher retains its private-fd, sandbox and cleanup contracts.
  if (process.platform === 'linux' || process.platform === 'darwin') {
    const selected = selectInteractiveRuntime({ legacyManager: unixLauncher });
    if (selected.kind === 'unix-compatibility') selected.exec({ argv, cwd: process.cwd(), environment });
  }
  const metadata = { version: GESTALT_BUILD_VERSION, help: GESTALT_BUILD_HELP };
  const ownershipHelper = packagedWindowsHelper();
  return runCli({ argv, cwd: process.cwd(), environment }, streams,
    metadata, { ...createSetupHandlers(metadata, undefined, false, undefined, process.platform, ownershipHelper),
      ...createRuntimeHandlers(metadata, interactive && process.platform === 'win32', ownershipHelper, windowsSandbox) });
}

// A digest-qualified import by an updating instance must have no CLI effects.
function invokedDirectly(): boolean {
  try { return Boolean(process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href); }
  catch { return false; }
}
if (invokedDirectly()) {
  main().then(code => { process.exitCode = code; }).catch(error => {
    console.error(`gestalt: ${error instanceof Error ? error.message : 'CLI failed'}`);
    process.exitCode = 1;
  });
}
