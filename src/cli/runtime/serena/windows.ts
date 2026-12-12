import { createHash, randomUUID } from 'node:crypto';
import { rm } from 'node:fs/promises';
import path from 'node:path';
import type { CommandHandler } from '../../contracts.ts';
import type { CliMetadata } from '../../dispatch.ts';
import { CommandFailure, SetupContext, setupPaths } from '../../setup/context.ts';
import { RuntimeCommands, resultStatus } from '../commands.ts';
import { scratchEnvironment } from '../scratch-runtime.mjs';
import { canonicalSerenaWorkspace, mcpArguments, probeSerena, serenaArguments, serenaEnvironment, type SerenaReport } from './backend.ts';
import { installedWindowsSerena, installWindowsSerena, stableVersion, verifyWindowsSerena } from './windows-install.ts';

const help = `Usage: gestalt serena <command> [options]

  install                         Install Serena and register it with Codex.
  update [VERSION] [--prune-offline]
                                  Update Serena and optionally remove inactive releases after shutdown.
  version                         Print the installed Serena version.
  doctor [--cwd ROOT] [--json]     Check the install, MCP server and optional project language service.
  index --cwd ROOT                Warm Serena's project symbol caches.
  mcp --cwd ROOT                  Run Serena over MCP stdio.
`;

type SerenaCommand =
  | { kind: 'help' }
  | { kind: 'install' }
  | { kind: 'version' }
  | { kind: 'update'; version: string; prune: boolean }
  | { kind: 'doctor'; directory: string | null; json: boolean }
  | { kind: 'index' | 'mcp'; directory: string };

export function parseWindowsSerena(argv: readonly string[]): SerenaCommand {
  const [action = 'help', ...args] = argv;
  if (!args.length) {
    if (['help', '-h', '--help'].includes(action)) return { kind: 'help' };
    if (['version', '-V', '--version'].includes(action)) return { kind: 'version' };
    if (action === 'install') return { kind: 'install' };
  }
  if (action === 'update') {
    const prune = args.at(-1) === '--prune-offline';
    const positionals = prune ? args.slice(0, -1) : args;
    const version = positionals[0] ?? 'latest';
    if (positionals.length <= 1 && (version === 'latest' || stableVersion.test(version))) return { kind: 'update', version, prune };
  }
  if (action === 'doctor' || action === 'index' || action === 'mcp') {
    let directory = null, json = false;
    for (let i = 0; i < args.length; i++) {
      if (args[i] === '--cwd' && !directory && args[i + 1] && !args[i + 1]!.startsWith('--')) directory = args[++i]!;
      else if (action === 'doctor' && args[i] === '--json' && !json) json = true;
      else throw new Error(help.trimEnd());
    }
    if (action === 'doctor') return { kind: action, directory, json };
    if (directory) return { kind: action, directory };
  }
  throw new Error(help.trimEnd());
}

async function doctorSerena(context: SetupContext, directory: string | null, json: boolean): Promise<number> {
  let report: SerenaReport = { installed: false, connected: false, projectReady: directory ? false : null, reason: 'not-installed' };
  try {
    const installation = await installedWindowsSerena(context);
    if (installation) {
      report.reason = 'invalid-installation';
      const { storage, active } = installation;
      const runtime = await verifyWindowsSerena(context, storage, active);
      report.installed = true;
      report.reason = 'connection-failed';
      const workspace = directory && await canonicalSerenaWorkspace(path.resolve(context.invocation.cwd, directory));
      const state = path.join(storage.root, `doctor-${randomUUID()}`);
      await storage.createDirectory(state);
      try {
        const environment = serenaEnvironment(context.environment, runtime.uv, runtime.pythonInstallDir, state);
        report = await probeSerena(context, runtime.python, environment, workspace);
      } finally { if (context.canRollback()) await rm(state, { recursive: true }); }
    }
  } catch (error) {
    if (report.reason === 'not-installed') report.reason = 'invalid-installation';
    await context.log(`Serena doctor: ${error instanceof Error ? error.message : String(error)}`);
  }
  await context.streams.stdout(Buffer.from(json ? JSON.stringify(report) + '\n' : [
    'Serena installed'.padEnd(24) + (report.installed ? 'yes' : 'no'),
    'Serena connected'.padEnd(24) + (report.connected ? 'yes' : 'no'),
    'Serena project-ready'.padEnd(24) + (report.projectReady === null ? 'not checked (use --cwd ROOT)' : report.projectReady ? 'yes' : 'no'),
    'Serena status'.padEnd(24) + report.reason,
  ].join('\n') + '\n'));
  return report.connected && report.projectReady !== false ? 0 : 1;
}

