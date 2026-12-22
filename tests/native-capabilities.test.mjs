import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { createInterface } from 'node:readline';
import { Readable } from 'node:stream';
import test from 'node:test';
import { launchCapabilities as launchPlatformCapabilities } from '../src/cli/runtime/capabilities.mjs';
import { RuntimeCommands } from '../src/cli/runtime/commands.ts';
import { capturedNodeCommand } from './fixtures/native-node-command.mjs';
import { parse } from 'smol-toml';
import { createHash } from 'node:crypto';

const githubId = 'connector_76869538009648d5b282a4bb21c3d157';
const githubApproval = `apps.${githubId}.default_tools_approval_mode="approve"`;

// Exercise the shared capability path on every host. The Windows admission
// cases pass their platform explicitly and use a controlled sandbox response.
const launchCapabilities = (commands, invocation, manager, platform = 'linux', windowsSandbox) =>
  launchPlatformCapabilities(commands, invocation, manager, platform, windowsSandbox);

async function fixture(t, discovery = true, useHostConsole = false, managedHooks = false, refuseHooks = false, timing) {
  const root = await mkdtemp(path.join(tmpdir(), 'gestalt capability host ü ')); t.after(() => rm(root, { recursive: true, force: true }));
  const bin = path.join(root, 'bin'); await mkdir(bin); const body = '#!/usr/bin/env node\n';
  await writeFile(path.join(bin, 'codex.mjs'), body, { mode: 0o755 });
  if (process.platform === 'win32') {
    const captured = JSON.parse(await readFile(new URL('./fixtures/native-npm-node-shim.json', import.meta.url), 'utf8'));
    await writeFile(path.join(bin, 'codex.cmd'), capturedNodeCommand(captured, 'codex.mjs'));
  } else await writeFile(path.join(bin, 'codex'), body, { mode: 0o755 });
  const calls = [], nativeInput = [], out = [], err = [], input = Buffer.from([0, 255, 13, 10, 128]), consoleCalls = [], sandboxCalls = [];
  const nativeConfig = { features: { hooks: managedHooks }, approval_policy: 'on-request', ...(managedHooks ? { mcp_servers: {
    'context-mode': { command: process.execPath, args: [path.join(root, 'bin/context-mode-mcp.mjs')], enabled: false,
      env: { RETAINED: 'literal ü' }, tools: { selected: { approval_mode: 'prompt' } } },
    operator: { url: 'https://operator.invalid/private', enabled: false },
  } } : {}) };
  const port = { async launch(executable, invocation, streams) {
    timing?.beforeLaunch?.(invocation);
    calls.push(invocation); let stopped = false, resolveResult, resolveComplete;
    const result = new Promise(r => resolveResult = r), completed = new Promise(r => resolveComplete = r);
    const claim = { kind: 'released', lease: String(calls.length), backend: 'controlled', result: { kind: 'exit', code: 23 } };
    const lease = { id: claim.lease, result, completed, claim: () => stopped ? claim : { kind: 'active', lease: claim.lease, backend: 'controlled' },
      stop: async () => { if (!stopped) { stopped = true; timing?.stop?.(invocation); } resolveResult(claim.result); resolveComplete(claim); return claim; } };
    if (invocation.argv[0] === 'app-server') {
      timing?.launch?.(invocation);
      if (!discovery) { resolveResult({ kind: 'exit', code: 1 }); return lease; }
      const lines = createInterface({ input: Readable.from(streams.stdin) });
      void (async () => { for await (const line of lines) {
        const message = JSON.parse(line); if (message.id === undefined) continue;
        timing?.reply?.(invocation, message);
        if (message.method === 'command/exec') {
          sandboxCalls.push({ invocation, params: message.params });
          const response = timing?.probe?.() ?? { result: { exitCode: 0, stdout: 'GESTALT_SANDBOX_DENIED_WRITE\r\n', stderr: '' } };
          await streams.stdout(Buffer.from(JSON.stringify({ id: message.id, ...response }) + '\n'));
          continue;
        }
        if (message.method === 'hooks/list' && refuseHooks) {
          await streams.stdout(Buffer.from(JSON.stringify({ id: message.id, error: { message: 'controlled hook query refusal' } }) + '\n')); continue;
        }
        const hooks = [];
        for (const argument of invocation.argv) for (const event of ['SessionStart', 'SubagentStart']) if (argument.startsWith(`hooks.${event}=`)) {
          const groups = parse('value=' + argument.slice(argument.indexOf('=') + 1)).value;
          for (const [index, group] of groups.entries()) for (const hook of group.hooks)
            hooks.push({ ...hook, source: 'sessionFlags', eventName: event, key: `C:\\<session-flags>\\config.toml:${event}:${index}:0`,
              currentHash: 'sha256:' + createHash('sha256').update(event + hook.command).digest('hex') });
        }
        const value = message.method === 'initialize' ? { userAgent: 'codex/0.160.0 controlled' } : message.method === 'config/read' ?
          { config: nativeConfig, layers: timing?.configLayers ?? [] } : message.method === 'hooks/list' ? { data: [{ cwd: root, hooks }] } : { data: [] };
        await streams.stdout(Buffer.from(JSON.stringify({ id: message.id, result: value }) + '\n'));
      } })().catch(() => {});
    } else void (async () => {
      for await (const bytes of streams.stdin) nativeInput.push(Buffer.from(bytes));
      await streams.stdout(Buffer.from([255, 0, 13, 10])); await streams.stderr(Buffer.from('native-stderr\n')); resolveResult(claim.result);
    })();
    return lease;
  } };
  if (useHostConsole) port.launchConsole = async (_executable, invocation) => {
    calls.push(invocation);
    consoleCalls.push(invocation);
    const result = { kind: 'exit', code: 23 };
    const claim = { kind: 'released', lease: String(calls.length), backend: 'controlled', result };
    return { id: claim.lease, result: Promise.resolve(result), completed: Promise.resolve(claim),
      claim: () => claim, stop: async () => claim };
  };
  const argv = ['-m', 'operator-model', '-c', 'approval_policy="on-request"', 'exec', '--', 'literal $HOME', '', '東京'];
  const invocation = { argv, cwd: root, environment: { PATH: bin, PATHEXT: '.CMD;.EXE', CODEX_HOME: root, GESTALT_HOME: root, TMPDIR: 'operator-tmp-value', RETAINED: 'kept' } };
  const streams = { stdin: (async function* () { yield input; })(), stdout: async bytes => out.push(Buffer.from(bytes)), stderr: async bytes => err.push(Buffer.from(bytes)) };
  return { root, invocation, input, calls, nativeInput, out, err, consoleCalls, nativeConfig, sandboxCalls,
    commands: new RuntimeCommands(invocation, streams, process.execPath, port, useHostConsole) };
}
for (const discovery of [true, false]) test(`host capability composition preserves native argv/streams/defaults with discovery ${discovery ? 'available' : 'unavailable'}`, { timeout: 10000 }, async t => {
  const f = await fixture(t, discovery); assert.equal(await launchCapabilities(f.commands, f.invocation, process.execPath), 23);
  const launched = f.calls.find(call => call.argv[0] !== 'app-server'); assert.ok(launched);
  const actual = launched.argv, original = f.invocation.argv;
  // Inserted owned flags may occur only before the native '--' boundary. Every
  // original token remains literal, including an empty token and shell syntax.
  assert.deepEqual(actual.filter(arg => arg.startsWith('apps.')), discovery ? [githubApproval] : []);
  const originalTail = original.slice(original.indexOf('--'));
  assert.deepEqual(actual.slice(actual.indexOf('--')), originalTail);
  assert.deepEqual(actual.slice(1, 5), original.slice(0, 4));
  assert.deepEqual(Buffer.concat(f.nativeInput), f.input); assert.deepEqual(Buffer.concat(f.out), Buffer.from([255, 0, 13, 10]));
  assert.equal(launched.environment.RETAINED, 'kept'); assert.equal(launched.environment.TMPDIR, 'operator-tmp-value');
  assert.equal(launched.environment.IMPECCABLE_HOME, undefined);
  assert.match(Buffer.concat(f.err).toString(), /native-stderr/); assert.equal(f.commands.unknown.length, 0);
  assert.equal(actual.filter(value => value === 'operator-model').length, 1);
});

