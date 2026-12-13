// The Linux sandbox re-executes Codex after mounting its readable roots.
// An npm launcher and its native executable can be in separate packages.
// Also bundled for the standalone manager, whose TOML bundle runs in a VM.
export function linuxCodexExecutable(launcher, require, arch) {
  if (!launcher) return undefined;
  const { realpathSync, statSync } = require('node:fs');
  const { basename, dirname, join, resolve } = require('node:path');
  const entry = realpathSync(launcher);
  if (!statSync(entry).isFile()) return undefined;
  if (basename(entry) !== 'codex.js') return entry;
  const local = require('node:module').createRequire(entry);
  const root = resolve(dirname(entry), '..');
  const triple = { x64: 'x86_64-unknown-linux-musl', arm64: 'aarch64-unknown-linux-musl' }[arch];
  const manifest = join(root, 'package.json');
  if (!triple || !statSync(manifest, { throwIfNoEntry: false })?.isFile() || local(manifest).name !== '@openai/codex') return entry;
  let platformRoot = root;
  try { platformRoot = dirname(local.resolve('@openai/codex-linux-' + arch + '/package.json')); }
  catch (error) { if (error.code !== 'MODULE_NOT_FOUND') throw error; }
  const binary = join(platformRoot, 'vendor', triple, 'bin', 'codex');
  return statSync(binary, { throwIfNoEntry: false })?.isFile() ? realpathSync(binary) : entry;
}
