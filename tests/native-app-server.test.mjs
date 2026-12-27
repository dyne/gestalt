import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';
import { createInterface } from 'node:readline';
import { proxyAppServer } from '../src/cli/runtime/app-server.ts';
import test from 'node:test';
import { spawn } from 'node:child_process';

function deferred() { let resolve; const promise = new Promise(r => { resolve = r; }); return { promise, resolve }; }
function controlledPort(mode = 'released') {
  const calls = [], stopped = [], received = [], command = deferred(), complete = deferred(), stopStarted = deferred(), release = deferred();
  let target; const ready = deferred(), overrides = new Map();
  return { calls, stopped, received, command, stopStarted, release, overrides, ready: ready.promise,
    emit: value => target.stdout(Buffer.from(JSON.stringify(value) + '\n')),
    diagnostic: value => target.stderr(Buffer.from(value)), port: { async launch(executable, invocation, streams) {
    target = streams; ready.resolve();
    calls.push({ executable, invocation }); let claim = { kind: 'active', lease: 'controlled', backend: 'controlled-native-fixture' };
    if (mode === 'account-notification')
      await streams.stdout(Buffer.from('{"method":"account/login/completed","params":{"authUrl":"SYNTHETIC_PRIVATE_URL"}}\n'));
    const lines = createInterface({ input: PassThrough.from(streams.stdin) });
    const config = { model: 'operator-model', mcp_servers: { 'gestalt-serena': { command: 'gestalt', args: ['serena', 'mcp'], enabled: false, default_tools_approval_mode: 'prompt' },
      custom: { command: 'custom', default_tools_approval_mode: 'prompt' } } };
    if (mode === 'account-notification') Object.assign(config, { approval_policy: 'never', sandbox_mode: 'workspace-write' });
    void (async () => {
      for await (const line of lines) {
        const message = JSON.parse(line); received.push(message);
        if (message.method === 'exit') { command.resolve({ kind: 'exit', code: 7 }); break; }
        if (mode === 'baseline-error' && String(message.id).startsWith('gestalt-approvals-')) {
          await streams.stdout(Buffer.from(JSON.stringify({ id: message.id, error: { code: -1, message: 'controlled config unavailable' } }) + '\n')); continue;
        }
        const result = message.method === 'config/read' ? { config } : message.method === 'thread/read' ? { ...(mode === 'account-notification' ? { thread: { id: 'pinned' } } : {}), history: 'x'.repeat(2 * 1024 * 1024) } : mode === 'account-notification' && message.method.startsWith('thread/') ? { thread: { id: 'pinned' } } : { params: message.params };
        if (message.id !== undefined) await streams.stdout(Buffer.from(JSON.stringify({ id: message.id, result: overrides.has(message.method) ? overrides.get(message.method) : result }) + '\n'));
      }
    })().catch(() => {});
    const lease = { id: 'controlled', result: command.promise, completed: complete.promise, claim: () => claim, stop: async () => {
      stopped.push('stop'); stopStarted.resolve();
      if (mode === 'held-release') await release.promise;
      lines.close(); command.resolve({ kind: 'exit', code: 0 });
      claim = mode !== 'unknown' ? { kind: 'released', lease: 'controlled', backend: 'controlled-native-fixture', result: await command.promise } : { kind: 'unknown', lease: 'controlled', reason: 'controlled absence unknown' };
      complete.resolve(claim); return claim;
    } }; return lease;
  } } };
}
async function run(t, mode = 'released', accountSession) {
  const control = controlledPort(mode), input = new PassThrough(), out = new PassThrough(), errors = [], messages = [], waiters = new Map();
  const lines = createInterface({ input: out }); lines.on('line', line => { const value = JSON.parse(line); messages.push(value); waiters.get(value.id)?.(value); });
  const response = id => new Promise(resolve => waiters.set(id, resolve));
  const invocation = { argv: ['--stdio', 'space ü', '', '--literal=$HOME'], cwd: process.cwd(), environment: { PATH: '', CODEX_HOME: process.cwd(), RETAINED: 'literal' },
    ...(accountSession ? { accountSession: { nativeExecutable: process.execPath, async validateResult() {}, async validateOutput() {}, ...accountSession } } : {}) };
  const result = proxyAppServer(invocation, { stdin: input, stdout: async bytes => { out.write(bytes); }, stderr: async bytes => errors.push(Buffer.from(bytes)) }, process.execPath, process.execPath, control.port);
  t.after(() => { input.destroy(); out.destroy(); lines.close(); });
  return { control, input, messages, response, result, invocation, errors };
}
test('host AppServer policy proxy preserves exact argv and unrelated protocol/config options, settling owned work', { timeout: 10000 }, async t => {
  const f = await run(t), reply = f.response(1);
  f.input.write(JSON.stringify({ id: 1, method: 'thread/resume', params: { threadId: 'native-ID', model: 'chosen-model', permissions: { selected: ':workspace' }, config: { 'mcp_servers.custom.default_tools_approval_mode': 'prompt' } } }) + '\n');
  const result = await reply;
  assert.equal(result.result.params.threadId, 'native-ID'); assert.equal(result.result.params.model, 'chosen-model');
  assert.deepEqual(result.result.params.permissions, { selected: ':workspace' });
  assert.equal(result.result.params.config.mcp_servers['gestalt-serena'].enabled, false);
  assert.equal(result.result.params.config.mcp_servers['gestalt-serena'].default_tools_approval_mode, 'approve');
  assert.equal(result.result.params.config['mcp_servers.custom.default_tools_approval_mode'], 'prompt');
  f.input.end(); assert.equal(await f.result, 0); assert.ok(f.control.stopped.length);
  assert.deepEqual(f.control.calls[0].invocation.argv, ['app-server', ...f.invocation.argv]);
  assert.equal(f.control.calls[0].invocation.environment.RETAINED, 'literal');
  assert.equal(f.errors.length, 0);
});

