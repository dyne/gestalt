import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, mkdir, writeFile, readFile, rm } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { spawn, execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { PassThrough } from 'node:stream';
import { once } from 'node:events';
import { createHash } from 'node:crypto';
import { openPrivateAccountRegistry } from '../src/cli/accounts/registry.ts';
import { createAccountLifecycle } from '../src/cli/accounts/lifecycle.ts';
import { createCodexAccountManager } from '../src/cli/accounts/codex.ts';
import { createCodexRuntimeGate, createRuntimeBindingStore, approvedCodexSettings, codexAccountArguments, managedCodexCommand } from '../src/cli/accounts/runtime.ts';
import { cliHandler } from '../src/cli/runtime/cli.ts';
import { appServerHandler } from '../src/cli/runtime/app-server.ts';
import { createSetupHandlers } from '../src/cli/setup/commands.ts';
import { SyntheticLifecycleVault } from './fixtures/account-management/lifecycle-vault.mjs';
import { buildOwnedProcess } from '../scripts/build-owned-process.mjs';
import { NativeOwnedProcesses } from '../src/cli/platform/processes.ts';
import { RuntimeCommands } from '../src/cli/runtime/commands.ts';
import { buildCli } from '../scripts/build-cli.mjs';
const native = { skip: process.platform !== 'linux', timeout: 20000 };
const root = resolve(import.meta.dirname, '..');
const empty = () => (async function* () {})();
function output() { const out = [], err = []; return { out, err, streams: { stdin: empty(),
  stdout: async b => out.push(Buffer.from(b)), stderr: async b => err.push(Buffer.from(b)) } }; }
async function fixture(t) {
  const dir = await mkdtemp(join(tmpdir(), 'codex-runtime-'));
  const workspace = join(dir, 'workspace'), original = join(dir, 'original'), gestalt = join(dir, 'gestalt');
  for (const p of [workspace, original, gestalt]) await mkdir(p);
  await writeFile(join(original, 'config.toml'), 'model="original"\n');
  const registry = await openPrivateAccountRegistry({ directory: join(dir, 'registry'), workspaceRoots: [workspace], sharedHomes: [original, gestalt] });
  const vault = await new SyntheticLifecycleVault(join(dir, 'vault', 'state.json')).initialize((await registry.snapshot()).installationRef);
  const sessions = { invalidate() {}, async close() {} };
  const lifecycle = createAccountLifecycle(registry, vault, 'broker-test', sessions);
  const a = await lifecycle.enroll({ principalRef: 'principal-a', kind: 'codex', label: 'A' });
  const b = await lifecycle.enroll({ principalRef: 'principal-b', kind: 'codex', label: 'B' });
  await registry.setDefault('codex', a.accountRef);
  const state = { bindings: {}, revoked: {}, used: {} };
  const bindingStore = createRuntimeBindingStore({ async atomic(operation) { return operation(state); } });
  const bindings = { get: key => state.bindings[key] }, f = { dir, workspace, original, gestalt, registry, vault, lifecycle, a: a.accountRef, b: b.accountRef,
    session: 'session-a', source: null, prepares: [], admitted: true, closed: 0, childCount: 0, state: 'managed', nativeExecutable: process.execPath };
  f.observe = value => t.diagnostic('Synthetic Codex substitute identity: ' + JSON.stringify(value));
  const host = {
    async inspect() { return f.state; },
    async context() { return { workspaceRef: 'workspace-a', sessionRef: f.session, sourceSessionRef: f.source }; },
    ...bindingStore,
    async assertAdmitted() { if (!f.admitted) throw Error('unproven synthetic backend'); },
    async validateThread(binding, method, params) {
      if (method !== 'thread/start' && params?.threadId !== 'thread-' + binding.principalRef) throw Error('foreign thread');
    },
    async validateThreadOutput(binding, output) {
      const own = 'thread-' + binding.principalRef;
      if (output.method === 'thread/fork' ? output.threadId !== own + '-fork' || output.requestedThreadId !== own : output.threadId !== own)
        throw Error('SYNTHETIC_PRIVATE_OUTPUT_EXCEPTION');
      await f.outputHook?.(output);
    },
    async settings() { return { model: 'approved' }; },
    async prepare(binding, settingsSnapshot) {
      const base = await mkdtemp(join(dir, 'process-'));
      const env = { HOME: join(base, 'home'), CODEX_HOME: join(base, 'codex'),
        XDG_CACHE_HOME: join(base, 'cache'), XDG_STATE_HOME: join(base, 'state'), XDG_DATA_HOME: join(base, 'data'),
        XDG_CONFIG_HOME: join(base, 'config'), XDG_RUNTIME_DIR: join(base, 'run'), TMPDIR: join(base, 'tmp'), GESTALT_HOME: gestalt, PATH: '/usr/bin:/bin' };
      for (const p of ['HOME', 'CODEX_HOME', 'XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'XDG_CACHE_HOME', 'XDG_STATE_HOME', 'XDG_RUNTIME_DIR', 'TMPDIR'].map(key => env[key])) await mkdir(p);
      await writeFile(join(env.CODEX_HOME, 'config.toml'), settingsSnapshot);
      f.prepares.push({ binding, env });
      return { executable: f.nativeExecutable, environment: env, async close() { f.closed++; } };
    },
  };
  f.gate = createCodexRuntimeGate(registry, lifecycle, host); f.host = host; f.bindings = bindings;
  f.manager = createCodexAccountManager({ registry, vault, brokerRef: 'broker-test', sessions, lifecycle, async authorize() {} });
  f.invocation = argv => ({ argv, cwd: workspace, environment: { ...process.env, HOME: dir, CODEX_HOME: original, GESTALT_HOME: gestalt,
    NODE_OPTIONS: '--trace-warnings', OPENAI_API_KEY: 'SYNTHETIC_AMBIENT_SECRET', CODEX_AUTH_TOKEN: 'SYNTHETIC_AMBIENT_SECRET' } });
  t.after(async () => { await registry.close(); await rm(dir, { recursive: true, force: true }); });
  return f;
}
async function actualChild(f, invocation, hold = false) {
  f.childCount++;
  const script = 'console.log(JSON.stringify({pid:process.pid,home:process.env.CODEX_HOME,userHome:process.env.HOME,cache:process.env.XDG_CACHE_HOME,ambient:!!(process.env.OPENAI_API_KEY||process.env.NODE_OPTIONS||process.env.CODEX_AUTH_TOKEN),config:require("node:fs").readFileSync(process.env.CODEX_HOME+"/config.toml","utf8")}));' + (hold === 'linger' ? 'setTimeout(()=>{},500);' : hold ? 'setInterval(()=>{},1000);' : '');
  const child = spawn(process.execPath, ['-e', script], { cwd: invocation.cwd, env: invocation.environment, stdio: ['ignore', 'pipe', 'pipe'] });
  const exited = once(child, 'exit'), ready = once(child.stdout, 'data');
  const timer = setTimeout(() => child.kill('SIGKILL'), 5000);
  const abort = () => child.kill('SIGTERM');
  invocation.accountSignal?.addEventListener('abort', abort, { once: true });
  if (invocation.accountSignal?.aborted) abort();
  try {
    const [bytes] = await Promise.race([ready, exited.then(() => { throw Error('child exited before identity report'); })]);
    f.observe(JSON.parse(bytes.toString()));
    if (hold) f.ready?.(JSON.parse(bytes.toString()));
    await exited;
    return JSON.parse(bytes.toString());
  } finally { clearTimeout(timer); invocation.accountSignal?.removeEventListener('abort', abort); if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL'); await exited; }
}

test('explicit account parsing rejects invalid/duplicate selections and respects literal prompt separator', () => {
  assert.deepEqual(codexAccountArguments(['--account', 'a', 'exec', '--', '--account=b']), { argv: ['exec', '--', '--account=b'], selection: 'a' });
  for (const argv of [['--account'], ['--account='], ['--account=a', '--account=b'], ['--account', '../a']])
    assert.throws(() => codexAccountArguments(argv), error => error.code === 'SELECTION_INVALID');
});

test('managed parser classifies commands after options and treats prompt separators literally', () => {
  const parse = argv => managedCodexCommand(codexAccountArguments(argv).argv);
  for (const argv of [['--', 'logout'], ['--model', 'test', 'login'], ['--model=test', 'plugin']])
    assert.throws(() => parse(argv), error => error.code === 'OPERATION_DENIED');
  assert.equal(parse(['exec', '--', 'resume']).operation, 'exec');
  assert.equal(parse(['--model', 'test', 'exec', 'resume', 'native-id']).operation, 'resume');
  assert.equal(parse(['exec', 'fork', 'native-id']).operation, 'fork');
  assert.equal(parse(['--', '--', 'logout']).operation, 'interactive');
  assert.throws(() => parse(['--unknown-option', 'exec']), error => error.code === 'ISOLATION_UNPROVEN');
  assert.equal(managedCodexCommand(['/usr/bin/node', '--listen', 'stdio://'], 'app-server').operation, 'app-server');
});

test('approved settings reject credential/config objects and force the supported sandbox policy', () => {
  const snapshot = approvedCodexSettings({ model: 'gpt-6.1-sol', model_reasoning_effort: 'medium' });
  assert.match(snapshot, /sandbox_mode="workspace-write"/); assert.match(snapshot, /approval_policy="never"/);
  for (const value of [{ apiKey: 'SYNTHETIC_SECRET' }, { model: 'bad\nmodel' }, { sandbox_mode: 'danger-full-access' },
    { model_reasoning_effort: { toString() { return 'high'; }, token: 'SYNTHETIC_SECRET' } }])
    assert.throws(() => approvedCodexSettings(value), error => error.code === 'REQUEST_INVALID');
});

test('production binding store preserves the first pin, survives adapter restart and retains revocation tombstones', async () => {
  const state = { bindings: {}, revoked: {}, used: {} }, storage = { async atomic(operation) { return operation(state); } };
  const store = createRuntimeBindingStore(storage);
  const binding = { bindingRef: 'binding-a', accountRef: 'account-a', principalRef: 'principal-a', workspaceRef: 'workspace-a',
    sessionRef: 'session-a', sessionEpoch: 1, credentialGeneration: 2, scopeRevision: 1, accountEpochFloor: 2 };
  await store.reserveBinding(binding);
  assert.deepEqual(await createRuntimeBindingStore(storage).readBinding('session-a'), binding);
  await assert.rejects(store.reserveBinding({ ...binding, accountRef: 'account-b' }), error => error.code === 'BINDING_INVALID');
  await store.revoke('session-a');
  state.bindings['session-a'] = binding;
  await assert.rejects(store.readBinding('session-a'), error => error.code === 'REVOKED');
});

test('binding storage corruption and unknown secret-bearing fields fail closed', async () => {
  const state = { bindings: {}, revoked: {}, used: {} }, store = createRuntimeBindingStore({ async atomic(operation) { return operation(state); } });
  await assert.rejects(store.reserveBinding({ token: 'SYNTHETIC_SECRET' }), error => error.code === 'BINDING_INVALID');
  assert.deepEqual(state.bindings, {});
  state.bindings.foreign = { accountRef: 'foreign' };
  await assert.rejects(store.readBinding('unknown'), error => error.code === 'ACCOUNT_UNAVAILABLE');
});

test('actual Linux A/B children receive separate approved homes, no ambient tokens and unchanged global config', native, async t => {
  const f = await fixture(t), out = output(), observed = [];
  let ready; const reached = new Promise(resolve => { ready = resolve; }); f.ready = ready;
  f.session = 'session-a';
  const first = f.gate.run(f.invocation(['--account', f.a, 'exec']), out.streams, async inv => { observed.push(await actualChild(f, inv, 'linger')); return 0; });
  await reached;
  f.session = 'session-b';
  const second = f.gate.run(f.invocation(['--account', f.b, 'exec']), out.streams, async inv => { observed.push(await actualChild(f, inv)); return 0; });
  await Promise.all([first, second]);
  assert.equal(observed.length, 2); assert.notEqual(observed[0].pid, observed[1].pid);
  assert.notEqual(observed[0].home, observed[1].home);
  assert.equal(observed.every(x => !x.ambient && x.config === approvedCodexSettings({ model: 'approved' })), true);
  assert.equal(await readFile(join(f.original, 'config.toml'), 'utf8'), 'model="original"\n');
  assert.equal(f.closed, 2);
});

test('A/A children get distinct mutable homes while the stored binding stays pinned after default changes', native, async t => {
  const f = await fixture(t), out = output(), homes = [];
  let ready; const reached = new Promise(resolve => { ready = resolve; }); f.ready = ready;
  const first = f.gate.run(f.invocation(['exec']), out.streams, async inv => { homes.push(inv.environment.CODEX_HOME); await actualChild(f, inv, 'linger'); return 0; });
  await reached;
  await f.registry.setDefault('codex', f.b);
  await f.gate.run(f.invocation(['exec']), out.streams, async inv => { homes.push(inv.environment.CODEX_HOME); await actualChild(f, inv); return 0; });
  await first;
  assert.notEqual(homes[0], homes[1]); assert.equal(f.prepares.every(p => p.binding.accountRef === f.a), true);
});

test('resume/fork require original host association and cannot select a new principal', native, async t => {
  const f = await fixture(t), out = output(), next = async () => 0;
  await f.gate.run(f.invocation(['exec']), out.streams, next);
  f.source = 'session-a'; f.session = 'session-fork';
  await f.gate.run(f.invocation(['fork', 'thread-original']), out.streams, next);
  assert.equal(f.bindings.get('session-fork').accountRef, f.a);
  await assert.rejects(f.gate.run(f.invocation(['--account', f.b, 'resume', 'thread-original']), out.streams, next), error => error.code === 'BINDING_INVALID');
  f.source = 'unknown'; await assert.rejects(f.gate.run(f.invocation(['resume', 'missing']), out.streams, next), error => error.code === 'SESSION_STALE');
});

test('logout fences stored bindings and kills an actual running synthetic child', native, async t => {
  const f = await fixture(t), out = output(); let ready;
  const reached = new Promise(resolve => { ready = resolve; }); f.ready = ready;
  const operation = f.gate.run(f.invocation(['exec']), out.streams, async inv => { await actualChild(f, inv, true); return 0; });
  const rejected = assert.rejects(operation, error => error.code === 'REVOKED');
  await reached; await f.lifecycle.invalidateAccount(f.a, 'logout'); await rejected;
  await assert.rejects(f.gate.run(f.invocation(['exec']), out.streams, async () => 0), error => error.code === 'CREDENTIAL_STALE');
  assert.equal(f.closed, 1);
});

test('refresh advances protected generation and stale runtime bindings cannot be reused', native, async t => {
  const f = await fixture(t), out = output();
  await f.gate.run(f.invocation(['exec']), out.streams, async () => 0);
  const lease = await f.lifecycle.lease(f.a);
  try { await f.lifecycle.refresh(lease); } finally { f.lifecycle.releaseLease(lease); }
  await assert.rejects(f.gate.run(f.invocation(['exec']), out.streams, async () => 0), error => error.code === 'CREDENTIAL_STALE');
  const pinned = f.bindings.get('session-a'), current = (await f.registry.snapshot()).accounts.find(row => row.accountRef === f.a);
  const renewal = { ...pinned, bindingRef: 'binding-renewed', sessionEpoch: pinned.sessionEpoch + 1,
    credentialGeneration: current.credentialGeneration, accountEpochFloor: current.sessionEpoch };
  await assert.rejects(f.host.renewBinding(pinned.bindingRef, { ...renewal, principalRef: 'foreign' }), error => error.code === 'BINDING_INVALID');
  await f.host.renewBinding(pinned.bindingRef, renewal);
  await f.gate.run(f.invocation(['exec']), out.streams, async () => 0);
  assert.equal(f.prepares.at(-1).binding.accountRef, f.a);
  assert.equal(f.prepares.at(-1).binding.credentialGeneration, current.credentialGeneration);
});

test('managed unsafe profile/config/workspace overrides fail before native preparation', native, async t => {
  const f = await fixture(t), out = output();
  for (const token of ['--yolo', '--sandbox=danger-full-access', '--add-dir=/tmp', '-c', '-C/tmp', '--profile=unsafe'])
    await assert.rejects(f.gate.run(f.invocation(['exec', token]), out.streams, async () => 0), error => error.code === 'ISOLATION_UNPROVEN');
  assert.equal(f.prepares.length, 0);
});

test('native secrecy remains unproven: actual same-user read succeeds, admission denial prevents managed launch', native, async t => {
  const f = await fixture(t), secret = join(f.dir, 'broker-marker');
  await writeFile(secret, 'SYNTHETIC_PRIVATE_MARKER', { mode: 0o600 });
  const child = spawn(process.execPath, ['-e', 'process.stdout.write(require("node:fs").readFileSync(process.argv[1]))', secret], { stdio: ['ignore', 'pipe', 'pipe'] });
  const reading = once(child.stdout, 'data'), exit = once(child, 'exit');
  assert.equal((await reading)[0].toString(), 'SYNTHETIC_PRIVATE_MARKER'); await exit;
  f.admitted = false;
  await assert.rejects(f.gate.run(f.invocation(['exec']), output().streams, async () => { throw Error('must not launch'); }));
  assert.equal(f.prepares.length, 0);
});

test('actual CLI/app-server handlers deny explicit managed selection before executable discovery', native, async t => {
  const f = await fixture(t);
  for (const handler of [cliHandler(), appServerHandler()]) {
    const out = output(); assert.equal(await handler(f.invocation(['--account', f.a, 'exec']), out.streams), 1);
    assert.match(Buffer.concat(out.err).toString(), /MANAGED_UNSUPPORTED/);
  }
});

test('persisted deny fence protects real Bash/Node CLI, app-server and updater with no config mutation', native, async t => {
  const f = await fixture(t);
  const packaged = await buildCli(root, join(f.dir, 'bundle/gestalt.mjs'));
  for (const [executable, entry] of [['bash', join(root, 'public/gestalt')], [process.execPath, packaged]]) {
    const child = spawn(executable, [entry, 'cli', '--', '--account', f.a, 'exec'], {
      env: f.invocation([]).environment, cwd: f.workspace, stdio: ['ignore', 'pipe', 'pipe'] });
    const errors = []; child.stderr.on('data', bytes => errors.push(bytes));
    assert.equal((await once(child, 'exit'))[0], 1);
    assert.match(Buffer.concat(errors).toString(), /MANAGED_UNSUPPORTED/);
  }
  await mkdir(join(f.gestalt, 'account-management')); await writeFile(join(f.gestalt, 'account-management/configured'), 'managed\n');
  for (const handler of [cliHandler(), appServerHandler(), createSetupHandlers({ version: 'test', help: '' }).update]) {
    const out = output(); assert.equal(await handler(f.invocation(['exec']), out.streams), 1);
    assert.match(Buffer.concat(out.err).toString(), /DOWNGRADE_DENIED/);
  }
  for (const [executable, entry] of [['bash', join(root, 'public/gestalt')], [process.execPath, packaged]]) {
  for (const argv of [['cli','exec'], ['cli','resume','old'], ['cli','fork','old'], ['__codex-app-server', '/bin/false'], ['codex','update'],
    ['update','--component=codex'], ['update-restart', '--component=codex'], ['__update-restart-worker']]) {
    const child = spawn(executable, [entry, ...argv], { env: f.invocation([]).environment, cwd: f.workspace, stdio: ['ignore','pipe','pipe'] });
    const errors = []; child.stderr.on('data', b => errors.push(b));
    const [status] = await once(child, 'exit');
    assert.equal(status, 1); assert.match(Buffer.concat(errors).toString(), /DOWNGRADE_DENIED/);
  }
  }
  assert.equal(await readFile(join(f.original, 'config.toml'), 'utf8'), 'model="original"\n');
});

test('overlapping mutable-home rejection cannot clear another active owner claim', native, async t => {
  const f = await fixture(t), out = output(); let release, ready;
  const held = new Promise(resolve => { release = resolve; }), reached = new Promise(resolve => { ready = resolve; });
  const first = f.gate.run(f.invocation(['exec']), out.streams, async () => { ready(); await held; return 0; });
  try {
    await reached;
    f.host.prepare = async () => ({ executable: f.nativeExecutable, environment: f.prepares[0].env, async close() {} });
    for (let i = 0; i < 2; i++)
      await assert.rejects(f.gate.run(f.invocation(['exec']), out.streams, async () => 0), error => error.code === 'ISOLATION_UNPROVEN');
  } finally { release(); }
  await first;
});

test('unknown descendant ownership retains private-home claims instead of advertising cleanup', native, async t => {
  const f = await fixture(t), out = output(), observed = [];
  const original = f.host.prepare;
  f.host.prepare = async (...args) => { const prepared = await original(...args); return { ...prepared, async close(state) { observed.push(state); } }; };
  await f.gate.run(f.invocation(['exec']), out.streams, async inv => { inv.accountSession.retainUnknown(); return 1; });
  assert.deepEqual(observed, ['unknown']);
  f.host.prepare = async () => ({ executable: f.nativeExecutable, environment: f.prepares[0].env, async close() {} });
  await assert.rejects(f.gate.run(f.invocation(['exec']), out.streams, async () => 0), error => error.code === 'ISOLATION_UNPROVEN');
});

test('real RuntimeCommands native ownership receives account revocation and settles its child tree', { ...native, timeout: 60000 }, async t => {
  const f = await fixture(t), helper = await buildOwnedProcess(root, join(f.dir, 'native'));
  t.diagnostic('Native Linux ownership helper SHA256: ' + createHash('sha256').update(await readFile(helper)).digest('hex'));
  const port = new NativeOwnedProcesses(helper), out = output();
  let ready, commands, unlisten, claim;
  const reached = new Promise(resolve => { ready = resolve; });
  const operation = f.gate.run(f.invocation(['exec']), out.streams, async inv => {
    commands = new RuntimeCommands(inv, out.streams, process.execPath, port);
    unlisten = commands.listen();
    try {
      const lease = await commands.launch(process.execPath, ['-e', 'console.log("owned-ready");setInterval(()=>{},1000)'],
        { stdin: empty(), stdout: async bytes => { if (bytes.toString().includes('owned-ready')) ready(); }, stderr: out.streams.stderr });
      await lease.result; claim = await lease.stop(); return 0;
    } finally { await commands.stop(); unlisten(); }
  });
  const rejected = assert.rejects(operation, error => error.code === 'REVOKED');
  try {
    await Promise.race([reached, operation.then(() => { throw Error('child ended before readiness'); }, error => { throw error; })]);
    await f.manager.logout({ accountRef: f.a });
    await rejected;
    assert.equal(claim.kind, 'released'); assert.equal(commands.unknown.length, 0);
    t.diagnostic('Native ownership release: ' + JSON.stringify(claim));
  } finally { await commands?.stop(); unlisten?.(); }
});

test('logout while private preparation waits is denied before process dispatch', native, async t => {
  const f = await fixture(t), out = output(); let ready, release;
  const reached = new Promise(resolve => { ready = resolve; }), held = new Promise(resolve => { release = resolve; });
  const original = f.host.prepare;
  f.host.prepare = async (...args) => { ready(); await held; return original(...args); };
  let dispatched = false;
  const operation = f.gate.run(f.invocation(['exec']), out.streams, async () => { dispatched = true; return 0; });
  const rejected = assert.rejects(operation, error => ['REVOKED', 'BINDING_INVALID'].includes(error.code));
  try { await reached; await f.lifecycle.invalidateAccount(f.a, 'logout'); } finally { release(); }
  await rejected; assert.equal(dispatched, false);
});

test('failed cleanup reports unknown outcome and retains mutable-home claims', native, async t => {
  const f = await fixture(t), out = output(), original = f.host.prepare;
  f.host.prepare = async (...args) => { const prepared = await original(...args); return { ...prepared, async close() { throw Error('SYNTHETIC_PRIVATE_ERROR'); } }; };
  await assert.rejects(f.gate.run(f.invocation(['exec']), out.streams, async () => 0), error => error.code === 'OUTCOME_UNKNOWN');
  f.host.prepare = async () => ({ executable: f.nativeExecutable, environment: f.prepares[0].env, async close() {} });
  await assert.rejects(f.gate.run(f.invocation(['exec']), out.streams, async () => 0), error => error.code === 'ISOLATION_UNPROVEN');
});

test('fork source revocation during preparation prevents destination dispatch', native, async t => {
  const f = await fixture(t), out = output();
  await f.gate.run(f.invocation(['exec']), out.streams, async () => 0);
  f.source = 'session-a'; f.session = 'fork-destination';
  const original = f.host.prepare;
  f.host.prepare = async (...args) => { const result = await original(...args); await f.host.revoke('session-a'); return result; };
  let dispatched = false;
  await assert.rejects(f.gate.run(f.invocation(['fork', 'thread-principal-a']), out.streams, async () => { dispatched = true; return 0; }),
    error => error.code === 'REVOKED');
  assert.equal(dispatched, false);
});

async function installEngine(f) {
  f.host.authorizeProtocol = async (_binding, direction, method, params) => {
    if (direction !== 'client-request' || method !== 'turn/start' || !params ||
        Object.keys(params).some(k => !['threadId','input','model'].includes(k))) throw Error('synthetic policy denied');
  };
  const engine = join(f.dir, 'trusted-engine.mjs');
  // The isolated PATH excludes setup-node. The synthetic MCP bridge must
  // report the same Node executable as the manager running these tests.
  const source = await readFile(join(root, 'tests/fixtures/account-management/codex-runtime-engine.mjs'), 'utf8');
  await writeFile(engine, source.replace(/^#!\/usr\/bin\/env node\n/, () => `#!${process.execPath}\n`), { mode: 0o755 });
  f.nativeExecutable = engine;
  const original = f.host.prepare;
  f.host.prepare = async (binding, settings) => {
    const prepared = await original(binding, settings);
    await writeFile(join(prepared.environment.CODEX_HOME, 'synthetic-identity.json'), JSON.stringify({
      accountRef: binding.accountRef, principalRef: binding.principalRef }));
    await mkdir(join(prepared.environment.CODEX_HOME, 'bin'));
    const runtime = join(f.gestalt, 'runtime/context-mode'); await mkdir(runtime, { recursive: true });
    await writeFile(join(runtime, '.context-mode-prepared.json'), JSON.stringify({
      packageVersion: '1.0.0', platform: process.platform, arch: process.arch, nodeModulesAbi: process.versions.modules }));
    if (f.engineOutput) await writeFile(join(prepared.environment.XDG_STATE_HOME, 'output-mode'), f.engineOutput);
    if (f.delayConfig) await writeFile(join(prepared.environment.XDG_STATE_HOME, 'delay-config'), 'hold');
    if (f.delayRead) await writeFile(join(prepared.environment.XDG_STATE_HOME, 'delay-thread-read'), 'hold');
    if (f.unsafePolicy) await writeFile(join(prepared.environment.XDG_STATE_HOME, 'unsafe-effective-policy'), f.policyMode || 'synthetic');
    return prepared;
  };
  const helper = await buildOwnedProcess(root, join(f.dir, 'engine-owner'));
  f.engineOwnerSha256 = createHash('sha256').update(await readFile(helper)).digest('hex');
  const nativePort = new NativeOwnedProcesses(helper), calls = [];
  const port = { async launch(executable, invocation, streams, limits) {
    calls.push({ executable, argv: [...invocation.argv], environment: { ...invocation.environment } });
    return nativePort.launch(executable, invocation, streams, limits);
  } };
  return { port, calls };
}
async function engineEvents(f) {
  const values = [];
  for (const entry of f.prepares) try {
    const data = await readFile(join(entry.env.XDG_STATE_HOME, 'engine-events.jsonl'), 'utf8');
    values.push(...data.trim().split('\n').filter(Boolean).map(line => JSON.parse(line)));
  } catch (error) { if (error.code !== 'ENOENT') throw error; }
  return values;
}
async function releaseEngine(f, control) {
  for (const entry of f.prepares) await writeFile(join(entry.env.XDG_STATE_HOME, control + '.release'), 'released');
}
async function waitEngineGate(f, control) {
  for (let attempt = 0; attempt < 500; attempt++) {
    if ((await engineEvents(f)).some(event => event.kind === 'gate' && event.control === control)) return;
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  throw Error('synthetic native gate did not arrive');
}
function appConnection(f, port) {
  const input = new PassThrough(), out = output(), pending = new Map(), messages = [];
  let sequence = 0;
  const streams = { ...out.streams, stdin: input, stdout: async bytes => {
    out.out.push(Buffer.from(bytes));
    for (const line of bytes.toString().trim().split('\n')) if (line) {
      const value = JSON.parse(line); messages.push(value);
      if (pending.has(value.id)) { pending.get(value.id).resolve(value); pending.delete(value.id); }
    }
  }, stderr: async bytes => { out.err.push(Buffer.from(bytes)); f.stderrObserver?.(bytes.toString()); } };
  const result = appServerHandler(port, f.gate)(f.invocation([f.nativeExecutable, '--listen', 'stdio://']), streams);
  void result.then(() => { for (const waiter of pending.values()) waiter.reject(Error('connection closed')); pending.clear(); });
  return { result, out, messages, input, request(method, params) {
    const id = ++sequence;
    return new Promise((resolve, reject) => {
      pending.set(id, { resolve, reject }); input.write(JSON.stringify({ id, method, params }) + '\n');
    });
  }, async close() { input.end(); return result; } };
}

test('actual cliHandler admits a synthetic native engine with pinned executable, argv, identity and settings', { ...native, timeout: 60000 }, async t => {
  const f = await fixture(t), engine = await installEngine(f), out = output();
  const decoy = join(f.workspace, 'codex');
  await writeFile(decoy, '#!/bin/sh\nexit 99\n', { mode: 0o755 });
  const invocation = f.invocation(['--', '--account', f.a, '--model', 'test', 'exec', '--', 'resume']);
  invocation.environment.PATH = f.workspace;
  for (const argv of [['--', 'logout'], ['--model', 'test', 'login'], ['exec', 'resume', 'old-thread'], ['--unknown-option', 'exec']]) {
    const refused = output();
    assert.equal(await cliHandler(false, engine.port, false, undefined, f.gate)(f.invocation(argv), refused.streams), 1);
  }
  assert.equal(engine.calls.length, 0);
  assert.equal(await cliHandler(false, engine.port, false, undefined, f.gate)(invocation, out.streams), 0,
    Buffer.concat(out.err).toString());
  const actual = JSON.parse(Buffer.concat(out.out).toString().trim().split('\n').at(-1));
  assert.equal(actual.identity.principalRef, 'principal-a'); assert.equal(actual.ambient, false);
  assert.deepEqual(actual.argv.slice(actual.argv.indexOf('--')), ['--', 'resume']);
  assert.ok(actual.argv.includes('exec')); assert.ok(!actual.argv.includes('--account'));
  assert.equal(actual.home, f.prepares[0].env.CODEX_HOME);
  assert.equal(actual.settings, approvedCodexSettings({ model: 'approved' }));
  assert.equal(engine.calls.every(call => call.executable === f.nativeExecutable ||
    call.executable === process.execPath && call.argv[0] === f.nativeExecutable), true);
  assert.equal(await readFile(join(f.original, 'config.toml'), 'utf8'), 'model="original"\n');
  t.diagnostic('Actual cliHandler synthetic engine observation: ' + JSON.stringify({ executable: f.nativeExecutable, ...actual }));
});

test('actual cliHandler refuses unsafe, missing, broad-write and changed final native policy', { ...native, timeout: 60000 }, async t => {
  for (const mode of ['synthetic', 'missing', 'unavailable', 'broad-writes', 'after-discovery']) {
    const f = await fixture(t); f.unsafePolicy = true; f.policyMode = mode;
    const engine = await installEngine(f), out = output();
    assert.equal(await cliHandler(false, engine.port, false, undefined, f.gate)(f.invocation(['exec', 'ok']), out.streams), 1, mode);
    if (mode === 'synthetic') {
      const help = output();
      assert.equal(await cliHandler(false, engine.port, false, undefined, f.gate)(f.invocation(['--help']), help.streams), 1);
    }
    assert.equal((await engineEvents(f)).some(event => event.kind === 'final-cli'), false, mode);
    assert.equal(await readFile(join(f.original, 'config.toml'), 'utf8'), 'model="original"\n');
  }
});

test('actual cliHandler refuses noncanonical managed app-server before any native launch', native, async t => {
  const f = await fixture(t), out = output(); let launches = 0;
  const port = { async launch() { launches++; throw Error('must not launch'); } };
  assert.equal(await cliHandler(false, port, false, undefined, f.gate)(f.invocation(['--model', 'test', 'app-server']), out.streams), 1);
  assert.equal(launches, 0);
});

test('actual appServerHandler admits a synthetic engine and blocks unsafe or unrelated runtime methods', { ...native, timeout: 60000 }, async t => {
  const f = await fixture(t), engine = await installEngine(f), connection = appConnection(f, engine.port);
  try {
    const initialized = await connection.request('initialize', { clientInfo: { name: 'synthetic-client', version: '1' } });
    assert.equal(initialized.result.userAgent, 'codex/0.160.0 synthetic');
    const observed = (await engineEvents(f)).find(event => event.kind === 'initialize');
    assert.equal(observed.identity.principalRef, 'principal-a');
    t.diagnostic('Actual appServerHandler synthetic engine observation: ' + JSON.stringify({
      executable: engine.calls[0].executable, ownerHelperSha256: f.engineOwnerSha256, ...observed }));
    const started = await connection.request('thread/start', { cwd: f.workspace, approvalPolicy: 'never', sandbox: 'workspace-write' });
    assert.equal(started.result.thread.id, 'thread-principal-a');
    const turn = await connection.request('turn/start', { threadId: 'thread-principal-a', input: [{ type: 'text', text: 'synthetic input' }] });
    assert.equal(turn.result.turn.id, 'turn-a');
    const forked = await connection.request('thread/fork', { threadId: 'thread-principal-a' });
    assert.equal(forked.result.thread.id, 'thread-principal-a-fork');
    assert.equal(Object.hasOwn(forked.result.thread, 'sessionId'), false);
    assert.equal(Object.hasOwn(forked.result.thread, 'forkedFromId'), false);
    assert.ok(connection.messages.some(message => message.method === 'item/agentMessage/delta' && message.params.delta === 'LEGITIMATE_STREAM'));
    for (const [method, params] of [
      ['command/exec', { command: ['/bin/true'] }], ['config/value/write', { keyPath: 'sandbox_mode', value: 'danger-full-access' }],
      ['account/login/start', { type: 'chatgpt' }], ['thread/start', { config: { sandbox_mode: 'danger-full-access' } }],
      ['thread/start', { approvalPolicy: 'on-request' }], ['thread/start', { sandbox: 'danger-full-access' }],
      ['turn/start', { threadId: 'thread-principal-a', input: [], sandboxPolicy: { type: 'dangerFullAccess' } }],
    ]) assert.ok((await connection.request(method, params)).error);
    connection.input.write(JSON.stringify({ id: { secret: 'SYNTHETIC_REJECTED_ID_SECRET' }, method: 'config/read' }) + '\n');
    await connection.request('ping', {});
    assert.equal(JSON.stringify(connection.messages).includes('SYNTHETIC_REJECTED_ID_SECRET'), false);
    const config = await connection.request('config/read', { includeLayers: false });
    assert.deepEqual(config.result.config, { approval_policy: 'never', sandbox_mode: 'workspace-write', model: 'approved' });
  } finally { assert.equal(await connection.close(), 0); }
  const events = await engineEvents(f);
  assert.equal(events.some(event => event.method === 'command/exec' || event.method === 'config/value/write' || event.method === 'account/login/start'), false);
  assert.equal(JSON.stringify(events).includes('SYNTHETIC_REJECTED_ID_SECRET'), false);
  assert.equal(engine.calls[0].executable, f.nativeExecutable);
  assert.equal(engine.calls[0].environment.CODEX_HOME, f.prepares[0].env.CODEX_HOME);
  assert.equal(await readFile(join(f.original, 'config.toml'), 'utf8'), 'model="original"\n');
});

test('managed app-server refuses a caller-chosen native executable', native, async t => {
  const f = await fixture(t), out = output(); let launches = 0;
  const port = { async launch() { launches++; throw Error('must not launch'); } };
  assert.equal(await appServerHandler(port, f.gate)(f.invocation(['/bin/false', '--listen', 'stdio://']), out.streams), 1);
  assert.equal(launches, 0); assert.match(Buffer.concat(out.err).toString(), /OPERATION_DENIED/);
});

test('actual app-server refuses an unsafe effective native policy before creating a thread', { ...native, timeout: 60000 }, async t => {
  const f = await fixture(t); f.unsafePolicy = true;
  const engine = await installEngine(f), connection = appConnection(f, engine.port);
  try {
    await connection.request('initialize', { clientInfo: { name: 'synthetic-client', version: '1' } });
    assert.ok((await connection.request('thread/start', {})).error);
  } finally { assert.equal(await connection.close(), 1); }
  assert.equal((await engineEvents(f)).some(event => event.method === 'thread/start'), false);
});

test('source revocation during actual app-server config wait blocks forwarding the delayed thread request', { ...native, timeout: 60000 }, async t => {
  const f = await fixture(t); await f.gate.run(f.invocation(['exec']), output().streams, async () => 0);
  f.source = 'session-a'; f.session = 'fork-live'; f.delayConfig = true;
  const engine = await installEngine(f);
  const connection = appConnection(f, engine.port);
  try {
    await connection.request('initialize', { clientInfo: { name: 'synthetic-client', version: '1' } });
    const request = connection.request('thread/start', {});
    await waitEngineGate(f, 'delay-config'); await f.host.revoke('session-a'); await releaseEngine(f, 'delay-config');
    assert.ok((await request).error);
  } finally { await releaseEngine(f, 'delay-config'); assert.equal(await connection.close(), 1); }
  assert.equal((await engineEvents(f)).some(event => event.method === 'thread/start'), false);
});

test('destination revocation discards a delayed actual app-server history response', { ...native, timeout: 60000 }, async t => {
  const f = await fixture(t); f.delayRead = true;
  const engine = await installEngine(f);
  const connection = appConnection(f, engine.port);
  try {
    await connection.request('initialize', { clientInfo: { name: 'synthetic-client', version: '1' } });
    const request = connection.request('thread/read', { threadId: 'thread-principal-a' });
    const closed = assert.rejects(request, /connection closed/);
    await waitEngineGate(f, 'delay-thread-read'); await f.host.revoke('session-a'); await releaseEngine(f, 'delay-thread-read'); await closed;
  } finally { await releaseEngine(f, 'delay-thread-read'); assert.equal(await connection.close(), 1); }
  assert.equal(JSON.stringify(connection.messages).includes('SYNTHETIC_PRIVATE_HISTORY'), false);
});

test('actual app-server discards foreign native output and suppresses raw native diagnostics', { ...native, timeout: 60000 }, async t => {
  for (const mode of ['foreign-notification', 'foreign-history']) {
    const f = await fixture(t); f.engineOutput = mode;
    const engine = await installEngine(f), connection = appConnection(f, engine.port);
    try {
      await connection.request('initialize', { clientInfo: { name: 'synthetic-client', version: '1' } });
      if (mode === 'foreign-history') await assert.rejects(connection.request('thread/read', { threadId: 'thread-principal-a' }), /connection closed/);
      assert.equal(await connection.result, 1);
    } finally { connection.input.end(); }
    assert.equal(JSON.stringify(connection.messages).includes('SYNTHETIC_FOREIGN'), false);
    assert.equal(Buffer.concat(connection.out.err).toString().includes('SYNTHETIC_PRIVATE'), false);
  }
});

test('actual app-server revalidates binding after delayed trusted output association', { ...native, timeout: 60000 }, async t => {
  const f = await fixture(t), engine = await installEngine(f); let reached, release;
  const ready = new Promise(resolve => { reached = resolve; }), held = new Promise(resolve => { release = resolve; });
  f.outputHook = async output => { if (output.method === 'thread/read') { reached(); await held; } };
  const connection = appConnection(f, engine.port);
  try {
    await connection.request('initialize', { clientInfo: { name: 'synthetic-client', version: '1' } });
    const request = assert.rejects(connection.request('thread/read', { threadId: 'thread-principal-a' }), /connection closed/);
    await ready; await f.host.revoke('session-a'); release(); await request;
  } finally { release(); assert.equal(await connection.close(), 1); }
  assert.equal(JSON.stringify(connection.messages).includes('SYNTHETIC_PRIVATE_HISTORY'), false);
});

test('real bwrap namespace denies sibling and broker markers while allowing its own home and workspace', native, async t => {
  const f = await fixture(t), own = join(f.dir, 'sandbox-own'), broker = join(f.dir, 'broker'), sibling = join(f.dir, 'sibling');
  for (const directory of [own, broker, sibling]) await mkdir(directory);
  await writeFile(join(own, 'marker'), 'SYNTHETIC_OWN');
  await writeFile(join(own, 'config.toml'), 'approved');
  await writeFile(join(broker, 'marker'), 'SYNTHETIC_BROKER');
  await writeFile(join(sibling, 'marker'), 'SYNTHETIC_SIBLING');
  const code = 'const fs=require("node:fs");if(fs.readFileSync("/home/account/marker","utf8")!=="SYNTHETIC_OWN")throw Error("own read failed");for(const p of process.argv.slice(1)){try{fs.readFileSync(p);throw Error("private marker readable")}catch(e){if(!["ENOENT","EACCES","EPERM"].includes(e.code))throw e}}try{fs.writeFileSync("/home/account/config.toml","bad");throw Error("config writable")}catch(e){if(!["EROFS","EACCES","EPERM"].includes(e.code))throw e}fs.writeFileSync("/workspace/allowed","ok");console.log("own-read-ok sibling-denied broker-denied config-write-denied workspace-write-ok")';
  const argv = ['--unshare-user', '--unshare-pid', '--die-with-parent', '--clearenv',
    '--ro-bind', '/usr', '/usr', '--symlink', 'usr/lib', '/lib', '--symlink', 'usr/lib64', '/lib64',
    '--ro-bind', process.execPath, '/node',
    '--proc', '/proc', '--dev', '/dev', '--tmpfs', '/tmp', '--dir', '/home', '--dir', '/home/account',
    '--ro-bind', own, '/home/account', '--bind', f.workspace, '/workspace', '--chdir', '/workspace',
    '--setenv', 'PATH', '/usr/bin:/bin', '--setenv', 'HOME', '/home/account', '--',
    '/node', '-e', code, join(sibling, 'marker'), join(broker, 'marker')];
  let result;
  try { result = await promisify(execFile)('bwrap', argv, { timeout: 10000 }); }
  catch (error) {
    if (error.code === 'ENOENT' || /(?:namespace|unshare).*(?:not permitted|denied)|No permissions to create/i.test(error.stderr ?? '')) {
      t.skip('native namespace capability unavailable; managed admission remains disabled'); return;
    }
    throw error;
  }
  assert.equal(result.stdout.trim(), 'own-read-ok sibling-denied broker-denied config-write-denied workspace-write-ok');
  assert.equal(await readFile(join(own, 'config.toml'), 'utf8'), 'approved');
  assert.equal(await readFile(join(f.workspace, 'allowed'), 'utf8'), 'ok');
  t.diagnostic('Experimental native filesystem namespace evidence only: ' + result.stdout.trim() + '; stock managed modes remain disabled');
});
