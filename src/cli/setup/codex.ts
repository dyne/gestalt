import { readFile, realpath } from 'node:fs/promises';
import path from 'node:path';
import { commandTarget, NativeExecutables } from '../platform/executables.ts';
import { codexLaunchEnvironment, codexNpmBin } from '../runtime/codex-environment.ts';
import type { SetupContext } from './context.ts';
import { assertLegacyCodexInstallation } from '../accounts/runtime.ts';

type Action = 'version' | 'doctor' | 'update';
export const codexHelp = 'Usage: gestalt codex version|doctor|update\n';
const temporaryNpm = /(?:^|[\\/])(?:_npx|node_modules[\\/]\.bin)(?:[\\/]|$)/i;
const npmCodexEntry = /[\\/]node_modules[\\/]@openai[\\/]codex[\\/]bin[\\/]codex\.js$/i;
const otherPackageManager = /[\\/](?:\.bun|\.pnpm|pnpm-global|\.vite-plus)[\\/]/i;

async function isNpmCodex(entry: string): Promise<boolean> {
  if (!npmCodexEntry.test(entry) || otherPackageManager.test(entry)) return false;
  const manifest = JSON.parse(await readFile(path.resolve(entry, '../../package.json'), 'utf8'));
  return manifest.name === '@openai/codex' && manifest.bin?.codex === 'bin/codex.js';
}

async function npmTarget(npm: string) {
  // Node's bundled Windows npm.cmd uses a custom batch program. Use the
  // adjacent npm package's Node entry when npm came with this Node runtime.
  if (process.platform === 'win32' && path.basename(npm).toLowerCase() === 'npm.cmd') {
    const node = await realpath(process.execPath);
    if (path.relative(path.dirname(node), path.dirname(npm)) === '') {
      const root = path.join(path.dirname(node), 'node_modules', 'npm');
      const entry = path.join(root, 'bin', 'npm-cli.js');
      const manifest = JSON.parse(await readFile(path.join(root, 'package.json'), 'utf8'));
      if (manifest.name === 'npm' && manifest.bin?.npm === 'bin/npm-cli.js' &&
          path.relative(entry, await realpath(entry)) === '')
        return { executable: node, prefix: [entry] };
    }
  }
  return commandTarget(npm);
}

/** Use a private prefix for npm. Probe other updaters before passing a
 * subcommand an older CLI could interpret as a prompt. */
export async function maintainCodex(context: SetupContext, action: Action, required = true): Promise<void> {
  await assertLegacyCodexInstallation(context.environment, context.invocation.argv, context.paths.gestaltHome);
  const environment = { ...codexLaunchEnvironment(context.environment, context.paths) };
  // An enclosing Codex session may export its own installation identity.
  // The selected launcher sets the values appropriate to that installation.
  for (const key of Object.keys(environment))
    if (/^CODEX_MANAGED_BY_(?:NPM|PNPM|BUN|VITE_PLUS)$/i.test(key)) delete environment[key];
  const executables = new NativeExecutables();
  const selected = await executables.resolve('codex', environment, { canonical: false });
  const unavailable = async (reason: string) => {
    if (required) throw new Error(reason);
    await context.log(`skipping Codex update: ${reason}`);
  };
  if (!selected) return unavailable('Codex is not installed on the selected PATH');
  const launcher = await realpath(selected);
  const managed = path.relative(codexNpmBin(context.paths.gestaltHome), path.dirname(selected)) === '';
  if (action === 'update' && !managed && [selected, launcher].some(candidate => temporaryNpm.test(candidate)))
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
    if (action === 'update' && await isNpmCodex(target.prefix[0] || launcher)) {
      const npm = await executables.resolve('npm', environment);
      if (!npm) throw new Error('npm is required to update the selected Codex installation');
      const { executable, prefix } = await npmTarget(npm);
      const storage = await context.storage(path.join(context.paths.gestaltHome, 'codex-cli'));
      const npmEnvironment = { ...environment };
      for (const key of Object.keys(npmEnvironment))
        if (/^npm_config_(?:global|prefix|location|workspace|workspaces|include_workspace_root)$/i.test(key))
          delete npmEnvironment[key];
      const lockPath = path.join(storage.root, '.install.lock');
      const lock = await storage.acquireLock(lockPath);
      try {
        await context.log(`installing @openai/codex under ${storage.root}`);
        await context.run(executable, [...prefix, 'install', '--no-global', '--workspaces=false', '--prefix', storage.root,
          '--include=optional', '--no-audit', '--no-fund', '--save-exact', '@openai/codex@latest'], { cwd, environment: npmEnvironment });
        const current = path.join(codexNpmBin(context.paths.gestaltHome), process.platform === 'win32' ? 'codex.cmd' : 'codex');
        await context.run(current, ['--version'], { cwd, environment, timeoutMs: 10000 });
      } finally {
        if (context.canRollback()) await lock.release();
        else await context.log(`Codex update cleanup is unconfirmed; install lock retained at ${lockPath}`);
      }
      return;
    }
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
      const current = await executables.resolve('codex', environment);
      if (!current) throw new Error('Codex could not be resolved after its updater exited');
      if (current !== launcher) await context.log(`Codex now resolves to ${current}`);
      await context.run(current, ['--version'], { environment, timeoutMs: 10000 });
    }
  } finally { unlisten(); }
}