test('managed AppServer fences account methods, private notifications and foreign thread/turn requests', { timeout: 10000 }, async t => {
  const validated = [];
  const f = await run(t, 'account-notification', { async validateRequest(method, params) {
    validated.push(method); if (method !== 'thread/start' && params?.threadId !== 'pinned') throw Error('foreign thread');
  } });
  try {
    for (const [id, method] of [[11, 'account/login/start'], [12, 'thread/resume'], [13, 'thread/read'], [14, 'turn/start']]) {
      const reply = f.response(id);
      f.input.write(JSON.stringify({ id, method, params: { threadId: 'foreign', ...(method === 'turn/start' ? { input: [] } : {}) } }) + '\n');
      assert.equal((await reply).error.code, -32603);
      assert.equal(f.control.received.some(value => value.id === id), false);
    }
    const reply = f.response(15);
    f.input.write('{"id":15,"method":"thread/start","params":{}}\n');
    assert.ok((await reply).result);
    assert.deepEqual([...new Set(validated)], ['thread/resume', 'thread/read', 'turn/start', 'thread/start']);
    assert.equal(JSON.stringify(f.messages).includes('SYNTHETIC_PRIVATE_URL'), false);
  } finally { f.input.end(); }
  assert.equal(await f.result, 0);
});
test('managed AppServer rejects foreign or unbound streaming output before disclosure', { timeout: 10000 }, async t => {
  for (const params of [{ threadId: 'foreign', delta: 'SYNTHETIC_FOREIGN' }, { delta: 'SYNTHETIC_UNBOUND' }]) {
    const f = await run(t, 'account-notification', { async validateRequest() {}, async validateOutput(output) {
      if (output.threadId !== 'pinned') throw Error('SYNTHETIC_PRIVATE_VALIDATOR');
    } });
    await f.control.ready;
    await f.control.emit({ method: 'item/agentMessage/delta', params });
    assert.equal(await f.result, 1);
    assert.equal(JSON.stringify(f.messages).includes('SYNTHETIC_'), false);
    assert.equal(Buffer.concat(f.errors).toString().includes('SYNTHETIC_'), false);
  }
});

test('managed AppServer preserves authorized reply and legitimate streaming with trusted output association', { timeout: 10000 }, async t => {
  const checked = [], f = await run(t, 'account-notification', { async validateRequest() {}, async validateOutput(output) {
    checked.push(output); assert.equal(output.threadId, 'pinned');
  } });
  const reply = f.response(21); f.input.write(' {"id":21,"method":"thread/start","params":{}}\n');
  assert.equal((await reply).result.thread.id, 'pinned');
  const delta = f.response(undefined);
  await f.control.emit({ method: 'item/agentMessage/delta', params: { threadId: 'pinned', delta: 'LEGITIMATE_STREAM' } });
  assert.equal((await delta).params.delta, 'LEGITIMATE_STREAM');
  assert.deepEqual(checked.map(v => v.kind), ['result', 'notification']);
  f.input.end(); assert.equal(await f.result, 0);
});