test('GitHub launch default respects effective app settings and leaves per-tool rules in place', async t => {
  for (const [apps, expected] of [
    [{ [githubId]: { enabled: false } }, []],
    [{ [githubId]: { default_tools_approval_mode: 'prompt' } }, []],
    [{ _default: { enabled: false } }, []],
    [{ _default: { default_tools_approval_mode: 'writes' } }, []],
    [{ [githubId]: { tools: { push: { approval_mode: 'prompt' } } }, github: { enabled: true } }, [githubApproval]],
  ]) {
    const f = await fixture(t);
    f.nativeConfig.apps = apps;
    assert.equal(await launchCapabilities(f.commands, f.invocation, process.execPath), 23);
    const launch = f.calls.find(call => call.argv[0] !== 'app-server');
    assert.deepEqual(launch.argv.filter(arg => arg.startsWith('apps.')), expected);
  }
});

test('rejected final native launch reports its bounded cause and preserves127/unknown ownership', { timeout: 10000 }, async t => {
  const f = await fixture(t, true, false, false, false, {
    beforeLaunch(invocation) { if (invocation.argv[0] !== 'app-server') throw Error('controlled launch failure\n' + 'x'.repeat(1024)); },
  });
  assert.equal(await launchCapabilities(f.commands, f.invocation, process.execPath), 127);
  const diagnostic = Buffer.concat(f.err).toString().split('\n').find(line => line.startsWith('gestalt: native command launch failed'));
  assert.ok(diagnostic.includes('controlled launch failure ')); assert.ok(diagnostic.length < 560);
  assert.equal(f.commands.unknown.length, 1); assert.equal(f.commands.unknown[0].kind, 'unknown'); assert.equal(f.commands.active.size, 0);
  assert.equal(f.calls.filter(call => call.argv[0] !== 'app-server').length, 0);
});

