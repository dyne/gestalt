import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, mkdir, readFile, readdir, chmod, writeFile, symlink, rename, unlink, link, rm, stat, open as openFile, realpath } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { openPrivateAccountRegistry } from '../src/cli/accounts/registry.ts';

const nativeLinux = { skip: process.platform !== 'linux' };
const code = expected => error => error.code === expected && error.message === expected;

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'account-registry-'));
  await chmod(root, 0o700);
  const workspace = join(root, 'workspace'), shared = join(root, 'shared');
  await mkdir(workspace); await mkdir(shared);
  const options = { directory: join(root, 'private'), workspaceRoots: [workspace], sharedHomes: [shared] };
  const handles = [];
  t.after(async () => {
    await Promise.all(handles.map(handle => handle.close()));
    await rm(root, { recursive: true, force: true });
  });
  const open = async (input = options) => {
    const registry = await openPrivateAccountRegistry(input); handles.push(registry); return registry;
  };
  return { root, workspace, shared, options, open };
}

function worker(options, interrupt = false) {
  const child = fork(fileURLToPath(new URL('./fixtures/account-management/registry-worker.mjs', import.meta.url)), [], {
    env: { PATH: process.env.PATH, REGISTRY_TEST_OPTIONS: JSON.stringify(options),
      REGISTRY_TEST_INTERRUPT: interrupt ? '1' : '0' }, stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
  });
  const messages = [];
  child.on('message', message => messages.push(message));
  const timer = setTimeout(() => child.kill('SIGKILL'), 12000);
  const done = once(child, 'exit').then(([exit, signal]) => ({ exit, signal }))
    .finally(() => clearTimeout(timer));
  return { child, messages, done, event: async event => {
    const deadline = performance.now() + 8000;
    while (!messages.some(message => message.event === event)) {
      if (child.exitCode !== null || performance.now() > deadline) assert.fail('worker missing ' + event);
      await delay(10);
    }
  } };
}

test('native registry persists owner-only metadata, stable IDs and explicit defaults', nativeLinux, async t => {
  const { options, open } = await fixture(t);
  const registry = await open();
  const initial = await registry.snapshot();
  assert.equal(initial.configured, true);
  assert.deepEqual(initial.defaults, { codex: null, github: null });
  const row = await registry.registerMetadata({ principalRef: 'principal-a', kind: 'codex', label: 'First' });
  assert.match(row.accountRef, /^[a-f0-9-]{36}$/);
  assert.equal(row.status, 'reauthentication-required');
  await registry.rename(row.accountRef, 'Renamed');
  await registry.setDefault('codex', row.accountRef);
  const reopened = await open();
  const current = await reopened.snapshot();
  assert.equal(current.installationRef, initial.installationRef);
  assert.equal(current.accounts[0].accountRef, row.accountRef);
  assert.equal(current.accounts[0].credentialGeneration, 1);
  assert.equal(current.defaults.codex, row.accountRef);
  assert.equal((await stat(options.directory)).mode & 0o777, 0o700);
  for (const name of ['configured', 'registry.json']) {
    assert.equal((await stat(join(options.directory, name))).mode & 0o777, 0o600);
  }
  assert.deepEqual((await readdir(options.directory)).sort(), ['configured', 'registry.json']);
});

test('new private directory is durably linked before its configuration marker is written', nativeLinux, async t => {
  const { root, options, open } = await fixture(t);
  const parent = await openFile(root, 'r');
  const prototype = Object.getPrototypeOf(parent);
  const originalSync = prototype.sync, originalWrite = prototype.writeFile;
  const events = [];
  t.mock.method(prototype, 'sync', async function (...args) {
    const path = await realpath('/proc/self/fd/' + this.fd);
    const result = await originalSync.apply(this, args);
    if (path === root) events.push('parent-synced');
    return result;
  });
  t.mock.method(prototype, 'writeFile', async function (...args) {
    if (await realpath('/proc/self/fd/' + this.fd) === join(options.directory, 'configured'))
      events.push('marker-write');
    return originalWrite.apply(this, args);
  });
  try {
    await open();
    assert.ok(events.includes('parent-synced'));
    assert.ok(events.indexOf('parent-synced') < events.indexOf('marker-write'));
  } finally { t.mock.restoreAll(); await parent.close(); }
});

