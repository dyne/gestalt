import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { parse } from 'smol-toml';
import { planAgentsPin, setAgentsRef } from '../src/cli/setup/agents-pin.mjs';

const name = 'dyne-gestalt-agents';
const source = 'https://github.com/dyne/gestalt-agents.git';
const upstream = 'dyne/gestalt-agents';
const id = 'a'.repeat(40);
const repo = fileURLToPath(new URL('../', import.meta.url));

test('editing the pin preserves other TOML values and formatting', () => {
  for (const text of [
    `[marketplaces."${name}"]\r\nsource_type = 'git' # keep this\r\nsource = "${source}"\r\n`,
    `marketplaces = { "${name}" = { source_type = "git", source = "${source}" } }\n`,
    `[marketplaces]\n${name}.source_type = "git"\n${name}.source = "${source}"\n`,
    `marketplaces.${name}.source_type = "git"\nmarketplaces.${name}.source = "${source}"`,
  ]) {
    const pinned = setAgentsRef(text, id, isDeepStrictEqual);
    assert.equal(parse(pinned).marketplaces[name].ref, id);
    assert.equal(setAgentsRef(pinned, id, isDeepStrictEqual), pinned);
    const next = 'b'.repeat(40);
    assert.equal(setAgentsRef(pinned, next, isDeepStrictEqual), pinned.replace(id, next));
    assert.ok(pinned.includes(source));
    if (text.includes('# keep this')) assert.ok(pinned.includes("source_type = 'git' # keep this\r\n"));
  }
});

test('operator pins, local sources and alternate marketplaces bypass managed release discovery', async () => {
  const options = { marketplace: upstream, marketplaceName: name, mode: 'upgrade',
    readProvenance: async () => undefined, git: () => assert.fail('unexpected Git lookup') };
  for (const entry of [
    `source_type='git'\nsource='${source}'\nref='release-channel'`,
    `source_type='git'\nsource='${source}'\nref='${id}'`,
    "source_type='local'\nsource='/work/agents'",
    "source_type='git'\nsource='https://example.test/other.git'",
  ]) assert.equal(await planAgentsPin({ ...options, config: `[marketplaces.${name}]\n${entry}` }), null);
  assert.equal(await planAgentsPin({ ...options, config: '', marketplace: 'another/fork' }), null);
});

test('default Agents setup uses the latest stable tagged commit across platforms', async () => {
  const latestTag = 'v2.32.0';
  const options = { marketplace: upstream, marketplaceName: name, config: '',
    readProvenance: () => undefined,
    git: args => {
      assert.equal(args[0], 'ls-remote');
      return [
        `${'b'.repeat(40)}\trefs/tags/v2.33.0-beta.1`,
        `${'d'.repeat(40)}\trefs/tags/${latestTag}`,
        `${id}\trefs/tags/${latestTag}^{}`,
        `${'e'.repeat(40)}\trefs/tags/v2.31.0`,
      ].join('\n');
    } };
  assert.equal((await planAgentsPin({ ...options, mode: 'install' })).ref, id);
  const local = 'c'.repeat(40);
  const config = `[marketplaces.${name}]\nsource_type = "git"\nsource = "${source}"\n`;
  assert.equal((await planAgentsPin({ ...options, config, mode: 'install', installedGitDir: 'checkout/.git',
    git: () => local })).ref, local);
  assert.equal((await planAgentsPin({ ...options, config, mode: 'upgrade' })).ref, id);
  assert.equal((await planAgentsPin({ ...options, config: config + `ref = "${local}"\n`, mode: 'upgrade',
    readProvenance: () => JSON.stringify({ managedAgentsRef: local }) })).ref, id);
});