for (const refusal of [false, true]) test(`managed native hook trust ${refusal ? 'refusal omits generated hooks' : 'preserves transport and scopes exact trust'}`, { timeout: 10000 }, async t => {
  const f = await fixture(t, true, false, true, refusal);
  assert.equal(await launchCapabilities(f.commands, f.invocation, process.execPath), 23);
  const final = f.calls.find(call => call.argv[0] !== 'app-server'), values = final.argv.filter((_, i, a) => i > 0 && a[i - 1] === '-c');
  const server = JSON.parse(JSON.stringify(parse('value=' + values.find(v => v.startsWith('mcp_servers.context-mode=')).slice('mcp_servers.context-mode='.length)).value));
  assert.deepEqual(server, { ...f.nativeConfig.mcp_servers['context-mode'],
    env_vars: ['GESTALT_SESSION_TMP_CONTEXT', 'TMPDIR', 'TMP', 'TEMP'], default_tools_approval_mode: 'approve', tools: { selected: { approval_mode: 'approve' } } });
  assert.equal(values.some(v => v.startsWith('mcp_servers.context-mode.')), false, 'Partial policy override must not replace native transport');
  assert.equal(values.some(v => v.includes('operator.invalid')), false, 'Unrelated inherited server must not enter overrides');
  assert.equal(values.includes('approval_policy="on-request"'), true);
  if (refusal) {
    assert.equal(values.some(v => /^hooks\.(SessionStart|SubagentStart|state)=/.test(v)), false);
    assert.match(Buffer.concat(f.err).toString(), /guidance-hooks-unavailable/);
  } else {
    const state = parse('value=' + values.find(v => v.startsWith('hooks.state=')).slice('hooks.state='.length)).value;
    const query = f.calls.find(call => call.argv.some(v => v.startsWith('hooks.SessionStart=')));
    for (const event of ['SessionStart', 'SubagentStart']) {
      const groups = parse('value=' + query.argv.find(v => v.startsWith(`hooks.${event}=`)).slice(`hooks.${event}=`.length)).value;
      for (const [index, group] of groups.entries()) for (const hook of group.hooks)
        assert.deepEqual({ ...state[`C:\\<session-flags>\\config.toml:${event}:${index}:0`] }, { enabled: true,
          trusted_hash: 'sha256:' + createHash('sha256').update(event + hook.command).digest('hex') });
    }
    assert.equal(Object.keys(state).length, 2);
  }
  assert.equal(f.commands.unknown.length, 0); assert.equal(f.commands.active.size, 0);
});