test('uniqueness and strict fields reject secret-bearing input before persistence', nativeLinux, async t => {
  const { options, open } = await fixture(t);
  const registry = await open();
  const input = { principalRef: 'principal-a', kind: 'codex', label: 'Alpha' };
  const first = await registry.registerMetadata(input);
  const before = await readFile(join(options.directory, 'registry.json'), 'utf8');
  for (const field of ['token', 'secret', 'auth', 'providerBody', 'credentialSlot', 'proofs']) {
    await assert.rejects(registry.registerMetadata({ ...input, [field]: 'SYNTHETIC_SECRET_MARKER' }), code('REQUEST_INVALID'));
  }
  await assert.rejects(registry.registerMetadata({ ...input, label: 'Second' }), code('PRINCIPAL_EXISTS'));
  await assert.rejects(registry.registerMetadata({ ...input, principalRef: 'principal-b', label: 'ＡLPHA' }), code('LABEL_EXISTS'));
  await assert.rejects(registry.setDefault('github', first.accountRef), code('ACCOUNT_UNAVAILABLE'));
  await assert.rejects(registry.rename(first.accountRef, 'bad\nlabel'), code('REQUEST_INVALID'));
  assert.equal(await readFile(join(options.directory, 'registry.json'), 'utf8'), before);
  for (const name of await readdir(options.directory)) {
    assert.equal((await readFile(join(options.directory, name), 'utf8')).includes('SYNTHETIC_SECRET_MARKER'), false);
  }
});

test('mutable caller input cannot change queued metadata or add fields', nativeLinux, async t => {
  const { options, open } = await fixture(t);
  const registry = await open();
  const lock = join(options.directory, 'writer.lock');
  await writeFile(lock, '', { mode: 0o600 });
  const input = { principalRef: 'principal-a', kind: 'codex', label: 'Original' };
  const result = registry.registerMetadata(input);
  input.label = 'Changed'; input.secret = 'SYNTHETIC_SECRET_MARKER';
  await unlink(lock);
  assert.equal((await result).label, 'Original');
  assert.equal(JSON.stringify(await registry.snapshot()).includes('SYNTHETIC_SECRET_MARKER'), false);
});

test('two native processes serialize competing writers without lost accounts', nativeLinux, async t => {
  const { options, open } = await fixture(t);
  const registry = await open();
  const before = await registry.snapshot();
  const workers = [worker(options), worker(options)];
  const lock = join(options.directory, 'writer.lock');
  try {
    await Promise.all(workers.map(item => item.event('ready')));
    await writeFile(lock, '', { mode: 0o600 });
    workers.forEach((item, index) => item.child.send({ prefix: 'writer-' + index + '-', count: 15 }));
    await Promise.all(workers.map(item => item.event('attempting')));
    assert.equal(JSON.parse(await readFile(join(options.directory, 'registry.json'), 'utf8')).revision, before.revision);
    assert.ok(workers.every(item => item.child.exitCode === null));
    await unlink(lock);
    assert.deepEqual(await Promise.all(workers.map(item => item.done)), [{ exit: 0, signal: null }, { exit: 0, signal: null }]);
    const current = await registry.snapshot();
    assert.equal(current.accounts.length, 30);
    assert.equal(new Set(current.accounts.map(row => row.accountRef)).size, 30);
    assert.equal(current.revision, before.revision + 30);
  } finally {
    await unlink(lock).catch(() => {});
    workers.forEach(item => { if (item.child.exitCode === null) item.child.kill('SIGKILL'); });
    await Promise.all(workers.map(item => item.done));
  }
});

test('unsafe workspace, shared home, symlink and writable ancestor paths fail closed', nativeLinux, async t => {
  const { root, workspace, shared, options, open } = await fixture(t);
  for (const directory of [join(workspace, 'private'), join(shared, 'private'), root]) {
    await assert.rejects(open({ ...options, directory }), code('REGISTRY_PATH_UNSAFE'));
  }
  const actual = join(root, 'actual'); await mkdir(actual, { mode: 0o700 });
  const shortcut = join(root, 'shortcut'); await symlink(actual, shortcut);
  await assert.rejects(open({ ...options, directory: join(shortcut, 'private') }), code('REGISTRY_UNAVAILABLE'));
  await symlink(actual, options.directory);
  await assert.rejects(open(), code('REGISTRY_UNAVAILABLE'));
  await unlink(options.directory);
  await chmod(root, 0o777);
  await assert.rejects(open(), code('REGISTRY_UNAVAILABLE'));
  await chmod(root, 0o700);
  assert.deepEqual(await readdir(actual), []);
});

test('directory substitution after open never writes into a replacement', nativeLinux, async t => {
  const { root, options, open } = await fixture(t);
  const registry = await open();
  await rename(options.directory, join(root, 'moved'));
  const replacement = join(root, 'replacement'); await mkdir(replacement, { mode: 0o700 });
  await symlink(replacement, options.directory);
  await assert.rejects(registry.registerMetadata({ principalRef: 'principal-a', kind: 'codex', label: 'First' }), code('REGISTRY_UNAVAILABLE'));
  assert.deepEqual(await readdir(replacement), []);
  assert.equal(JSON.parse(await readFile(join(root, 'moved', 'registry.json'), 'utf8')).accounts.length, 0);
});

