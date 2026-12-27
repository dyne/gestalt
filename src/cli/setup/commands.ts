import path from 'node:path';
import { updateComponents, type CommandHandler, type OwnedProcessPort } from '../contracts.ts';
import type { CliMetadata, CommandHandlers } from '../dispatch.ts';
import { setupAgents } from './agents.ts';
import { CommandFailure, optionalStat, setupPaths, SetupContext } from './context.ts';
import { installMobile, mobileHostSupport } from './mobile.ts';
import { updateManager } from './manager-update.ts';
import { retireManagedConfiguration } from './retirement.mjs';
import { restartWorker, scheduleRestart } from './restart.ts';
import { scratchEnvironment } from './scratch-context.mjs';
import { manageSkills } from '../runtime/skills-owner.mjs';
import { DiagnosticContext, doctor, version } from '../runtime/diagnostics.ts';
import { installWindowsSerena } from '../runtime/serena/windows-install.ts';
import { codexHelp, maintainCodex } from './codex.ts';
import { assertLegacyCodexInstallation } from '../accounts/runtime.ts';

export type UpdateComponent = typeof updateComponents[number];
export interface UpdateOptions { readonly component: UpdateComponent; readonly extra: boolean; readonly help: boolean }
const retirement = 'Xerj has been retired; run gestalt update to migrate managed configuration. User data is retained.';
export function parseUpdateOptions(argv: readonly string[]): UpdateOptions {
  let component: string = 'all', selected = false, extra = false;
  for (let index = 0; index < argv.length; index++) {
    const token = argv[index]!;
    if (token === 'xerj') throw new Error(retirement);
    if (token === '--extra-skills') { extra = true; continue; }
    if (token === '--help' || token === '-h') return { component: component as UpdateComponent, extra, help: true };
    if (token === '--component') {
      if (!argv[index + 1]) throw new Error('--component requires all, gestalt, mobile, serena, playwright, or codex');
      if (selected) throw new Error('select only one update component');
      component = argv[++index]!; selected = true;
    } else if (updateComponents.some(name => name === token)) {
      if (selected) throw new Error('select only one update component');
      component = token; selected = true;
    } else throw new Error(`unknown update option or component: ${token} (run 'gestalt update --help')`);
  }
  if (component === 'xerj') throw new Error(retirement);
  if (!updateComponents.some(name => name === component)) throw new Error(`unknown update component: ${component} (choose all, gestalt, mobile, serena, playwright, or codex)`);
  if (extra && !['all', 'gestalt'].includes(component)) throw new Error('--extra-skills requires the all or gestalt update component');
  return { component: component as UpdateComponent, extra, help: false };
}
export function parseSetupOptions(argv: readonly string[]): { extra: boolean; help: boolean } {
  let extra = false;
  for (const token of argv) {
    if (token === '--extra-skills') extra = true;
    else if (token === '--help' || token === '-h') return { extra, help: true };
    else throw new Error(`unknown setup option: ${token}`);
  }
  return { extra, help: false };
}
export interface SetupOperations {
  agents(context: SetupContext, mode: 'install' | 'upgrade', extra: boolean): Promise<void>;
  skills(context: SetupContext, mode: 'install' | 'update'): Promise<void>;
  mobile(context: SetupContext): Promise<unknown>;
  manager(context: SetupContext, argv: readonly string[], resumed: boolean): Promise<boolean>;
  component(context: SetupContext, component: 'serena' | 'playwright'): Promise<void>;
  codex?(context: SetupContext, required: boolean): Promise<void>;
  diagnostics?(context: SetupContext): Promise<void>;
}
const defaults: SetupOperations = {
  agents: setupAgents,
  skills: async (context, mode) => {
    await context.require('git');
    const unlisten = context.listen();
    try { await manageSkills(context, mode); }
    finally { unlisten(); }
  },
  mobile: context => installMobile(context), manager: updateManager,
  component: async (context, component) => {
    if (process.platform !== 'win32' || component !== 'serena')
      throw new Error(`native ${component} update is not available in this development artifact`);
    const unlisten = context.listen();
    try { await installWindowsSerena(context, 'latest'); }
    finally { unlisten(); }
  },
  diagnostics: runUpdateDiagnostics,
  codex: (context, required) => maintainCodex(context, 'update', required),
};

/** Report readiness after update while keeping probes in the setup command owner. */
async function runUpdateDiagnostics(context: SetupContext): Promise<void> {
  await context.log('running post-update diagnostics');
  const stopListening = context.listen();
  let diagnostic: DiagnosticContext | undefined;
  try {
    diagnostic = new DiagnosticContext(context.paths, { ...context.invocation, environment: context.environment },
      context.streams, await context.managedCommands(), true);
    if (await doctor(diagnostic, [], { version: context.version }) !== 0)
      await context.log('post-update diagnostics reported a problem; see the checks above');
  } catch (error) {
    await context.log(`post-update diagnostics could not complete: ${error instanceof Error ? error.message : String(error)}`);
  } finally {
    await diagnostic?.commands.stop();
    stopListening();
  }
  context.check();
}