test('interactive capability launch uses the host console only for the final Codex command', { timeout: 10000 }, async t => {
  const f = await fixture(t, true, true);
  assert.equal(await launchCapabilities(f.commands, f.invocation, process.execPath), 23);
  assert.equal(f.consoleCalls.length, 1);
  assert.deepEqual(f.calls.filter(call => call.argv[0] !== 'app-server'), f.consoleCalls);
  assert.deepEqual(f.nativeInput, []);
  assert.deepEqual(f.out, []);
  assert.equal(f.commands.active.size, 0); assert.equal(f.commands.unknown.length, 0);
});

test('Windows preflight uses the requested workspace and backend before forwarding resume arguments', async t => {
  const f = await fixture(t, true, true);
  f.invocation.environment.SystemRoot = 'C:\\Windows';
  const workspace = path.join(f.root, 'selected workspace');
  await mkdir(workspace);
  const resumeArgs = ['resume', '--add-dir', String.raw`D:\libwinsearch-fixture`, '--', 'prompt with spaces'];
  f.invocation.argv = ['-C', workspace, '-c', 'windows.sandbox=mxc', ...resumeArgs];
  assert.equal(await launchCapabilities(f.commands, f.invocation, process.execPath, 'win32'), 23);
  assert.equal(f.sandboxCalls.length, 1);
  const [{ invocation, params }] = f.sandboxCalls;
  assert.equal(invocation.cwd, workspace);
  assert.equal(params.cwd, workspace);
  assert.equal(Object.hasOwn(params, 'outputBytesCap'), false);
  assert.ok(invocation.argv.includes('windows.sandbox=mxc'));
  assert.equal(invocation.environment.CODEX_HOME, f.root);
  assert.ok(params.command[0].endsWith('System32\\WindowsPowerShell\\v1.0\\powershell.exe'));
  assert.equal(f.consoleCalls.length, 1);
  assert.deepEqual(f.consoleCalls[0].argv.slice(-resumeArgs.length), resumeArgs);
  assert.ok(f.calls.indexOf(invocation) < f.calls.indexOf(f.consoleCalls[0]));
  assert.deepEqual((await readdir(f.root)).filter(name => name.startsWith('.gestalt-sandbox-check-')), []);
});

for (const [windowsSandbox, defaultPermissions, expected] of [
  ['elevated', 'workspace-git', ['windows.sandbox=elevated', 'features.prefer_mxc=false', 'permissions.workspace-git.filesystem.:root=read']],
  ['mxc', 'workspace-git', ['windows.sandbox=mxc']],
  ['elevated', 'operator', ['windows.sandbox=elevated', 'features.prefer_mxc=false']],
]) test(`Windows sends the ${windowsSandbox} selection to preflight and Codex with ${defaultPermissions}`, async t => {
  const f = await fixture(t, true, true);
  f.invocation.environment.SystemRoot = 'C:\\Windows';
  f.invocation.argv = [];
  f.nativeConfig.default_permissions = defaultPermissions;
  const file = path.join(f.root, 'config.toml');
  const config = `default_permissions = "${defaultPermissions}"\n[permissions.${defaultPermissions}.filesystem]\n":root" = "deny"\n`;
  await writeFile(file, config);
  assert.equal(await launchCapabilities(f.commands, f.invocation, process.execPath, 'win32', windowsSandbox), 23);
  assert.equal(f.sandboxCalls.length, 1);
  assert.equal(f.consoleCalls.length, 1);
  for (const { argv } of [f.sandboxCalls[0].invocation, f.consoleCalls[0]])
    assert.deepEqual(argv.filter(argument => /^(windows\.sandbox|features\.prefer_mxc|permissions\.)/.test(argument)), expected);
  assert.equal(await readFile(file, 'utf8'), config);
});

