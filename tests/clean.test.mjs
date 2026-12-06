import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { closeSync, existsSync, mkdirSync, mkdtempSync, openSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const manager = fileURLToPath(new URL('../public/gestalt', import.meta.url));
const linux = { skip: process.platform !== 'linux' };

function fixture(t) {
  // The host /tmp is the actual system scan root and sits outside managed session scratch.
  const home = mkdtempSync('/tmp/gestalt-clean-test-');
  const workspace = join(home, 'gestalt');
  mkdirSync(workspace);
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const env = { ...process.env, HOME: home, GESTALT_HOME: join(home, 'managed'), CODEX_HOME: join(home, 'codex') };
  const run = (...args) => spawnSync('bash', [manager, 'clean', ...args], { cwd: home, env, encoding: 'utf8', timeout: 15000 });
  return { home, workspace, run };
}

function age(file, days = 10) {
  const date = new Date(Date.now() - days * 86400000);
  utimesSync(file, date, date);
}

function scratch(dir, days) {
  mkdirSync(dir, { recursive: true });
  const file = join(dir, 'payload');
  writeFileSync(file, 'fixture'.repeat(1000));
  age(file, days);
  age(dir, days);
  return file;
}

test('clean delegates managed owner inspection and removal to the installed Mobile helper', linux, t => {
  const { home, workspace, run } = fixture(t);
  const mobile = join(home, 'managed/mobile/node_modules/gestalt-mobile/dist/server/server/cli');
  mkdirSync(mobile, { recursive: true });
  writeFileSync(join(mobile, 'clean-forgotten-scratch.js'), 'console.log(JSON.stringify(process.argv.slice(2)))');
  const project = join(workspace, 'project');
  scratch(join(project, 'tmp', 'sessions', 'mobile-' + 'a'.repeat(64)));
  const data = join(home, 'custom state');
  for (const [option, mode] of [['--dry-run', 'preview'], ['--apply', 'apply']]) {
    const result = run('--workspace-only', option, '--data-dir', data);
    assert.equal(result.status, 0, result.stderr);
    assert.ok(result.stdout.includes(JSON.stringify([project, mode, data])));
    assert.match(result.stdout, /Workspace session storage: [1-9]\d* B/);
  }
});

test('clean previews from ~/gestalt and only applies eligible candidates', linux, t => {
  const { home, workspace, run } = fixture(t);
  const repo = join(workspace, 'another workspace', 'repo');
  const temp = join(repo, 'tmp');
  const old = join(temp, 'old files [1]');
  scratch(old);
  const legacy = join(workspace, 'tmp.legacy');
  scratch(legacy);
  const tracked = scratch(join(temp, 'tracked'));
  for (const args of [['init', '-q'], ['add', '--', tracked]]) {
    const git = spawnSync('git', ['-C', repo, ...args], { encoding: 'utf8' });
    assert.equal(git.status, 0, git.stderr);
  }
  age(tracked);
  const outside = scratch(join(home, 'outside'));
  symlinkSync(join(home, 'outside'), join(temp, 'link'));
  const retained = scratch(join(temp, 'sessions', 'stopped-owner', 'task-old'));
  const checkout = scratch(join(temp, 'nested', 'checkout'));
  writeFileSync(join(temp, 'nested', 'checkout', '.git'), 'gitdir: broken-worktree-pointer');
  age(join(temp, 'nested', 'checkout'));
  age(join(temp, 'nested'));
  const recent = scratch(join(temp, 'recent'), 2);
  const recentlyRead = scratch(join(temp, 'read-recently'));
  utimesSync(recentlyRead, new Date(), new Date(Date.now() - 10 * 86400000));
  const cmake = join(workspace, 'out-of-tree-build');
  const buildInput = scratch(join(cmake, 'dependency-prefix', 'tmp', 'generated-config'));
  writeFileSync(join(cmake, 'CMakeCache.txt'), 'fixture');
  mkdirSync(join(cmake, 'CMakeFiles'));

  const preview = run('--workspace-only');
  assert.equal(preview.status, 0, preview.stderr);
  assert.ok(preview.stdout.includes(` ${JSON.stringify(old)}`));
  assert.ok(preview.stdout.includes(` ${JSON.stringify(legacy)}`));
  assert.match(preview.stdout, /Dry run: 2 item/);
  assert.ok(existsSync(old));

  const applied = run('--workspace-only', '--apply', '--cwd', workspace);
  assert.equal(applied.status, 0, applied.stderr);
  assert.match(applied.stdout, /Cleaned: 2 item/);
  for (const file of [tracked, outside, retained, checkout, recent, recentlyRead, buildInput]) assert.ok(existsSync(file), file);
  assert.ok(existsSync(join(temp, 'link')));
  assert.ok(existsSync(temp));
  assert.ok(!existsSync(old) && !existsSync(legacy));
  assert.match(run('--workspace-only', '--apply').stdout, /Cleaned: 0 item/);
  assert.match(run('--workspace-only', '--aggressive', '--older-than=7').stdout, /Dry run: 0 item/);
  assert.match(run('--workspace-only', '--aggressive').stdout, /Dry run: 1 item/);
});

test('clean keeps old directories used by live processes and rejects unsafe arguments', linux, async t => {
  const { home, workspace, run } = fixture(t);
  const activeCwd = join(workspace, 'tmp', 'working');
  const activeFile = scratch(join(workspace, 'tmp', 'open-file'));
  scratch(activeCwd);
  const fd = openSync(activeFile, 'r');
  const child = spawn(process.execPath, ['-e', `console.log('ready'); setInterval(() => {}, 1000);`],
    { cwd: activeCwd, stdio: ['ignore', 'pipe', 'inherit', fd] });
  closeSync(fd);
  const closed = once(child, 'close');
  try {
    await once(child.stdout, 'data', { signal: AbortSignal.timeout(5000) });
    const result = run('--workspace-only', '--apply');
    assert.equal(result.status, 0, result.stderr);
    for (const dir of [activeCwd, join(workspace, 'tmp', 'open-file')]) {
      assert.ok(result.stdout.includes(`Keep (in use) ${JSON.stringify(dir)}`));
      assert.ok(existsSync(dir));
    }
  } finally {
    child.kill();
    await closed;
  }
  const linkedWorkspace = join(home, 'linked');
  symlinkSync(workspace, linkedWorkspace, 'dir');
  for (const args of [['--cwd', linkedWorkspace], ['--cwd=/'], ['--cwd=/tmp'], ['--cwd'], ['--older-than=0'],
    ['--apply', '--dry-run'], ['--unknown']]) {
    const result = run(...args);
    assert.equal(result.status, 1, result.stdout);
    assert.match(result.stderr, /gestalt:/);
  }
  assert.match(run('--help').stdout, /Usage: gestalt clean/);
});

test('system preview selects Gestalt leftovers and aggressive mode adds private mktemp names', linux, t => {
  const { run } = fixture(t);
  const dirs = ['gestalt-update.', 'tmp.', 'unrelated-app-'].map(prefix => mkdtempSync(`/tmp/${prefix}`));
  t.after(() => dirs.forEach(dir => rmSync(dir, { recursive: true, force: true })));
  dirs.forEach(dir => scratch(dir));
  const [gestalt, generic, unrelated] = dirs.map(dir => JSON.stringify(dir));
  const usual = run('--dry-run');
  assert.equal(usual.status, 0, usual.stderr);
  assert.ok(usual.stdout.includes(gestalt));
  assert.ok(!usual.stdout.includes(generic) && !usual.stdout.includes(unrelated));
  const aggressive = run('--aggressive', '--dry-run');
  assert.equal(aggressive.status, 0, aggressive.stderr);
  assert.ok(aggressive.stdout.includes(gestalt) && aggressive.stdout.includes(generic));
  assert.ok(!aggressive.stdout.includes(unrelated));
  for (const dir of dirs) assert.ok(existsSync(dir));
});

test('clean previews or applies relay database compaction for the selected workspace', linux, t => {
  const { home, workspace, run } = fixture(t);
  const binDir = join(home, 'managed', 'mobile', 'node_modules', '.bin');
  mkdirSync(binDir, { recursive: true });
  const mobile = join(binDir, 'gestalt-mobile');
  writeFileSync(mobile, `#!/usr/bin/env node
if (process.argv[2] === '--help') console.log('Usage: gestalt-mobile state compact');
else console.log(JSON.stringify(process.argv.slice(2)));
`, { mode: 0o755 });
  const otherWorkspace = join(home, 'other workspace');
  mkdirSync(otherWorkspace);

  const preview = run('--workspace-only');
  assert.equal(preview.status, 0, preview.stderr);
  assert.ok(preview.stdout.includes(JSON.stringify(['state', 'compact', '--cwd', workspace])));

  const applied = run('--workspace-only', '--apply', '--cwd', otherWorkspace);
  assert.equal(applied.status, 0, applied.stderr);
  assert.ok(applied.stdout.includes(JSON.stringify(['state', 'compact', '--cwd', otherWorkspace, '--apply'])));

  writeFileSync(mobile, '#!/bin/sh\necho "Usage: gestalt-mobile [options]"\n');
  const oldMobile = run('--workspace-only', '--apply');
  assert.equal(oldMobile.status, 0, oldMobile.stderr);
  assert.match(oldMobile.stderr, /update Gestalt Mobile/);
});