function deferredSelection(component: string, platform: NodeJS.Platform): string | undefined {
  if (platform !== 'win32' || !['serena', 'playwright', 'mobile'].includes(component)) return;
  const prerequisite = component === 'mobile' ? mobileHostSupport(platform).prerequisite
    : `use an existing supported Unix Gestalt installation for ${component}`;
  return `native ${component} support is deferred in this core release; ${prerequisite}`;
}
function requireSelection(component: string, platform: NodeJS.Platform): void {
  const message = deferredSelection(component, platform);
  if (message) throw new Error(message);
}
async function optionalMobile(context: SetupContext, operations: SetupOperations, platform: NodeJS.Platform): Promise<unknown> {
  const support = mobileHostSupport(platform);
  if (support.supported) return operations.mobile(context);
  await context.log(`Mobile omitted: ${support.prerequisite}; Gestalt CLI and Agents remain available`);
  return false;
}
function deferredPlaywright(context: SetupContext, platform: NodeJS.Platform): Promise<void> {
  return context.log(`Playwright omitted: ${deferredSelection('playwright', platform)}`);
}

// Platform is an internal composition input, never a CLI/environment override.
// Omitted callers retain the actual host policy and existing Unix operations.
export async function runInstall(context: SetupContext, extra: boolean, operations: SetupOperations = defaults,
  platform: NodeJS.Platform = process.platform): Promise<void> {
  await context.prepareHomes();
  await operations.skills(context, 'install');
  await operations.agents(context, 'install', extra);
  const mobile = await optionalMobile(context, operations, platform);
  if (platform === 'win32') {
    await context.log('Serena is optional; use gestalt serena install');
    await deferredPlaywright(context, platform);
  }
  await context.log(mobile === false ? "installation complete; run 'gestalt doctor', then 'gestalt cli'"
    : "installation complete; run 'gestalt doctor', then 'gestalt cli' or 'gestalt mobile'");
}

export async function runUpdate(context: SetupContext, options: UpdateOptions, originalArgv: readonly string[],
  resumed: boolean, operations: SetupOperations = defaults, platform: NodeJS.Platform = process.platform): Promise<boolean> {
  if (options.component !== 'serena') requireSelection(options.component, platform);
  if (options.component === 'codex') {
    await operations.codex?.(context, true);
    context.check();
    return false;
  }
  if (options.component === 'mobile') {
    await operations.mobile(context);
    await context.log('update complete (mobile)');
    context.check();
    return false;
  }
  if (options.component === 'all' || options.component === 'gestalt') {
    if (await operations.manager(context, originalArgv, resumed)) return true;
    if (options.component === 'all') await operations.codex?.(context, false);
    await context.prepareHomes();
    // Retire only proven managed configuration; user data and binaries survive.
    for (const notice of retireManagedConfiguration(context.paths.codexHome, context.paths.gestaltHome, context.paths.manager))
      await context.log(`Xerj retirement: ${notice} preserved; review legacy Xerj entries/processes manually, then retry update. User data and binaries are retained.`);
    await operations.skills(context, 'update');
    await operations.agents(context, 'upgrade', options.extra);
    const mobile = await optionalMobile(context, operations, platform);
    const summary = mobile === false ? 'Agents, optional skills, and context-mode' : 'Agents, optional skills, Mobile, and context-mode';
    await context.log(context.environment.GESTALT_MANAGER_DISTRIBUTION === 'npm'
      ? `${summary} are up to date; update the manager with npm install -g @jaromil/gestalt@latest --foreground-scripts`
      : `manager, ${summary} are up to date`);
  }
  for (const component of ['serena', 'playwright'] as const) {
    if (platform === 'win32') {
      if (component === 'serena') {
        if (options.component === 'serena') await operations.component(context, component);
        else if (options.component === 'all') await context.log('Use gestalt serena update to update Serena separately');
      } else if (options.component === 'all') await deferredPlaywright(context, platform);
      continue;
    }
    if (options.component === component || (options.component === 'all' && await optionalStat(path.join(context.paths.gestaltHome, component, 'active.json'))))
      await operations.component(context, component);
    else if (options.component === 'all') await context.log(component === 'serena'
      ? 'skipping Serena (not installed; use gestalt update serena to install)' : 'skipping Playwright (not installed; use gestalt playwright install)');
  }
  if (options.component === 'all' || options.component === 'gestalt') await operations.diagnostics?.(context);
  await context.log(`update complete (${options.component})`);
  // Match the native version command's metadata-only inventory.
  await version(new DiagnosticContext(context.paths, { ...context.invocation, environment: context.environment }, context.streams), context);
  context.check();
  return false;
}

