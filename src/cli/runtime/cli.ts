import { setupPaths } from '../setup/context.ts';
import type { CommandHandler, OwnedProcessPort } from '../contracts.ts';
import { cliScratch } from './scratch.ts';
import { scratchReleaseReady, scratchContext, scratchEnvironment } from './scratch-runtime.mjs';
import { DiagnosticContext, verifyContextRuntime } from './diagnostics.ts';
import { resultStatus, RuntimeCommands } from './commands.ts';
import { launchCapabilities } from './capabilities.mjs';
import { codexLaunchEnvironment } from './codex-environment.ts';
import type { WindowsSandboxBackend } from './sandbox.ts';
import { accountRuntimeHandler } from '../accounts/runtime.ts';
import type { CodexRuntimeGate } from '../accounts/runtime.ts';
import { proxyAppServer } from './app-server.ts';

const administrative = ['-h', '--help', '-V', '--version', 'help', 'login', 'logout', 'plugin', 'mcp', 'doctor', 'features', 'completion'];
const sessionCommands = ['agents', 'exec', 'e', 'review', 'resume', 'fork', 'app-server', 'sandbox'];
export function cliHandler(owned = false, port?: OwnedProcessPort, useHostConsole = false,
  windowsSandbox?: WindowsSandboxBackend, accounts?: CodexRuntimeGate): CommandHandler {
  return accountRuntimeHandler(async (invocation, streams) => {
    let commands: RuntimeCommands | undefined, unlisten: (() => void) | undefined;
    let primary: ReturnType<typeof cliScratch>['ownership'] = null;
    let prepared = false;
    try {
      const argv = invocation.argv;
      const command = argv[0] ?? '';
      const commandHelp = argv.length === 2 && sessionCommands.includes(command) && ['-h', '--help'].includes(argv[1]!);
      const admin = administrative.includes(command) || commandHelp;
      const paths = await setupPaths(invocation.environment);
      let selected = { ...invocation, argv, environment: scratchEnvironment({ ...codexLaunchEnvironment(invocation.environment, paths),
        GESTALT_MANAGER_BIN: paths.manager,
        GESTALT_STARTUP_DIAGNOSTICS_DONE: '1' }) };
      if (!owned && !admin) {
        const scratch = cliScratch(selected); selected = scratch.invocation; primary = scratch.ownership;
        if (!scratchContext(selected.environment)) await streams.stderr(Buffer.from('gestalt: no selected workspace; CLI temporary ownership unavailable (select with -C)\n'));
      }
      commands = new RuntimeCommands(selected, streams, paths.manager, port, useHostConsole); unlisten = commands.listen();
      const codex = await commands.resolve('codex'); if (!codex) throw new Error('codex is required and was not found on PATH');
      if (command === 'app-server' && invocation.accountSession) {
        prepared = true;
        return await proxyAppServer({ ...selected, argv: argv.slice(1) }, streams, paths.manager, codex, port);
      }
      const required = new DiagnosticContext(paths, selected, streams, port, true), unlistenDiagnostic = required.commands.listen();
      try {
        await verifyContextRuntime(required);
        if (required.commands.interrupted) return required.commands.interrupted;
      } finally { await required.commands.stop(); unlistenDiagnostic(); }
      await streams.stderr(Buffer.from(`gestalt: starting Codex with CODEX_HOME=${paths.codexHome}\n`));
      await streams.stderr(Buffer.from(`gestalt: Codex launcher ${codex}\n`));
      if (admin && !invocation.accountSession) {
        prepared = true;
        let status;
        if (useHostConsole) status = await commands.runConsole(codex, argv);
        else {
          const lease = await commands.launch(codex, argv);
          const result = await lease.result; await lease.stop();
          status = resultStatus(result);
        }
        return commands.interrupted || status || (commands.unknown.length && process.platform !== 'darwin' ? 1 : 0);
      }
      prepared = true;
      const status = await launchCapabilities(commands, selected, paths.manager, process.platform, windowsSandbox);
      return status || (commands.unknown.length && process.platform !== 'darwin' ? 1 : 0);
    } catch (error) {
      await streams.stderr(Buffer.from(`gestalt: ${invocation.accountSession ? 'Managed CLI failed' : error instanceof Error ? error.message : 'native CLI failed'}\n`)); return commands?.interrupted || 1;
    } finally {
      await commands?.stop(); unlisten?.();
      if (commands?.unknown.length) invocation.accountSession?.retainUnknown?.();
      if (primary) {
        // Before any launch, ordinary validation failures can safely retire the
        // new controller. After launch only native matching release proofs do.
        if ((!prepared || commands && !commands.active.size && !commands.unknown.length) && !await scratchReleaseReady(primary))
          await streams.stderr(Buffer.from('gestalt: CLI temporary owner remains protected by an active or unknown borrower\n'));
        else if (prepared && commands?.unknown.length) await streams.stderr(Buffer.from('gestalt: CLI result observed; complete descendant release is unconfirmed; temporary owner remains protected\n'));
      }
    }
  }, accounts, owned ? 'owned-cli' : 'cli');
}