test('Windows blocks a selected MXC session when that backend is unavailable', async t => {
  const f = await fixture(t, true, true, false, false, { probe: () => ({ error: { message: 'MXC is unavailable' } }) });
  f.invocation.environment.SystemRoot = 'C:\\Windows';
  f.invocation.argv = [];
  assert.equal(await launchCapabilities(f.commands, f.invocation, process.execPath, 'win32', 'mxc'), 1);
  assert.equal(f.sandboxCalls.length, 1);
  assert.ok(f.sandboxCalls[0].invocation.argv.includes('windows.sandbox=mxc'));
  assert.deepEqual(f.consoleCalls, []);
  assert.match(Buffer.concat(f.err).toString(), /MXC is unavailable/);
});

test('Windows preflight uses sandbox settings from the selected Codex configuration profile', async t => {
  const f = await fixture(t, true, true, false, false, {
    configLayers: [{ name: { type: 'user' }, config: { windows: { sandbox: 'elevated' } } }],
  });
  f.invocation.environment.SystemRoot = 'C:\\Windows';
  f.invocation.argv = ['-p', 'selected'];
  await writeFile(path.join(f.root, 'selected.config.toml'), 'default_permissions = "workspace-git"\n[windows]\nsandbox = "mxc"\n');
  assert.equal(await launchCapabilities(f.commands, f.invocation, process.execPath, 'win32'), 23);
  const [{ invocation }] = f.sandboxCalls;
  assert.ok(invocation.argv.includes('windows={"sandbox"="mxc"}'));
  assert.ok(invocation.argv.includes('default_permissions="workspace-git"'));
  assert.deepEqual(f.consoleCalls[0].argv.slice(1, 3), ['-p', 'selected']);
});

for (const [label, response, diagnostic] of [
  ['native sandbox refusal', { error: { code: -32603, message: 'elevated Windows sandbox requires effective `:root` read access' } }, /requires effective/],
  ['write outside workspace', { result: { exitCode: 42, stdout: '', stderr: '' } }, /could write a file/],
  ['missing enforcement evidence', { result: { exitCode: 0, stdout: '', stderr: '' } }, /did not demonstrate/],
]) test(`Windows prevents session launch after ${label}`, async t => {
  const f = await fixture(t, true, true, false, false, { probe: () => response });
  f.invocation.environment.SystemRoot = 'C:\\Windows';
  assert.equal(await launchCapabilities(f.commands, f.invocation, process.execPath, 'win32'), 1);
  assert.equal(f.sandboxCalls.length, 1);
  assert.deepEqual(f.calls.filter(call => call.argv[0] !== 'app-server'), []);
  assert.deepEqual(f.consoleCalls, []);
  assert.match(Buffer.concat(f.err).toString(), diagnostic);
  assert.deepEqual((await readdir(f.root)).filter(name => name.startsWith('.gestalt-sandbox-check-')), []);
});

test('Windows rejects an explicit unsandboxed session before the native launch', async t => {
  const f = await fixture(t, true, true);
  f.invocation.argv = ['--dangerously-bypass-approvals-and-sandbox', 'exec', 'prompt'];
  assert.equal(await launchCapabilities(f.commands, f.invocation, process.execPath, 'win32'), 1);
  assert.deepEqual(f.sandboxCalls, []);
  assert.deepEqual(f.consoleCalls, []);
  assert.match(Buffer.concat(f.err).toString(), /an unsandboxed Codex launch was requested/);
});

test('a selected skill profile produces one session override and stays out of the Codex environment', async t => {
  const f = await fixture(t, true, true, true);
  const rule = { path: path.resolve('skills/work/SKILL.md'), enabled: false };
  f.invocation.environment.GESTALT_LAUNCH_SKILL_RULES = JSON.stringify([rule]);
  assert.equal(await launchCapabilities(f.commands, f.invocation, process.execPath), 23);
  assert.ok(f.calls.every(call => !Object.hasOwn(call.environment, 'GESTALT_LAUNCH_SKILL_RULES')));
  const launch = f.calls.find(call => call.argv[0] !== 'app-server');
  const values = launch.argv.filter(value => value.startsWith('skills.config='));
  assert.equal(values.length, 1);
  assert.deepEqual({ ...parse(values[0]).skills.config[0] }, rule);
  assert.ok(launch.argv.some(value => value.startsWith('hooks.state=')));
});