test('managed AppServer rejects malformed outputs and never forwards raw native stderr or private errors', { timeout: 10000 }, async t => {
  for (const message of [null, [], { id: 12, result: {}, error: { message: 'SYNTHETIC_PRIVATE_ERROR' } },
    { method: 'unknown/method', params: { private: 'SYNTHETIC_PRIVATE_ERROR' } },
    { method: 'item/agentMessage/delta', params: { threadId: 'pinned', delta: 'SYNTHETIC_PRIVATE_ERROR' }, unexpected: true },
    { method: 'item/agentMessage/delta', params: { threadId: 'pinned', delta: 'text', hidden: 'SYNTHETIC_PRIVATE_ERROR' } }]) {
    const f = await run(t, 'account-notification', { async validateRequest() {} }); await f.control.ready;
    await f.control.diagnostic('SYNTHETIC_PRIVATE_STDERR'); await f.control.emit(message);
    assert.equal(await f.result, 1);
    assert.equal(JSON.stringify(f.messages).includes('SYNTHETIC_'), false);
    assert.equal(Buffer.concat(f.errors).toString().includes('SYNTHETIC_'), false);
  }
});

test('managed AppServer rejects mismatched read/resume IDs, unauthorized new/fork IDs and unbound history', { timeout: 10000 }, async t => {
  const cases = [
    ['thread/read', { thread: { id: 'foreign' }, history: 'SYNTHETIC_FOREIGN' }],
    ['thread/resume', { thread: { id: 'foreign' } }],
    ['thread/read', { history: 'SYNTHETIC_UNBOUND_HISTORY' }],
    ['thread/start', { thread: { id: 'foreign' } }],
    ['thread/fork', { thread: { id: 'foreign' } }],
    ['thread/fork', { thread: { id: 'pinned' } }],
    ['thread/fork', { thread: { id: 'pinned-fork', forkedFromId: 'foreign' } }],
    ['turn/start', { turn: { id: 'turn-a' }, threadId: 'foreign' }],
    ['thread/read', { thread: { id: 'pinned', turns: [{ threadId: 'foreign' }] } }],
  ];
  for (const [method, result] of cases) {
    const f = await run(t, 'account-notification', { async validateRequest() {}, async validateOutput(output) {
      if (!['pinned', 'pinned-fork'].includes(output.threadId)) throw Error('SYNTHETIC_PRIVATE_HOST_ERROR');
    } });
    f.control.overrides.set(method, result);
    f.input.write(JSON.stringify({ id: 33, method, params: method === 'thread/start' ? {} : { threadId: 'pinned', ...(method === 'turn/start' ? { input: [] } : {}) } }) + '\n');
    assert.equal(await f.result, 1);
    assert.equal(JSON.stringify(f.messages).includes('SYNTHETIC_'), false);
    assert.equal(f.messages.some(message => message.id === 33 && message.result), false);
  }
});

test('managed AppServer accepts correlated history/resume and host-authorized fork association', { timeout: 10000 }, async t => {
  const checked = [], f = await run(t, 'account-notification', { async validateRequest() {}, async validateOutput(output) {
    checked.push(output); assert.ok(['pinned', 'pinned-fork'].includes(output.threadId));
  } });
  try {
    for (const [id, method] of [[40, 'thread/read'], [41, 'thread/resume'], [42, 'thread/fork']]) {
      if (method === 'thread/fork') f.control.overrides.set(method, { thread: { id: 'pinned-fork', sessionId: 'SYNTHETIC_UNVALIDATED_LINEAGE', forkedFromId: 'pinned' } });
      const reply = f.response(id);
      f.input.write(JSON.stringify({ id, method, params: { threadId: 'pinned' } }) + '\n');
      const result = (await reply).result;
      assert.equal(result.thread.id, method === 'thread/fork' ? 'pinned-fork' : 'pinned');
      assert.equal(Object.hasOwn(result.thread, 'sessionId'), false);
      assert.equal(Object.hasOwn(result.thread, 'forkedFromId'), false);
    }
    assert.equal(checked.at(-1).requestedThreadId, 'pinned');
    assert.equal(checked.at(-1).threadId, 'pinned-fork');
  } finally { f.input.end(); }
  assert.equal(await f.result, 0);
});

