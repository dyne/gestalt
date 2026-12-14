import { realpath } from 'node:fs/promises';
import { commandTarget, NativeExecutables } from '../platform/executables.ts';
import { codexLaunchEnvironment } from '../runtime/codex-environment.ts';
import type { SetupContext } from './context.ts';

type Action = 'version' | 'doctor' | 'update';
export const codexHelp = 'Usage: gestalt codex version|doctor|update\n';
const temporaryNpm = /(?:^|[\\/])(?:_npx|node_modules[\\/]\.bin)(?:[\\/]|$)/i;

/** Codex owns the installation-method decision. Probe command support before
 * passing a subcommand that an older CLI could interpret as a prompt. */
export async function maintainCodex(context: SetupContext, action: Action, required = true): Promise<void> {
  const environment = { ...codexLaunchEnvironment(context.environment, context.paths) };
  // An enclosing Codex session may export its own installation identity.
  // The selected launcher sets the values appropriate to that installation.
  for (const key of Object.keys(environment))
    if (/^CODEX_MANAGED_BY_(?:NPM|PNPM|BUN|VITE_PLUS)$/i.test(key)) delete environment[key];
  const selected = await new NativeExecutables().resolve('codex', environment, { canonical: false });
  const unavailable = async (reason: string) => {
    if (required) throw new Error(reason);
    await context.log(`skipping Codex update: ${reason}`);
  };
  if (!selected) return unavailable('Codex is not installed on the selected PATH');
  const launcher = await realpath(selected);
  if (action === 'update' && [selected, launcher].some(candidate => temporaryNpm.test(candidate)))
    return unavailable(`Codex was selected from a project or npm exec cache at ${selected}; update that dependency or select a global Codex installation`);

  const target = await commandTarget(launcher);
  await context.log(`Codex launcher ${launcher}`);
  if (target.prefix[0]) await context.log(`Codex launcher entry ${target.prefix[0]}`);
  const unlisten = context.listen();
  try {
    if (action === 'version') {
      await context.run(launcher, ['--version'], { environment, timeoutMs: 10000 });
      return;
    }
    const cwd = action === 'update' ? context.paths.userHome : context.invocation.cwd;
    let help: string;
    try { help = await context.run(launcher, ['--help'], { capture: true, cwd, environment, timeoutMs: 10000 }); }
    catch (error) {
      context.check();
      if (required) throw error;
      return unavailable(`could not read help from ${launcher}`);
    }
    const commands = help.split(/\r?\n/);
    if (!commands.some(line => line.match(/^ {2}([a-z-]+)[ \t]{2,}/)?.[1] === action))
      return unavailable(`the selected Codex does not advertise 'codex ${action}'; check its installation method with 'gestalt codex version'`);
    const args = action === 'doctor' ? ['doctor', '--ascii', '--no-color'] : ['update'];
    await context.run(launcher, args, { cwd, environment });
    if (action === 'update') {
      const current = await new NativeExecutables().resolve('codex', environment);
      if (!current) throw new Error('Codex could not be resolved after its updater exited');
      if (current !== launcher) await context.log(`Codex now resolves to ${current}`);
      await context.run(current, ['--version'], { environment, timeoutMs: 10000 });
    }
  } finally { unlisten(); }
}