test('symlink, hardlink, unsafe mode and corrupt metadata cannot be consumed', nativeLinux, async t => {
  const { root, options, open } = await fixture(t);
  const registry = await open();
  const path = join(options.directory, 'registry.json');
  const original = await readFile(path, 'utf8');
  const other = join(root, 'other'); await writeFile(other, original, { mode: 0o600 });
  await unlink(path); await symlink(other, path);
  await assert.rejects(registry.snapshot(), code('REGISTRY_UNAVAILABLE'));
  await unlink(path); await link(other, path);
  await assert.rejects(registry.snapshot(), code('REGISTRY_UNAVAILABLE'));
  await unlink(path); await writeFile(path, original, { mode: 0o644 });
  await assert.rejects(registry.snapshot(), code('REGISTRY_UNAVAILABLE'));
  await chmod(path, 0o600); await writeFile(path, '{bad-json');
  await assert.rejects(registry.snapshot(), code('REGISTRY_UNAVAILABLE'));
  await writeFile(path, JSON.stringify({ ...JSON.parse(original), secret: 'SYNTHETIC_SECRET_MARKER' }));
  await assert.rejects(registry.snapshot(), code('REGISTRY_UNAVAILABLE'));
});

test('missing metadata or marker cannot reset a configured registry into legacy', nativeLinux, async t => {
  const { options, open } = await fixture(t);
  await open();
  const path = join(options.directory, 'registry.json');
  const original = await readFile(path, 'utf8'); await unlink(path);
  await assert.rejects(open(), code('REGISTRY_UNAVAILABLE'));
  await writeFile(path, original, { mode: 0o600 }); await unlink(join(options.directory, 'configured'));
  await assert.rejects(open(), code('REGISTRY_UNAVAILABLE'));
});

test('interrupted transaction keeps committed metadata, retains lock and never promotes pending bytes', nativeLinux, async t => {
  const { options, open } = await fixture(t);
  const registry = await open();
  const original = await readFile(join(options.directory, 'registry.json'), 'utf8');
  const item = worker(options, true);
  try {
    await item.event('ready');
    item.child.send({ prefix: 'interrupted-', count: 1 });
    await item.event('before-rename');
    assert.ok((await readdir(options.directory)).some(name => name.startsWith('pending-')));
    item.child.kill('SIGKILL');
    assert.equal((await item.done).signal, 'SIGKILL');
    assert.equal(await readFile(join(options.directory, 'registry.json'), 'utf8'), original);
    await assert.rejects(registry.snapshot(), code('REGISTRY_BUSY'));
    // Test-only operator recovery after proving that the writer is dead. The
    // manager never steals a lock based on PID, age, or caller assertions.
    await unlink(join(options.directory, 'writer.lock'));
    const current = await (await open()).snapshot();
    assert.equal(current.accounts.length, 0);
    assert.equal(current.revision, JSON.parse(original).revision);
  } finally {
    if (item.child.exitCode === null && item.child.signalCode === null) item.child.kill('SIGKILL');
    await item.done;
  }
});

test('revision exhaustion refuses mutation and leaves bytes unchanged', nativeLinux, async t => {
  const { options, open } = await fixture(t);
  const registry = await open();
  const path = join(options.directory, 'registry.json');
  const current = await registry.snapshot(); current.revision = Number.MAX_SAFE_INTEGER;
  const bytes = JSON.stringify(current); await writeFile(path, bytes);
  await assert.rejects(registry.registerMetadata({ principalRef: 'principal-a', kind: 'codex', label: 'First' }), code('STATE_EXHAUSTED'));
  assert.equal(await readFile(path, 'utf8'), bytes);
});

test('close drains admitted operations and rejects new work before releasing the directory', nativeLinux, async t => {
  const { options, open } = await fixture(t);
  const registry = await open();
  const lock = join(options.directory, 'writer.lock');
  await writeFile(lock, '', { mode: 0o600 });
  const write = registry.registerMetadata({ principalRef: 'principal-close', kind: 'codex', label: 'Before close' });
  const closing = registry.close();
  // Observe both outcomes immediately, including failures, so cleanup never
  // leaves an unhandled rejection while the external test gate is held.
  const settled = Promise.allSettled([write, closing]);
  let closed = false; closing.then(() => { closed = true; }, () => { closed = true; });
  try {
    await assert.rejects(registry.snapshot(), code('REGISTRY_CLOSED'));
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(closed, false);
    assert.ok((await readdir(options.directory)).includes('writer.lock'));
  } finally {
    await unlink(lock).catch(() => {});
    const results = await settled;
    assert.deepEqual(results.map(item => item.status), ['fulfilled', 'fulfilled']);
  }
  await registry.close();
  assert.equal((await readdir(options.directory)).includes('writer.lock'), false);
  const reopened = await open();
  assert.equal((await reopened.snapshot()).accounts[0].principalRef, 'principal-close');
});