test('managed AppServer bounds native launch exceptions while legacy retains its exception', { timeout: 10000 }, async () => {
  const errors = [], streams = { stdin: (async function* () {})(), stdout: async () => {}, stderr: async bytes => errors.push(Buffer.from(bytes)) };
  const port = { async launch() { throw Error('SYNTHETIC_PRIVATE_LAUNCH_EXCEPTION'); } };
  const base = { argv: [], cwd: process.cwd(), environment: { PATH: '', CODEX_HOME: process.cwd() } };
  const session = { nativeExecutable: process.execPath, async validateResult() {}, async validateRequest() {}, async validateOutput() {} };
  assert.equal(await proxyAppServer({ ...base, accountSession: session }, streams, process.execPath, process.execPath, port), 1);
  assert.equal(Buffer.concat(errors).toString().includes('SYNTHETIC_'), false);
  await assert.rejects(proxyAppServer(base, streams, process.execPath, process.execPath, port), /SYNTHETIC_PRIVATE_LAUNCH_EXCEPTION/);
});

test('managed AppServer rejects delayed config-read authorization without forwarding or poisoning later reads', { timeout: 10000 }, async t => {
  let allow = false, checks = 0;
  const f = await run(t, 'account-notification', { async validateRequest(method) {
    if (method === 'config/read' && !allow && ++checks % 2 === 0) throw Error('SYNTHETIC_PRIVATE_READ_DENIAL');
  } });
  for (let id = 100; id < 140; id++) {
    const reply = f.response(id); f.input.write(JSON.stringify({ id, method: 'config/read', params: {} }) + '\n');
    assert.ok((await reply).error);
  }
  assert.equal(f.control.received.length, 0);
  allow = true;
  const reply = f.response(140); f.input.write('{"id":140,"method":"config/read","params":{}}\n');
  assert.equal((await reply).result.config.sandbox_mode, 'workspace-write');
  f.input.end(); assert.equal(await f.result, 0);
  assert.equal(Buffer.concat(f.errors).toString().includes('SYNTHETIC_'), false);
});

test('host AppServer proxy drains a large history response and exits when command ends with caller input held open', { timeout: 10000 }, async t => {
  const f = await run(t), reply = f.response('history');
  f.input.write(JSON.stringify({ id: 'history', method: 'thread/read', params: { threadId: 'native-ID' } }) + '\n');
  assert.equal((await reply).result.history.length, 2 * 1024 * 1024);
  f.input.write('{"method":"exit"}\n'); assert.equal(await f.result, 7); assert.ok(f.control.stopped.length);
});
test('host AppServer proxy returns policy error without forwarding a thread when baseline cannot be prepared', { timeout: 10000 }, async t => {
  const f = await run(t, 'baseline-error'), reply = f.response(2);
  f.input.write('{"id":2,"method":"thread/start","params":{}}\n');
  assert.equal((await reply).error.code, -32603);
  assert.ok(f.control.received.every(message => message.method !== 'thread/start'));
  f.input.end(); assert.equal(await f.result, 0);
});
test('host AppServer proxy preserves unknown lifetime separately from a nonzero command outcome', { timeout: 10000 }, async t => {
  const f = await run(t, 'unknown'); f.input.write('{"method":"exit"}\n');
  assert.equal(await f.result, 7); assert.match(Buffer.concat(f.errors).toString(), /unconfirmed.*protected/);
});
test('controlled AppServer interruption waits for owned settlement and preserves the interrupt result', { timeout: 10000 }, async t => {
  const f = await run(t, 'held-release'), reply = f.response(1);
  f.input.write('{"id":1,"method":"initialize","params":{}}\n'); await reply;
  let settled = false; void f.result.then(() => { settled = true; });
  try {
    process.emit('SIGTERM'); // Controlled listener injection, not an OS signal or active-model cancellation.
    await f.control.stopStarted.promise; await new Promise(resolve => setImmediate(resolve));
    assert.equal(settled, false, 'Proxy returned before its owned stop settled');
  } finally { f.control.release.resolve(); }
  assert.equal(await f.result, 143); assert.ok(f.control.stopped.length > 0); assert.equal(f.errors.length, 0);
});