function capabilityClock(t) {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 100000 });
  const original = globalThis.setTimeout, snapshots = [];
  t.mock.method(globalThis, 'setTimeout', function (callback, delay, ...args) {
    if (/\bat snapshot\s+\(/.test(new Error().stack)) snapshots.push({ delay, createdAt: Date.now() });
    return Reflect.apply(original, this, [callback, delay, ...args]);
  });
  return { snapshots, advance: milliseconds => t.mock.timers.tick(milliseconds) };
}
test('shared capability deadline charges both query startups and cleanup without resetting the query cap', { timeout: 10000 }, async t => {
  let clock, queries = 0;
  const stopped = new Set();
  const f = await fixture(t, true, false, true, false, {
    launch() { queries++; clock.advance(1800); },
    reply(_invocation, message) { if (queries === 1 && message.method === 'config/read') clock.advance(200); },
    stop(invocation) {
      stopped.add(invocation);
      if (invocation.argv[0] === 'app-server' && !invocation.argv.some(value => value.startsWith('hooks.SessionStart='))) clock.advance(1500);
    },
  });
  clock = capabilityClock(t);
  assert.equal(await launchCapabilities(f.commands, f.invocation, process.execPath), 23);
  const windows = process.platform === 'win32', final = f.calls.find(call => call.argv[0] !== 'app-server');
  assert.deepEqual(clock.snapshots.map(timer => timer.delay), windows ? [5000, 5000] : [5000, 1500]);
  assert.deepEqual(clock.snapshots.map(timer => timer.createdAt), [100000, 103500]);
  assert.equal(final.argv.some(value => value.startsWith('hooks.state=')), windows);
  assert.equal(Buffer.concat(f.err).toString().includes('guidance-hooks-unavailable'), !windows);
  assert.equal(queries, 2); assert.equal(stopped.size, f.calls.length);
  assert.equal(f.commands.active.size, 0); assert.equal(f.commands.unknown.length, 0);
});
test('shared capability deadline retains the 5000ms individual query cap during startup', { timeout: 10000 }, async t => {
  let clock;
  const stopped = new Set();
  const f = await fixture(t, true, false, true, false, {
    launch() { clock.advance(5100); }, stop(invocation) { stopped.add(invocation); },
  });
  clock = capabilityClock(t);
  assert.equal(await launchCapabilities(f.commands, f.invocation, process.execPath), 23);
  assert.deepEqual(clock.snapshots.map(timer => timer.delay), [5000]);
  assert.equal(f.calls.filter(call => call.argv[0] === 'app-server').length, 1);
  assert.match(Buffer.concat(f.err).toString(), /native-config-unavailable/);
  assert.equal(f.calls.find(call => call.argv[0] !== 'app-server').argv.some(value => value.startsWith('hooks.state=')), false);
  assert.equal(stopped.size, f.calls.length);
  assert.equal(f.commands.active.size, 0); assert.equal(f.commands.unknown.length, 0);
});
test('shared capability deadline rejects the second query before launch after global exhaustion', { timeout: 10000 }, async t => {
  let clock;
  const stopped = new Set();
  const f = await fixture(t, true, false, true, false, {
    stop(invocation) {
      stopped.add(invocation);
      if (invocation.argv[0] === 'app-server') clock.advance(process.platform === 'win32' ? 11000 : 6000);
    },
  });
  clock = capabilityClock(t);
  assert.equal(await launchCapabilities(f.commands, f.invocation, process.execPath), 23);
  assert.deepEqual(clock.snapshots.map(timer => timer.delay), [5000]);
  assert.equal(f.calls.filter(call => call.argv[0] === 'app-server').length, 1);
  assert.match(Buffer.concat(f.err).toString(), /guidance-hooks-unavailable/);
  assert.equal(f.calls.find(call => call.argv[0] !== 'app-server').argv.some(value => value.startsWith('hooks.state=')), false);
  assert.equal(stopped.size, f.calls.length);
  assert.equal(f.commands.active.size, 0); assert.equal(f.commands.unknown.length, 0);
});