test('real Codex keeps the installed release until explicit update, including migration and retry', async t => {
  const root = await mkdtemp(path.join(tmpdir(), 'gestalt-agents-pin-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const upstreamDir = path.join(root, 'remote');
  const profile = path.join(root, 'profile');
  await mkdir(path.join(upstreamDir, '.agents/plugins'), { recursive: true });
  await mkdir(profile, { mode: 0o700 });
  const global = path.join(root, 'gitconfig');
  const env = { ...process.env, HOME: root, CODEX_HOME: profile, GESTALT_HOME: path.join(root, 'gestalt'),
    GIT_CONFIG_GLOBAL: global, GIT_CONFIG_NOSYSTEM: '1', GIT_ALLOW_PROTOCOL: 'file',
    FIXTURE_CODEX: process.env.GESTALT_TEST_CODEX_BINARY || 'codex',
    GIT_TERMINAL_PROMPT: '0', PATH: path.join(repo, 'node_modules/.bin') + path.delimiter + process.env.PATH };
  const git = (...args) => execFileSync('git', args, { cwd: upstreamDir, env, encoding: 'utf8' }).trim();
  git('config', '--global', `url.file://${upstreamDir}.insteadOf`, source);
  git('config', '--global', 'user.name', 'Fixture');
  git('config', '--global', 'user.email', 'fixture@example.invalid');
  git('init', '-q');
  await writeFile(path.join(upstreamDir, '.agents/plugins/marketplace.json'), JSON.stringify({ name, plugins: [] }));
  await writeFile(path.join(upstreamDir, 'gestalt-setup.sh'), '#!/bin/sh\nexit "${OWNER_EXIT:-0}"\n');
  git('add', '.'); git('commit', '-qm', 'release'); git('tag', 'v2.9.0');
  const first = git('rev-parse', 'HEAD');
  const manager = path.join(repo, 'public/gestalt');
  const script = await readFile(manager, 'utf8');
  const commands = script.slice(script.indexOf('configure_codex_permissions() {'), script.indexOf('\nparse_setup_options() {'))
    .replaceAll('${BASH_SOURCE[0]}', manager);
  const harness = `set -Eeuo pipefail
IFS=$'\\n\\t'
log() { echo "$*" >&2; }
die() { echo "$*" >&2; exit 1; }
cleanup() { :; }
check_node_version() { :; }
require_command() { command -v "$1" >/dev/null; }
codex() { command "$FIXTURE_CODEX" "$@"; }
cp() {
  if [[ \${REFRESH_DURING_SNAPSHOT:-} == 1 && \${!#} == */previous-marketplace ]]; then
    codex plugin marketplace upgrade "$marketplace_name" >&2
  fi
  command cp "$@"
}
codex_home=$CODEX_HOME
gestalt_home=$GESTALT_HOME
marketplace=${upstream}
marketplace_name=${name}
marketplace_setup=$codex_home/.tmp/marketplaces/$marketplace_name/gestalt-setup.sh
GESTALT_CLI_VERSION=fixture
${commands}
verify_context_mode_installation() { :; }
run_marketplace_setup "$1" false`;
  const run = (mode, extra = {}) => spawnSync('bash', ['-c', harness, 'fixture', mode],
    { cwd: root, env: { ...env, ...extra }, encoding: 'utf8', timeout: 30_000 });
  const success = result => assert.equal(result.status, 0, result.stderr);
  const state = async () => parse(await readFile(path.join(profile, 'config.toml'), 'utf8')).marketplaces[name];
  const checkout = path.join(profile, '.tmp/marketplaces', name);
  const actual = () => git('-C', checkout, 'rev-parse', 'HEAD');
  const codex = (...args) => execFileSync(env.FIXTURE_CODEX, ['plugin', 'marketplace', ...args], { env, cwd: root, encoding: 'utf8' });
  git('commit', '--allow-empty', '-qm', 'unreleased');
  success(run('install'));
  assert.equal((await state()).ref, first);
  assert.equal(actual(), first);
  git('tag', '-a', 'v2.10.0', '-m', 'annotated release');
  const second = git('rev-parse', 'HEAD');
  git('commit', '--allow-empty', '-qm', 'next prerelease'); git('tag', 'v3.0.0-rc.1');
  const previous = await stat(checkout);
  const hasInstallMetadata = await stat(path.join(checkout, '.codex-marketplace-install.json')).then(() => true, () => false);
  codex('upgrade', name);
  if (hasInstallMetadata) assert.equal((await stat(checkout)).ino, previous.ino, 'refresh keeps the existing checkout');
  assert.equal(actual(), first);
  success(run('install'));
  assert.equal(actual(), first);
  const configFile = path.join(profile, 'config.toml');
  const before = await readFile(configFile, 'utf8');
  assert.equal(run('upgrade', { OWNER_EXIT: '9', REFRESH_DURING_SNAPSHOT: '1' }).status, 9);
  assert.equal(await readFile(configFile, 'utf8'), before);
  assert.equal(actual(), first);
  success(run('upgrade'));
  assert.equal((await state()).ref, second);
  assert.equal(actual(), second);
  const updated = await readFile(configFile, 'utf8');
  await writeFile(configFile, updated.replace(second, first));
  await rename(upstreamDir, upstreamDir + '.offline');
  await rm(checkout, { recursive: true });
  assert.notEqual(run('install').status, 0);
  assert.equal((await state()).ref, first, 'an unavailable operator pin never falls back to the default branch');
  await rename(upstreamDir + '.offline', upstreamDir);
  success(run('upgrade'));
  assert.equal((await state()).ref, first, 'a user-edited pin stays user-owned');
  assert.equal(actual(), first);
  await writeFile(configFile, (await readFile(configFile, 'utf8')).replace(/^ref\s*=.*\n/m, ''));
  success(run('install'));
  assert.equal((await state()).ref, first, 'install adopts the existing floating checkout');
});