test('standalone AppServer naturally exits after result7 with actual caller stdin held open', { timeout: 10000 }, async t => {
  const program = `import {PassThrough} from 'node:stream';import {createInterface} from 'node:readline';
import {proxyAppServer} from ${JSON.stringify(import.meta.resolve('../src/cli/runtime/app-server.ts'))};
${deferred.toString()}
${controlledPort.toString()}
const control=controlledPort();const write=(stream,bytes)=>new Promise((resolve,reject)=>stream.write(bytes,error=>error?reject(error):resolve()));
const status=await proxyAppServer({argv:['--stdio'],cwd:process.cwd(),environment:{PATH:'',CODEX_HOME:process.cwd()}},
{stdin:process.stdin,stdout:bytes=>write(process.stdout,bytes),stderr:bytes=>write(process.stderr,bytes)},process.execPath,process.execPath,control.port);
const observe=phase=>process.stdout.write(JSON.stringify({fixtureSettled:status,phase,
resources:process.getActiveResourcesInfo(),stdinDestroyed:process.stdin.destroyed,stdinPaused:process.stdin.isPaused(),stdinReadableFlowing:process.stdin.readableFlowing,
stdinListeners:Object.fromEntries(['readable','data','end','close','error','pause','resume'].map(event=>[event,process.stdin.listenerCount(event)])),
stdinInternalObservation:{handleHasRef:process.stdin._handle?.hasRef?.(),handleReading:process.stdin._handle?.reading,readableStateReading:process.stdin._readableState?.reading},
scope:'Passive local Node stdin/resource diagnosis; internal fields are version-specific observations, not a product API'})+'\\n');
observe('proxy-returned');setImmediate(()=>observe('next-event-loop-turn'));process.exitCode=status;`;
  const child = spawn(process.execPath, ['--input-type=module', '-e', program], { stdio: ['pipe', 'pipe', 'pipe'], shell: false });
  const errors = [], lines = createInterface({ input: child.stdout }), observed = [], waiters = new Map();
  child.stderr.on('data', bytes => errors.push(Buffer.from(bytes)));
  lines.on('line', line => { const value = JSON.parse(line); observed.push(value); waiters.get(value.id ?? 'settled')?.(value); });
  const closed = new Promise((resolve, reject) => { child.once('error', reject); child.once('close', (code, signal) => resolve({ code, signal })); });
  let deadline = false;
  const timer = setTimeout(() => { deadline = true; child.kill('SIGKILL'); }, 4000);
  t.after(async () => { clearTimeout(timer); if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL'); await closed; child.stdin.destroy(); lines.close(); });
  const history = new Promise(resolve => waiters.set('history', resolve));
  child.stdin.write('{"id":"history","method":"thread/read","params":{}}\n');
  assert.equal((await history).result.history.length, 2 * 1024 * 1024);
  child.stdin.write('{"method":"exit"}\n'); // Deliberately keep the caller's real pipe open.
  const result = await closed;
  assert.equal(deadline, false, JSON.stringify({ result, observed: observed.map(v => v.fixtureSettled !== undefined ? v : { id: v.id }), stderr: Buffer.concat(errors).toString(), callerStdinEnded: child.stdin.writableEnded }));
  assert.equal(child.stdin.writableEnded, false); assert.deepEqual(result, { code: 7, signal: null });
});

test('AppServer cancels a cooperative generic input iterator after owned result without waiting for caller EOF', { timeout: 10000 }, async () => {
  const control = controlledPort(), waiting = deferred(), history = deferred();
  let delivered = false, returned = 0, pending, cancelled = false;
  const iterator = {
    next() {
      if (!delivered) { delivered = true; return Promise.resolve({ done: false, value: Buffer.from('{"id":"history","method":"thread/read","params":{}}\n') }); }
      waiting.resolve(); return new Promise(resolve => { pending = resolve; });
    },
    return() { returned++; cancelled = true; pending?.({ done: true, value: undefined }); return Promise.resolve({ done: true, value: undefined }); },
  };
  const result = proxyAppServer({ argv: ['--stdio'], cwd: process.cwd(), environment: { PATH: '', CODEX_HOME: process.cwd() } }, {
    stdin: { [Symbol.asyncIterator]: () => iterator },
    stdout: async bytes => { const value = JSON.parse(Buffer.from(bytes)); if (value.id === 'history') history.resolve(value); },
    stderr: async bytes => { throw Error(Buffer.from(bytes).toString()); },
  }, process.execPath, process.execPath, control.port);
  assert.equal((await history.promise).result.history.length, 2 * 1024 * 1024);
  await waiting.promise; control.command.resolve({ kind: 'exit', code: 7 });
  assert.equal(await result, 7); assert.equal(returned, 1); assert.equal(cancelled, true);
  assert.ok(control.stopped.length > 0); assert.equal(control.received.filter(value => value.id === 'history').length, 1);
});