export interface ManagedSetup {
  readonly commands: OwnedProcessPort;
  readonly signal: AbortSignal;
  unknown(): void;
}
export function createSetupHandlers(metadata: CliMetadata, operations: SetupOperations = defaults, resumed = false,
  managed?: ManagedSetup, platform: NodeJS.Platform = process.platform, ownershipHelper?: string): CommandHandlers {
  const selectionGuard = (handler: CommandHandler, allowSerena = false): CommandHandler => async (invocation, streams) => {
    // Refuse named deferred actions before scratch validation, setup paths or
    // context construction. Help and retired-option parsing retain their rules.
    if (!invocation.argv.some(token => ['--help', '-h', 'xerj'].includes(token))) {
      for (const token of invocation.argv) {
        const component = token.startsWith('--component=') ? token.slice('--component='.length) : token;
        if (allowSerena && component === 'serena') continue;
        const message = deferredSelection(component, platform);
        if (message) { await streams.stderr(Buffer.from(`gestalt: ${message}. No profile or installation was changed.\n`)); return 1; }
      }
    }
    return handler(invocation, streams);
  };
  const wrap = (command: string, body: (context: SetupContext, argv: readonly string[]) => Promise<number>): CommandHandler => async (invocation, streams) => {
    let context: SetupContext | undefined;
    try {
      const environment = scratchEnvironment(invocation.environment);
      const paths = await setupPaths(environment, ownershipHelper);
      await assertLegacyCodexInstallation(environment, invocation.argv, paths.gestaltHome);
      context = new SetupContext({ ...invocation, environment }, streams, paths, metadata.version,
        managed?.commands, managed?.signal);
      context.check();
      return await body(context, invocation.argv);
    } catch (error) {
      await streams.stderr(Buffer.from(`gestalt: ${error instanceof Error ? error.message : `${command} failed`}\n`));
      return error instanceof CommandFailure ? error.status : 1;
    } finally {
      if (context) {
        await context.stopActive();
        if (!context.canRollback()) managed?.unknown();
      }
    }
  };
  return {
    codex: wrap('codex', async (context, argv) => {
      if (!argv.length || (argv.length === 1 && ['help', '-h', '--help'].includes(argv[0]!))) {
        await context.streams.stdout(Buffer.from(codexHelp)); return 0;
      }
      const [action] = argv;
      if (argv.length !== 1 || (action !== 'version' && action !== 'doctor' && action !== 'update'))
        throw new Error(codexHelp.trim());
      await maintainCodex(context, action);
      return 0;
    }),
    agents: wrap('agents', async (context, argv) => {
      if (!argv.length || (argv.length === 1 && ['help', '-h', '--help'].includes(argv[0]!))) {
        await context.streams.stdout(Buffer.from('Usage: gestalt agents install|update\nInstall or reconcile Gestalt Agents and their context-mode runtime.\n')); return 0;
      }
      if (argv.length !== 1 || !['install', 'update'].includes(argv[0]!)) throw new Error('usage: gestalt agents install|update');
      await operations.agents(context, argv[0] === 'install' ? 'install' : 'upgrade', false); return 0;
    }),
    install: selectionGuard(wrap('install', async (context, argv) => {
      const options = parseSetupOptions(argv);
      if (options.help) { await context.streams.stdout(Buffer.from(metadata.help)); return 0; }
      await runInstall(context, options.extra, operations, platform); return 0;
    })),
    update: selectionGuard(wrap('update', async (context, argv) => {
      const options = parseUpdateOptions(argv);
      if (options.help) { await context.streams.stdout(Buffer.from(metadata.help)); return 0; }
      await runUpdate(context, options, ['update', ...argv], resumed, operations, platform); return 0;
    }), true),
    'update-restart': selectionGuard(wrap('update-restart', async (context, argv) => {
      const options = parseUpdateOptions(argv);
      if (options.help) { await context.streams.stdout(Buffer.from(metadata.help)); return 0; }
      await scheduleRestart(context, options.component, options.extra); return 0;
    })),
    '__updated-manager': async (invocation, streams) => {
      const [command, ...argv] = invocation.argv;
      const handlers = createSetupHandlers(metadata, operations, true, managed, platform, ownershipHelper);
      const handler = command && Object.hasOwn(handlers, command) ? handlers[command as keyof CommandHandlers] : undefined;
      if (!handler || command === '__updated-manager') { await streams.stderr(Buffer.from('gestalt: invalid updated-manager continuation\n')); return 1; }
      return handler({ ...invocation, argv }, streams);
    },
    '__update-restart-worker': wrap('__update-restart-worker', async (context, argv) =>
      restartWorker(context, argv, (worker, component, extra) => runUpdate(worker,
        parseUpdateOptions([component, ...(extra ? ['--extra-skills'] : [])]), ['__update-restart-worker', ...argv], resumed, operations, platform))),
  };
}