async function runForWorkspace(context: SetupContext, kind: 'index' | 'mcp', directory: string): Promise<number> {
  const workspace = await canonicalSerenaWorkspace(path.resolve(context.invocation.cwd, directory));
  const installed = await installedWindowsSerena(context);
  if (!installed) throw new Error('Serena is not installed; run gestalt serena install');
  const runtime = await verifyWindowsSerena(context, installed.storage, installed.active);
  const workspaceHash = createHash('sha256').update(workspace.toLowerCase()).digest('hex');
  const states = path.join(installed.storage.root, 'workspaces');
  const state = path.join(states, workspaceHash);
  // uvx runs language servers from nested environments inside its cache.
  // Keep the cache path short for Windows launchers and scoped to the workspace.
  const caches = path.join(installed.storage.root, 'uv');
  const cache = path.join(caches, workspaceHash.slice(0, 32));
  await installed.storage.createDirectory(states);
  await installed.storage.createDirectory(state);
  await installed.storage.createDirectory(caches);
  await installed.storage.createDirectory(cache);
  const environment = { ...serenaEnvironment(context.environment, runtime.uv, runtime.pythonInstallDir, state), UV_CACHE_DIR: cache };
  const streams = kind === 'mcp' ? context.streams : { ...context.streams, stdin: (async function* () {})() };
  const commands = new RuntimeCommands({ ...context.invocation, cwd: workspace, environment }, streams, context.paths.manager);
  const unlisten = commands.listen();
  let timer: NodeJS.Timeout | undefined, timedOut = false;
  try {
    const args = kind === 'mcp' ? mcpArguments(workspace) : serenaArguments('project', 'index', workspace, '--timeout', '10');
    const lease = await commands.launch(runtime.python, args);
    if (kind === 'index') timer = setTimeout(() => { timedOut = true; void lease.stop(); }, 300000);
    const result = await lease.result;
    const claim = await lease.stop();
    if (claim.kind !== 'released') throw new Error('Serena subprocess lifetime is unconfirmed; its workspace state was retained');
    if (timedOut) throw new Error('Serena index exceeded its five-minute deadline');
    return commands.interrupted || resultStatus(result);
  } finally {
    clearTimeout(timer);
    await commands.stop();
    unlisten();
  }
}

export function windowsSerenaHandler(metadata: CliMetadata, ownershipHelper?: string): CommandHandler {
  return async (invocation, streams) => {
    let context: SetupContext | undefined, unlisten: (() => void) | undefined;
    try {
      const command = parseWindowsSerena(invocation.argv);
      if (command.kind === 'help') { await streams.stdout(Buffer.from(help)); return 0; }
      const environment = scratchEnvironment(invocation.environment);
      context = new SetupContext({ ...invocation, environment }, streams, await setupPaths(environment, ownershipHelper), metadata.version);
      unlisten = context.listen();
      switch (command.kind) {
        case 'install': case 'update':
          await installWindowsSerena(context, command.kind === 'install' ? null : command.version, command.kind === 'update' && command.prune);
          return 0;
        case 'version': {
          const installed = await installedWindowsSerena(context);
          if (!installed) throw new Error('Serena is not installed; run gestalt serena install');
          await verifyWindowsSerena(context, installed.storage, installed.active);
          await streams.stdout(Buffer.from(`serena ${installed.active.version}\n`));
          return 0;
        }
        case 'doctor': return await doctorSerena(context, command.directory, command.json);
        case 'index': case 'mcp': return await runForWorkspace(context, command.kind, command.directory);
      }
    } catch (error) {
      await streams.stderr(Buffer.from(`gestalt: ${error instanceof Error ? error.message : String(error)}\n`));
      return error instanceof CommandFailure ? error.status : 1;
    } finally { await context?.stopActive(); unlisten?.(); }
  };
}
