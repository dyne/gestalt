import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, mkdir, readFile, writeFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { openPrivateAccountRegistry } from '../src/cli/accounts/registry.ts';
import { createAccountLifecycle } from '../src/cli/accounts/lifecycle.ts';
import { SyntheticLifecycleVault } from './fixtures/account-management/lifecycle-vault.mjs';

const nativeLinux = { skip: process.platform !== 'linux', timeout: 15000 };
const code = expected => error => error.code === expected && error.message === expected;
const input = { principalRef: 'principal-a', kind: 'codex', label: 'Synthetic account' };
async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'account-lifecycle-'));
  await mkdir(join(root, 'workspace'));
  const registry = await openPrivateAccountRegistry({ directory: join(root, 'registry'), workspaceRoots: [join(root, 'workspace')], sharedHomes: [] });
  const vault = await new SyntheticLifecycleVault(join(root, 'vault', 'state.json')).initialize((await registry.snapshot()).installationRef);
  let mirrorFailure = false, closeFailure = false;
  const events = [];
  const sessions = {
    invalidate(accountRef) { events.push(['invalidate', accountRef]); },
    async close(accountRef) { events.push(['close', accountRef]); if (closeFailure) throw Error('synthetic close failure'); },
  };
  const proxy = new Proxy(registry, { get(target, key) {
    if (key === 'mirrorLifecycle') return async value => {
      if (mirrorFailure === true) throw Error('synthetic metadata interruption');
      const result = await target.mirrorLifecycle(value);
      if (mirrorFailure === 'after') throw Error('synthetic metadata acknowledgement loss');
      return result;
    };
    const value = Reflect.get(target, key); return typeof value === 'function' ? value.bind(target) : value;
  } });
  const lifecycle = createAccountLifecycle(proxy, vault, 'broker-test', sessions);
  t.after(async () => { await registry.close(); await rm(root, { recursive: true, force: true }); });
  return { root, registry, vault, lifecycle, events, sessions,
    setMirrorFailure(value) { mirrorFailure = value; }, setCloseFailure(value) { closeFailure = value; },
    async restart() {
      const next = await new SyntheticLifecycleVault(vault.file).initialize();
      return { vault: next, lifecycle: createAccountLifecycle(proxy, next, 'broker-test', sessions) };
    },
    async account(accountRef) { return (await registry.snapshot()).accounts.find(row => row.accountRef === accountRef); },
  };
}

test('host releases an ephemeral lease on success or error without affecting another lease', nativeLinux, async t => {
  const f = await fixture(t), enrolled = await f.lifecycle.enroll(input);
  const retained = await f.lifecycle.lease(enrolled.accountRef);
  for (const throws of [false, true]) {
    const lease = await f.lifecycle.lease(enrolled.accountRef);
    try {
      if (throws) await assert.rejects(f.lifecycle.withLease(lease, async () => { throw Error('expected'); }), /expected/);
      else assert.equal(await f.lifecycle.withLease(lease, async () => 'ok'), 'ok');
    } finally { f.lifecycle.releaseLease(lease); }
    f.lifecycle.releaseLease(lease);
    await assert.rejects(f.lifecycle.withLease(lease, async () => 'forbidden'), code('BINDING_INVALID'));
  }
  f.lifecycle.releaseLease({ ...retained });
  assert.equal(await f.lifecycle.withLease(retained, async () => 'retained'), 'retained');
  f.lifecycle.releaseLease(retained);
});

test('releasing a lease aborts its in-flight scope and rejects the late result', nativeLinux, async t => {
  const f = await fixture(t), enrolled = await f.lifecycle.enroll(input), lease = await f.lifecycle.lease(enrolled.accountRef);
  let release, entered, signal;
  const held = new Promise(resolve => { release = resolve; }), ready = new Promise(resolve => { entered = resolve; });
  const operation = f.lifecycle.withLease(lease, async current => { signal = current; entered(); await held; return 'late'; });
  const rejected = assert.rejects(operation, code('REVOKED'));
  try { await ready; f.lifecycle.releaseLease(lease); assert.equal(signal.aborted, true); }
  finally { release(); }
  await rejected;
});

test('host lifecycle activates verified staging and atomically replaces without copying credentials to metadata', nativeLinux, async t => {
  const f = await fixture(t);
  const first = await f.lifecycle.enroll(input);
  assert.equal(first.reconciliation, 'complete');
  const lease = await f.lifecycle.lease(first.accountRef);
  const old = (await f.vault.read()).controls[first.accountRef];
  const result = await f.lifecycle.replace(first.accountRef);
  assert.equal(result.local, 'active'); assert.equal(result.reconciliation, 'complete');
  const current = (await f.vault.read()).controls[first.accountRef];
  assert.notEqual(current.slotRef, old.slotRef);
  assert.equal(current.credentialGeneration, old.credentialGeneration + 1);
  assert.equal(current.sessionEpoch, old.sessionEpoch + 1);
  assert.equal((await f.vault.read()).slots[old.slotRef], undefined);
  await assert.rejects(f.lifecycle.withLease(lease, async () => 'late'), code('BINDING_INVALID'));
  assert.equal(await f.lifecycle.withLease(await f.lifecycle.lease(first.accountRef), async () => 'ok'), 'ok');
  for (const name of ['configured', 'registry.json'])
    assert.equal((await readFile(join(f.root, 'registry', name), 'utf8')).includes('SYNTHETIC_SECRET_MARKER'), false);
});

for (const point of ['stage-before', 'stage-after', 'verify', 'commit-before']) {
  test(`replacement interruption at ${point} preserves the previous valid protected binding`, nativeLinux, async t => {
    const f = await fixture(t), enrolled = await f.lifecycle.enroll(input);
    const old = (await f.vault.read()).controls[enrolled.accountRef];
    const lease = await f.lifecycle.lease(enrolled.accountRef);
    f.vault.fault = point;
    await assert.rejects(f.lifecycle.replace(enrolled.accountRef), error => ['VAULT_UNAVAILABLE', 'OUTCOME_UNKNOWN'].includes(error.code));
    f.vault.fault = null;
    assert.deepEqual((await f.vault.read()).controls[enrolled.accountRef], old);
    assert.equal(await f.lifecycle.withLease(lease, async () => 'old-valid'), 'old-valid');
    const restarted = await f.restart();
    assert.deepEqual((await restarted.lifecycle.recover()).pending, []);
    assert.equal(Object.keys((await restarted.vault.read()).slots).length, 1);
  });
}

test('wrong verified principal rejects replacement and retains the old credential', nativeLinux, async t => {
  const f = await fixture(t), enrolled = await f.lifecycle.enroll(input);
  const before = (await f.vault.read()).controls[enrolled.accountRef];
  f.vault.principalMismatch = true;
  await assert.rejects(f.lifecycle.replace(enrolled.accountRef), code('PRINCIPAL_MISMATCH'));
  assert.deepEqual((await f.vault.read()).controls[enrolled.accountRef], before);
});

test('lost protected commit acknowledgement reconciles the operation identity without replay', nativeLinux, async t => {
  const f = await fixture(t), enrolled = await f.lifecycle.enroll(input);
  f.vault.fault = 'commit-after';
  const result = await f.lifecycle.replace(enrolled.accountRef);
  assert.equal(result.local, 'active'); assert.equal(result.reconciliation, 'complete');
  assert.equal(f.vault.calls.filter(call => call === 'stage').length, 2);
});

test('unknown commit outcome denies old leases and restart reconciles instead of repeating replacement', nativeLinux, async t => {
  const f = await fixture(t), enrolled = await f.lifecycle.enroll(input);
  const lease = await f.lifecycle.lease(enrolled.accountRef);
  f.vault.fault = 'commit-uncertain';
  await assert.rejects(f.lifecycle.replace(enrolled.accountRef), code('OUTCOME_UNKNOWN'));
  f.vault.fault = null;
  await assert.rejects(f.lifecycle.withLease(lease, async () => 'old'), code('BINDING_INVALID'));
  const stages = f.vault.calls.filter(item => item === 'stage').length;
  await assert.rejects(f.lifecycle.replace(enrolled.accountRef), code('CREDENTIAL_STALE'));
  assert.equal(f.vault.calls.filter(item => item === 'stage').length, stages);
  const restart = await f.restart();
  assert.deepEqual((await restart.lifecycle.recover()).pending, []);
  assert.equal(await restart.lifecycle.withLease(await restart.lifecycle.lease(enrolled.accountRef), async () => 'new'), 'new');
  assert.equal(Object.keys((await restart.vault.read()).slots).length, 1);
});

test('protected commit survives failed registry mirror and restart completes the interrupted transaction', nativeLinux, async t => {
  const f = await fixture(t), enrolled = await f.lifecycle.enroll(input);
  const previous = await f.account(enrolled.accountRef);
  f.setMirrorFailure(true);
  const result = await f.lifecycle.replace(enrolled.accountRef);
  assert.equal(result.reconciliation, 'pending');
  assert.deepEqual(await f.account(enrolled.accountRef), previous);
  await assert.rejects(f.lifecycle.lease(enrolled.accountRef), code('CREDENTIAL_STALE'));
  f.setMirrorFailure(false);
  const restart = await f.restart();
  assert.deepEqual((await restart.lifecycle.recover()).pending, []);
  assert.equal((await f.account(enrolled.accountRef)).credentialGeneration, previous.credentialGeneration + 1);
});

test('session close and orphan cleanup failures remain durable and are retried after restart', nativeLinux, async t => {
  const f = await fixture(t), enrolled = await f.lifecycle.enroll(input);
  f.setCloseFailure(true); f.vault.fault = 'delete';
  const result = await f.lifecycle.replace(enrolled.accountRef);
  assert.equal(result.reconciliation, 'pending');
  const pending = (await f.vault.read()).controls[enrolled.accountRef];
  assert.equal(pending.closePending, true); assert.equal(pending.cleanup.length, 1);
  await assert.rejects(f.lifecycle.lease(enrolled.accountRef), code('REVOKED'));
  f.setCloseFailure(false);
  const restart = await f.restart();
  assert.deepEqual((await restart.lifecycle.recover()).pending, []);
  const final = (await restart.vault.read()).controls[enrolled.accountRef];
  assert.equal(final.closePending, false); assert.deepEqual(final.cleanup, []);
  assert.equal(Object.keys((await restart.vault.read()).slots).length, 1);
});

test('forget invalidates queued and in-flight work, closes sessions and permanently tombstones the reference', nativeLinux, async t => {
  const f = await fixture(t), enrolled = await f.lifecycle.enroll(input);
  await f.registry.setDefault('codex', enrolled.accountRef);
  const lease = await f.lifecycle.lease(enrolled.accountRef);
  let entered, release, signal;
  const started = new Promise(resolve => { entered = resolve; });
  const gate = new Promise(resolve => { release = resolve; });
  const operation = f.lifecycle.withLease(lease, async currentSignal => { signal = currentSignal; entered(); await gate; return 'discard-late'; });
  const observed = operation.then(() => 'unexpected-result', error => error.code);
  try {
    await started;
    const result = await f.lifecycle.invalidateAccount(enrolled.accountRef, 'forget');
    assert.equal(result.local, 'forgotten'); assert.equal(result.provider, 'not-requested');
    assert.equal(signal.aborted, true);
    assert.equal((await f.registry.snapshot()).defaults.codex, null);
    assert.ok(f.events.some(([event, account]) => event === 'close' && account === enrolled.accountRef));
  } finally { release(); assert.equal(await observed, 'REVOKED'); }
  await assert.rejects(f.lifecycle.withLease(lease, async () => 'queued'), code('BINDING_INVALID'));
  await assert.rejects(f.lifecycle.replace(enrolled.accountRef), code('REVOKED'));
  const independent = await f.lifecycle.enroll({ ...input, label: 'Independent' });
  assert.notEqual(independent.accountRef, enrolled.accountRef);
});

test('local logout and provider revocation have distinct honest outcomes and no blind revocation replay', nativeLinux, async t => {
  const f = await fixture(t), enrolled = await f.lifecycle.enroll(input);
  const logout = await f.lifecycle.invalidateAccount(enrolled.accountRef, 'logout');
  assert.equal(logout.local, 'signed-out'); assert.equal(logout.provider, 'not-requested');
  assert.equal(f.vault.calls.includes('provider-revoke'), false);
  await f.lifecycle.replace(enrolled.accountRef);
  f.vault.providerState = 'pending';
  const revoked = await f.lifecycle.invalidateAccount(enrolled.accountRef, 'revoke');
  assert.equal(revoked.provider, 'pending'); assert.equal(revoked.reconciliation, 'pending');
  assert.equal(f.vault.calls.filter(item => item === 'provider-revoke').length, 1);
  const restart = await f.restart();
  assert.deepEqual((await restart.lifecycle.recover()).pending, [enrolled.accountRef]);
  assert.equal(restart.vault.calls.includes('provider-revoke'), false);
});

test('stale registry restore cannot lower protected counters or resurrect forgotten handles', nativeLinux, async t => {
  const f = await fixture(t), enrolled = await f.lifecycle.enroll(input);
  await f.registry.setDefault('codex', enrolled.accountRef);
  const path = join(f.root, 'registry', 'registry.json'), stale = await readFile(path, 'utf8');
  const lease = await f.lifecycle.lease(enrolled.accountRef);
  await f.lifecycle.invalidateAccount(enrolled.accountRef, 'forget');
  await writeFile(path, stale);
  await assert.rejects(f.lifecycle.lease(enrolled.accountRef), code('REVOKED'));
  const restart = await f.restart();
  assert.deepEqual((await restart.lifecycle.recover()).pending, []);
  assert.equal((await f.account(enrolled.accountRef)).status, 'forgotten');
  assert.equal((await f.registry.snapshot()).defaults.codex, null);
  await assert.rejects(f.lifecycle.withLease(lease, async () => 'restored'), code('BINDING_INVALID'));
});

test('protected tombstones absent from stale metadata are reconstructed without reenabling access', nativeLinux, async t => {
  const f = await fixture(t), before = await readFile(join(f.root, 'registry', 'registry.json'), 'utf8');
  const enrolled = await f.lifecycle.enroll(input);
  await f.lifecycle.invalidateAccount(enrolled.accountRef, 'forget');
  await writeFile(join(f.root, 'registry', 'registry.json'), before);
  const restart = await f.restart();
  assert.deepEqual((await restart.lifecycle.recover()).pending, []);
  assert.equal((await f.account(enrolled.accountRef)).status, 'forgotten');
});

test('vault loss requires reauthentication and cannot recover from cached credentials or reuse an old reference', nativeLinux, async t => {
  const f = await fixture(t), enrolled = await f.lifecycle.enroll(input);
  const lease = await f.lifecycle.lease(enrolled.accountRef);
  const missing = await f.vault.read(); missing.controls = {}; missing.floors = {}; missing.slots = {};
  await f.vault.write(missing);
  const restart = await f.restart();
  assert.deepEqual((await restart.lifecycle.recover()).pending, [enrolled.accountRef]);
  assert.equal((await f.account(enrolled.accountRef)).status, 'forgotten');
  await assert.rejects(restart.lifecycle.replace(enrolled.accountRef), code('REVOKED'));
  await assert.rejects(f.lifecycle.withLease(lease, async () => 'cached'), code('REVOKED'));
  const fresh = await restart.lifecycle.enroll(input);
  assert.notEqual(fresh.accountRef, enrolled.accountRef);
  assert.equal((await restart.vault.read()).floors[enrolled.accountRef], undefined);
  await assert.rejects(f.lifecycle.withLease(lease, async () => 'retired old reference'), code('BINDING_INVALID'));
});

test('rollback of protected control under its retained floor denies use and revocation advances both floors', nativeLinux, async t => {
  const f = await fixture(t), enrolled = await f.lifecycle.enroll(input);
  const old = structuredClone((await f.vault.read()).controls[enrolled.accountRef]);
  await f.lifecycle.replace(enrolled.accountRef);
  const state = await f.vault.read(), minimum = structuredClone(state.floors[enrolled.accountRef]);
  state.controls[enrolled.accountRef] = old; await f.vault.write(state);
  await assert.rejects(f.lifecycle.lease(enrolled.accountRef), code('CREDENTIAL_STALE'));
  await f.lifecycle.invalidateAccount(enrolled.accountRef, 'forget');
  const current = (await f.vault.read()).floors[enrolled.accountRef];
  assert.ok(current.credentialGeneration > minimum.credentialGeneration);
  assert.ok(current.sessionEpoch > minimum.sessionEpoch);
  assert.equal(current.tombstoned, true);
});

test('invalid, missing and exhausted floors fail closed before staging or a counter reset', nativeLinux, async t => {
  const f = await fixture(t), enrolled = await f.lifecycle.enroll(input);
  const original = await f.vault.read();
  for (const value of [{ ...original.floors[enrolled.accountRef], sessionEpoch: 0 }]) {
    const state = structuredClone(original); state.floors[enrolled.accountRef] = value; await f.vault.write(state);
    await assert.rejects(f.lifecycle.invalidateAccount(enrolled.accountRef, 'forget'), code('VAULT_UNAVAILABLE'));
  }
  for (const counter of ['credentialGeneration', 'sessionEpoch', 'revision']) {
    const state = structuredClone(original);
    state.floors[enrolled.accountRef][counter] = Number.MAX_SAFE_INTEGER;
    await f.vault.write(state);
    await assert.rejects(f.lifecycle.invalidateAccount(enrolled.accountRef, 'forget'), code('STATE_EXHAUSTED'));
    assert.deepEqual(await f.vault.read(), state);
  }
  const missing = structuredClone(original); missing.floors[enrolled.accountRef] = null; await f.vault.write(missing);
  await assert.rejects(f.lifecycle.invalidateAccount(enrolled.accountRef, 'forget'), code('REVOKED'));
  assert.equal((await f.vault.read()).retired[enrolled.accountRef], true);
  assert.equal((await f.vault.read()).floors[enrolled.accountRef], null);
  const restart = await f.restart();
  assert.deepEqual((await restart.lifecycle.recover()).pending, [enrolled.accountRef]);
  const restored = await f.vault.read(); restored.floors = original.floors; await f.vault.write(restored);
  await assert.rejects(restart.lifecycle.lease(enrolled.accountRef), code('REVOKED'));
});

test('competing replacement and revocation use protected CAS and cannot reactivate a forgotten account', nativeLinux, async t => {
  const f = await fixture(t), enrolled = await f.lifecycle.enroll(input);
  let enter, release;
  const started = new Promise(resolve => { enter = resolve; });
  const gate = new Promise(resolve => { release = resolve; });
  f.vault.stageGate = async () => { enter(); await gate; };
  const replacing = f.lifecycle.replace(enrolled.accountRef);
  const observed = replacing.then(() => 'unexpected-success', error => error.code);
  try {
    await started;
    const restart = await f.restart();
    await restart.lifecycle.invalidateAccount(enrolled.accountRef, 'forget');
  } finally { release(); }
  assert.equal(await observed, 'REQUEST_CONFLICT');
  assert.equal((await f.vault.read()).controls[enrolled.accountRef].status, 'forgotten');
});

test('locked backend denies lifecycle access before any credential staging', nativeLinux, async t => {
  const f = await fixture(t); f.vault.state = 'locked';
  await assert.rejects(f.lifecycle.enroll(input), code('VAULT_UNAVAILABLE'));
  assert.equal(f.vault.calls.includes('stage'), false);
  assert.equal((await f.registry.snapshot()).accounts.length, 0);
});

test('credential slot loss pauses access and only freshly verified reauthentication restores the principal', nativeLinux, async t => {
  const f = await fixture(t), enrolled = await f.lifecycle.enroll(input);
  const previous = await f.account(enrolled.accountRef);
  const state = await f.vault.read(); state.slots = {}; await f.vault.write(state);
  const restart = await f.restart();
  assert.deepEqual((await restart.lifecycle.recover()).pending, [enrolled.accountRef]);
  assert.equal((await f.account(enrolled.accountRef)).status, 'reauthentication-required');
  await assert.rejects(restart.lifecycle.lease(enrolled.accountRef), code('REVOKED'));
  assert.equal((await restart.lifecycle.replace(enrolled.accountRef)).local, 'active');
  const current = await f.account(enrolled.accountRef);
  assert.equal(current.principalRef, previous.principalRef);
  assert.equal(current.credentialGeneration, previous.credentialGeneration + 2);
  assert.equal(current.sessionEpoch, previous.sessionEpoch + 2);
});

test('failed initial authentication leaves a protected reservation that can retry without resetting floors', nativeLinux, async t => {
  const f = await fixture(t); f.vault.fault = 'verify';
  await assert.rejects(f.lifecycle.enroll(input), code('VAULT_UNAVAILABLE'));
  const row = (await f.registry.snapshot()).accounts[0];
  assert.equal((await f.vault.read()).controls[row.accountRef].status, 'signed-out');
  f.vault.fault = null;
  const result = await f.lifecycle.replace(row.accountRef);
  assert.equal(result.local, 'active');
  assert.equal((await f.account(row.accountRef)).credentialGeneration, 2);
});

test('failed staged cleanup is abandoned and retried without requiring process restart', nativeLinux, async t => {
  const f = await fixture(t), enrolled = await f.lifecycle.enroll(input);
  f.vault.principalMismatch = true; f.vault.fault = 'delete';
  await assert.rejects(f.lifecycle.replace(enrolled.accountRef), code('PRINCIPAL_MISMATCH'));
  assert.equal(Object.keys((await f.vault.read()).slots).length, 2);
  f.vault.principalMismatch = false; f.vault.fault = null;
  assert.equal((await f.lifecycle.recover()).orphanFailures, 0);
  assert.equal(Object.keys((await f.vault.read()).slots).length, 1);
});

test('native killed coordinator restarts from protected commit without replaying authentication', nativeLinux, async t => {
  const f = await fixture(t), enrolled = await f.lifecycle.enroll(input);
  const previous = await f.account(enrolled.accountRef);
  const child = fork(fileURLToPath(new URL('./fixtures/account-management/lifecycle-worker.mjs', import.meta.url)), [], {
    env: { PATH: process.env.PATH, REGISTRY_TEST_ROOT: f.root, REGISTRY_TEST_ACCOUNT: enrolled.accountRef },
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
  });
  const deadline = setTimeout(() => child.kill('SIGKILL'), 8000);
  const exit = once(child, 'exit').then(([code, signal]) => ({ code, signal }));
  try {
    const [message] = await Promise.race([once(child, 'message'), exit.then(() => { throw Error('worker exited before gate'); })]);
    assert.equal(message.event, 'protected-committed');
    assert.equal((await f.account(enrolled.accountRef)).credentialGeneration, previous.credentialGeneration);
    child.kill('SIGKILL');
    assert.equal((await exit).signal, 'SIGKILL');
    const restart = await f.restart();
    assert.deepEqual((await restart.lifecycle.recover()).pending, []);
    assert.equal((await f.account(enrolled.accountRef)).credentialGeneration, previous.credentialGeneration + 1);
    assert.equal(restart.vault.calls.includes('stage'), false);
    assert.equal(Object.keys((await restart.vault.read()).slots).length, 1);
  } finally {
    clearTimeout(deadline);
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    await exit;
  }
});

test('revocation while a queued readiness probe is held denies dispatch before credential verification', nativeLinux, async t => {
  const f = await fixture(t), enrolled = await f.lifecycle.enroll(input);
  const lease = await f.lifecycle.lease(enrolled.accountRef);
  let entered, release;
  const started = new Promise(resolve => { entered = resolve; });
  const gate = new Promise(resolve => { release = resolve; });
  f.vault.inspectGate = async () => { entered(); await gate; };
  const before = f.vault.calls.filter(item => item === 'verify').length;
  let dispatched = false;
  const work = f.lifecycle.withLease(lease, async () => { dispatched = true; return 'forbidden'; });
  const result = work.then(() => 'unexpected-success', error => error.code);
  try { await started; await f.lifecycle.invalidateAccount(enrolled.accountRef, 'forget'); }
  finally { release(); }
  assert.equal(await result, 'REVOKED');
  assert.equal(dispatched, false);
  assert.equal(f.vault.calls.filter(item => item === 'verify').length, before);
});

test('provider failures and unknown replies remain bounded and recovery never retries the mutation', nativeLinux, async t => {
  const f = await fixture(t), enrolled = await f.lifecycle.enroll(input);
  f.vault.providerState = 'unknown'; f.vault.fault = 'provider-revoke';
  const result = await f.lifecycle.invalidateAccount(enrolled.accountRef, 'revoke');
  assert.equal(result.local, 'signed-out'); assert.equal(result.provider, 'unknown');
  assert.equal(result.reconciliation, 'pending');
  assert.equal(JSON.stringify(result).includes('SYNTHETIC_SECRET_MARKER'), false);
  const restart = await f.restart();
  assert.deepEqual((await restart.lifecycle.recover()).pending, [enrolled.accountRef]);
  assert.equal(restart.vault.calls.includes('provider-revoke'), false);
});

test('a stale protected record can revoke local authority but cannot claim provider revocation of an unknown token', nativeLinux, async t => {
  const f = await fixture(t), enrolled = await f.lifecycle.enroll(input);
  const old = structuredClone((await f.vault.read()).controls[enrolled.accountRef]);
  await f.lifecycle.replace(enrolled.accountRef);
  const state = await f.vault.read(); state.controls[enrolled.accountRef] = old; await f.vault.write(state);
  const result = await f.lifecycle.invalidateAccount(enrolled.accountRef, 'revoke');
  assert.equal(result.local, 'signed-out'); assert.equal(result.provider, 'not-dispatched');
  assert.equal(f.vault.calls.includes('provider-revoke'), false);
  await assert.rejects(f.lifecycle.lease(enrolled.accountRef), code('REVOKED'));
  assert.equal((await f.lifecycle.replace(enrolled.accountRef)).local, 'active');
  assert.equal((await f.lifecycle.invalidateAccount(enrolled.accountRef, 'forget')).local, 'forgotten');
});

test('lost registry acknowledgement reports committed reconciliation rather than reverting or restaging', nativeLinux, async t => {
  const f = await fixture(t), enrolled = await f.lifecycle.enroll(input);
  const before = await f.account(enrolled.accountRef);
  f.setMirrorFailure('after');
  const result = await f.lifecycle.replace(enrolled.accountRef);
  assert.equal(result.local, 'active'); assert.equal(result.reconciliation, 'pending');
  assert.equal((await f.account(enrolled.accountRef)).credentialGeneration, before.credentialGeneration + 1);
  f.setMirrorFailure(false);
  const restart = await f.restart();
  assert.deepEqual((await restart.lifecycle.recover()).pending, []);
  assert.equal(restart.vault.calls.includes('stage'), false);
});

test('correction: restored credential bytes cannot revive a lease across coordinators after verified slot loss', nativeLinux, async t => {
  const f = await fixture(t), enrolled = await f.lifecycle.enroll(input);
  const lease = await f.lifecycle.lease(enrolled.accountRef), original = await f.vault.read();
  const lost = structuredClone(original); lost.slots = {}; await f.vault.write(lost);
  const other = await f.restart();
  assert.deepEqual((await other.lifecycle.recover()).pending, [enrolled.accountRef]);
  const current = await other.vault.read(); current.slots = original.slots; await other.vault.write(current);
  assert.deepEqual((await other.lifecycle.recover()).pending, [enrolled.accountRef]);
  await assert.rejects(f.lifecycle.withLease(lease, async () => 'old lease must not return'));
  const restarted = await f.restart();
  assert.deepEqual((await restarted.lifecycle.recover()).pending, [enrolled.accountRef]);
  await assert.rejects(restarted.lifecycle.lease(enrolled.accountRef));
  await restarted.lifecycle.replace(enrolled.accountRef);
  assert.equal((await f.account(enrolled.accountRef)).credentialGeneration, lease.credentialGeneration + 2);
});

test('correction: failure before the first protected reservation does not strand principal uniqueness', nativeLinux, async t => {
  const f = await fixture(t); f.vault.fault = 'commit-before';
  await assert.rejects(f.lifecycle.enroll(input));
  f.vault.fault = null;
  const result = await f.lifecycle.enroll(input);
  assert.equal(result.local, 'active');
  assert.equal(await f.lifecycle.withLease(await f.lifecycle.lease(result.accountRef), async () => 'usable'), 'usable');
});

test('correction: local sessions close before a held provider revocation can finish', nativeLinux, async t => {
  const f = await fixture(t), enrolled = await f.lifecycle.enroll(input);
  const before = f.events.length;
  let entered, release;
  const started = new Promise(resolve => { entered = resolve; });
  const gate = new Promise(resolve => { release = resolve; });
  f.vault.revokeGate = async () => { entered(); await gate; };
  const revoking = f.lifecycle.invalidateAccount(enrolled.accountRef, 'revoke');
  const settled = revoking.then(value => value, error => { throw error; });
  try {
    await started;
    assert.ok(f.events.slice(before).some(([event]) => event === 'close'));
    assert.equal((await f.vault.read()).controls[enrolled.accountRef].closePending, false);
  } finally { release(); await settled; }
});

test('correction: uncertain revocation commit aborts local in-flight lease signals promptly', nativeLinux, async t => {
  const f = await fixture(t), enrolled = await f.lifecycle.enroll(input);
  const lease = await f.lifecycle.lease(enrolled.accountRef);
  let entered, release, signal;
  const started = new Promise(resolve => { entered = resolve; });
  const gate = new Promise(resolve => { release = resolve; });
  const running = f.lifecycle.withLease(lease, async value => { signal = value; entered(); await gate; return 'discard'; });
  const observed = running.then(() => 'unexpected success', error => error.code);
  try {
    await started;
    f.vault.fault = 'commit-uncertain';
    await assert.rejects(f.lifecycle.invalidateAccount(enrolled.accountRef, 'forget'), code('OUTCOME_UNKNOWN'));
    assert.equal(signal.aborted, true);
  } finally { f.vault.fault = null; release(); await observed; }
});

test('lease-use slot loss advances protected floors before stale registry/control restoration can occur', nativeLinux, async t => {
  const f = await fixture(t), enrolled = await f.lifecycle.enroll(input);
  const lease = await f.lifecycle.lease(enrolled.accountRef), original = await f.vault.read();
  const registryPath = join(f.root, 'registry', 'registry.json'), staleMetadata = await readFile(registryPath, 'utf8');
  const lost = structuredClone(original); lost.slots = {}; await f.vault.write(lost);
  let called = false;
  await assert.rejects(f.lifecycle.withLease(lease, async () => { called = true; }), code('CREDENTIAL_STALE'));
  assert.equal(called, false);
  const fenced = await f.vault.read();
  assert.ok(fenced.floors[enrolled.accountRef].credentialGeneration > lease.credentialGeneration);
  assert.equal(fenced.controls[enrolled.accountRef].status, 'reauthentication-required');
  fenced.slots = original.slots; fenced.controls = original.controls; await f.vault.write(fenced);
  await writeFile(registryPath, staleMetadata);
  const restart = await f.restart();
  await assert.rejects(restart.lifecycle.lease(enrolled.accountRef), code('CREDENTIAL_STALE'));
  await restart.lifecycle.replace(enrolled.accountRef);
  await assert.rejects(f.lifecycle.withLease(lease, async () => 'restored old generation'), code('BINDING_INVALID'));
  assert.equal(await restart.lifecycle.withLease(await restart.lifecycle.lease(enrolled.accountRef), async () => 'fresh auth'), 'fresh auth');
});

test('a verified missing-slot fence survives failed account CAS and restored credential bytes', nativeLinux, async t => {
  const f = await fixture(t), enrolled = await f.lifecycle.enroll(input);
  const lease = await f.lifecycle.lease(enrolled.accountRef), original = await f.vault.read();
  const lost = structuredClone(original); lost.slots = {}; await f.vault.write(lost);
  f.vault.fault = 'commit-before';
  await assert.rejects(f.lifecycle.withLease(lease, async () => 'never'), code('VAULT_UNAVAILABLE'));
  const current = await f.vault.read(), slot = original.controls[enrolled.accountRef].slotRef;
  assert.equal(current.lostSlots[slot], true);
  current.slots = original.slots; await f.vault.write(current);
  const restart = await f.restart();
  assert.deepEqual((await restart.lifecycle.recover()).pending, [enrolled.accountRef]);
  assert.equal((await f.account(enrolled.accountRef)).status, 'reauthentication-required');
  await assert.rejects(restart.lifecycle.lease(enrolled.accountRef), code('REVOKED'));
});

test('temporary lock and verification errors do not permanently invalidate a valid generation', nativeLinux, async t => {
  const f = await fixture(t), enrolled = await f.lifecycle.enroll(input);
  const lease = await f.lifecycle.lease(enrolled.accountRef), before = await f.vault.read();
  const other = await f.restart(); other.vault.state = 'locked';
  await assert.rejects(other.lifecycle.recover(), code('VAULT_UNAVAILABLE'));
  other.vault.state = 'ready'; other.vault.fault = 'verify';
  assert.deepEqual((await other.lifecycle.recover()).pending, [enrolled.accountRef]);
  other.vault.fault = null;
  assert.deepEqual((await other.lifecycle.recover()).pending, []);
  assert.deepEqual((await f.vault.read()).floors, before.floors);
  assert.equal(await f.lifecycle.withLease(lease, async () => 'same valid generation'), 'same valid generation');
});

test('metadata-only interrupted enrollment retires the old reference and recovers with a fresh ID without inventing floors', nativeLinux, async t => {
  const f = await fixture(t), orphan = await f.registry.registerMetadata(input);
  const stale = await readFile(join(f.root, 'registry', 'registry.json'), 'utf8');
  const enrolled = await f.lifecycle.enroll(input);
  assert.notEqual(enrolled.accountRef, orphan.accountRef);
  const state = await f.vault.read();
  assert.equal(state.retired[orphan.accountRef], true);
  assert.equal(state.floors[orphan.accountRef], undefined);
  assert.equal((await f.account(orphan.accountRef)).status, 'forgotten');
  await writeFile(join(f.root, 'registry', 'registry.json'), stale);
  const restart = await f.restart();
  await restart.lifecycle.recover();
  assert.equal((await f.account(orphan.accountRef)).status, 'forgotten');
  await assert.rejects(restart.lifecycle.lease(orphan.accountRef), code('REVOKED'));
  assert.equal(await restart.lifecycle.withLease(await restart.lifecycle.lease(enrolled.accountRef), async () => 'new ID'), 'new ID');
});

test('lost first-reservation acknowledgement can resume its protected identity without duplicate enrollment', nativeLinux, async t => {
  const f = await fixture(t); f.vault.fault = 'commit-uncertain';
  await assert.rejects(f.lifecycle.enroll(input), code('OUTCOME_UNKNOWN'));
  const state = await f.vault.read(), ids = Object.keys(state.controls);
  assert.equal(ids.length, 1); assert.equal((await f.registry.snapshot()).accounts.length, 0);
  const restart = await f.restart();
  const enrolled = await restart.lifecycle.enroll(input);
  assert.equal(enrolled.accountRef, ids[0]);
  assert.equal(Object.keys((await restart.vault.read()).controls).length, 1);
  assert.equal(enrolled.local, 'active');
});

test('restart after protected reservation and before metadata publication resumes the reserved identity', nativeLinux, async t => {
  const f = await fixture(t);
  const child = fork(fileURLToPath(new URL('./fixtures/account-management/lifecycle-worker.mjs', import.meta.url)), [], {
    env: { PATH: process.env.PATH, REGISTRY_TEST_ROOT: f.root, REGISTRY_TEST_MODE: 'reservation', REGISTRY_TEST_INPUT: JSON.stringify(input) },
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
  });
  const deadline = setTimeout(() => child.kill('SIGKILL'), 8000);
  const exit = once(child, 'exit').then(([code, signal]) => ({ code, signal }));
  try {
    const [message] = await Promise.race([once(child, 'message'), exit.then(() => { throw Error('worker exited before reservation'); })]);
    assert.equal(message.event, 'initial-reserved');
    assert.equal((await f.registry.snapshot()).accounts.length, 0);
    const ids = Object.keys((await f.vault.read()).controls); assert.equal(ids.length, 1);
    child.kill('SIGKILL'); assert.equal((await exit).signal, 'SIGKILL');
    const restart = await f.restart(); await restart.lifecycle.recover();
    assert.equal((await restart.lifecycle.enroll(input)).accountRef, ids[0]);
  } finally {
    clearTimeout(deadline);
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    await exit;
  }
});

test('concurrent recovery preserves the credential while provider revocation is in flight and never replays it', nativeLinux, async t => {
  const f = await fixture(t), enrolled = await f.lifecycle.enroll(input);
  const oldSlot = (await f.vault.read()).controls[enrolled.accountRef].slotRef;
  let enter, release;
  const started = new Promise(resolve => { enter = resolve; }), gate = new Promise(resolve => { release = resolve; });
  f.vault.revokeGate = async () => { enter(); await gate; };
  const revoking = f.lifecycle.invalidateAccount(enrolled.accountRef, 'revoke');
  const observed = revoking.then(value => value, error => { throw error; });
  try {
    await started;
    const other = await f.restart();
    assert.deepEqual((await other.lifecycle.recover()).pending, [enrolled.accountRef]);
    assert.ok((await other.vault.read()).slots[oldSlot]);
    assert.equal(other.vault.calls.includes('provider-revoke'), false);
    await assert.rejects(other.lifecycle.lease(enrolled.accountRef), code('REVOKED'));
  } finally { release(); await observed; }
  const restart = await f.restart();
  assert.deepEqual((await restart.lifecycle.recover()).pending, []);
  assert.equal((await restart.vault.read()).slots[oldSlot], undefined);
  assert.equal(f.vault.calls.filter(call => call === 'provider-revoke').length, 1);
});

test('loss of the protected retirement ledger cannot be treated as an empty fresh installation', nativeLinux, async t => {
  const f = await fixture(t), enrolled = await f.lifecycle.enroll(input);
  const state = await f.vault.read(); delete state.retired; await f.vault.write(state);
  const restart = await f.restart();
  await assert.rejects(restart.lifecycle.recover(), code('VAULT_UNAVAILABLE'));
  await assert.rejects(restart.lifecycle.lease(enrolled.accountRef), code('VAULT_UNAVAILABLE'));
  await assert.rejects(restart.lifecycle.enroll(input), code('VAULT_UNAVAILABLE'));
  assert.equal((await restart.vault.read()).retired, undefined);
});

for (const part of ['floors', 'controls']) {
  test(`authority correction: verified missing ${part} permanently retires the reference before stale restoration`, nativeLinux, async t => {
    const f = await fixture(t), enrolled = await f.lifecycle.enroll(input);
    const lease = await f.lifecycle.lease(enrolled.accountRef), original = await f.vault.read();
    const lost = structuredClone(original); lost[part] = {}; await f.vault.write(lost);
    const other = await f.restart();
    assert.deepEqual((await other.lifecycle.recover()).pending, [enrolled.accountRef]);
    const now = await other.vault.read(); now[part] = original[part]; await other.vault.write(now);
    assert.deepEqual((await other.lifecycle.recover()).pending, [enrolled.accountRef]);
    await assert.rejects(f.lifecycle.withLease(lease, async () => 'old authority must not return'));
    const restart = await f.restart();
    await assert.rejects(restart.lifecycle.lease(enrolled.accountRef));
    const fresh = await restart.lifecycle.enroll(input);
    assert.notEqual(fresh.accountRef, enrolled.accountRef);
    assert.equal((await restart.vault.read()).retired[enrolled.accountRef], true);
  });
}

test('authority correction: lease-use detection of missing floors cannot be undone by restoring them', nativeLinux, async t => {
  const f = await fixture(t), enrolled = await f.lifecycle.enroll(input);
  const lease = await f.lifecycle.lease(enrolled.accountRef), original = await f.vault.read();
  const lost = structuredClone(original); lost.floors = {}; await f.vault.write(lost);
  await assert.rejects(f.lifecycle.withLease(lease, async () => 'denied while missing'));
  const now = await f.vault.read(); now.floors = original.floors; await f.vault.write(now);
  await assert.rejects(f.lifecycle.withLease(lease, async () => 'denied after restore'));
  const restart = await f.restart();
  assert.deepEqual((await restart.lifecycle.recover()).pending, [enrolled.accountRef]);
});

for (const action of ['replace', 'logout', 'forget', 'revoke']) {
  test(`authority correction: ${action} cannot overwrite unresolved provider revocation or retire its material`, nativeLinux, async t => {
    const f = await fixture(t), enrolled = await f.lifecycle.enroll(input);
    const oldSlot = (await f.vault.read()).controls[enrolled.accountRef].slotRef;
    let enter, release;
    const started = new Promise(resolve => { enter = resolve; }), gate = new Promise(resolve => { release = resolve; });
    f.vault.revokeGate = async () => { enter(); await gate; };
    const revoking = f.lifecycle.invalidateAccount(enrolled.accountRef, 'revoke');
    const observed = revoking.then(value => value, error => { throw error; });
    try {
      await started;
      const other = await f.restart();
      const mutate = action === 'replace' ? other.lifecycle.replace(enrolled.accountRef) : other.lifecycle.invalidateAccount(enrolled.accountRef, action);
      await assert.rejects(mutate, code('REQUEST_CONFLICT'));
      const current = (await other.vault.read()).controls[enrolled.accountRef];
      assert.equal(current.action, 'revoke');
      assert.ok(current.cleanup.includes(oldSlot));
      assert.ok((await other.vault.read()).slots[oldSlot]);
    } finally { release(); await observed; }
    assert.equal((await f.vault.read()).floors[enrolled.accountRef].revocation, null);
    if (action === 'replace') assert.equal((await f.lifecycle.replace(enrolled.accountRef)).local, 'active');
  });
}

test('conditional authority inspection preserves a contemporary reservation completed while inspection was queued', nativeLinux, async t => {
  const f = await fixture(t), enrolled = await f.lifecycle.enroll(input), original = await f.vault.read();
  const missing = structuredClone(original); missing.floors = {}; await f.vault.write(missing);
  const other = await f.restart();
  let enter, release;
  const started = new Promise(resolve => { enter = resolve; }), gate = new Promise(resolve => { release = resolve; });
  other.vault.authorityGate = async () => { enter(); await gate; };
  const checking = other.lifecycle.lease(enrolled.accountRef);
  const observed = checking.then(value => value, error => { throw error; });
  try {
    await started;
    const restored = await f.vault.read(); restored.floors = original.floors; await f.vault.write(restored);
  } finally { release(); }
  const lease = await observed;
  assert.equal((await other.vault.read()).retired[enrolled.accountRef], undefined);
  assert.equal(await other.lifecycle.withLease(lease, async () => 'contemporary authority'), 'contemporary authority');
});

test('conditional retirement never treats a transient authority read error as permanent loss', nativeLinux, async t => {
  const f = await fixture(t), enrolled = await f.lifecycle.enroll(input);
  const lease = await f.lifecycle.lease(enrolled.accountRef), other = await f.restart();
  for (const point of ['read-control', 'read-floor', 'read-authority']) {
    other.vault.fault = point;
    assert.deepEqual((await other.lifecycle.recover()).pending, [enrolled.accountRef]);
    assert.equal((await other.vault.read()).retired[enrolled.accountRef], undefined);
  }
  other.vault.fault = null;
  assert.deepEqual((await other.lifecycle.recover()).pending, []);
  assert.equal(await f.lifecycle.withLease(lease, async () => 'still valid'), 'still valid');
});

test('pending revocation protection survives stale control restoration until the matching outcome is confirmed', nativeLinux, async t => {
  const f = await fixture(t), enrolled = await f.lifecycle.enroll(input);
  const active = structuredClone((await f.vault.read()).controls[enrolled.accountRef]);
  let enter, release;
  const started = new Promise(resolve => { enter = resolve; }), gate = new Promise(resolve => { release = resolve; });
  f.vault.revokeGate = async () => { enter(); await gate; };
  const revoking = f.lifecycle.invalidateAccount(enrolled.accountRef, 'revoke');
  const observed = revoking.then(value => value, error => { throw error; });
  try {
    await started;
    const state = await f.vault.read();
    assert.ok(state.floors[enrolled.accountRef].revocation.slots.includes(active.slotRef));
    state.controls[enrolled.accountRef] = active; await f.vault.write(state);
    const other = await f.restart();
    await assert.rejects(other.lifecycle.replace(enrolled.accountRef), code('REQUEST_CONFLICT'));
    await assert.rejects(other.lifecycle.invalidateAccount(enrolled.accountRef, 'logout'), code('REQUEST_CONFLICT'));
    assert.deepEqual((await other.lifecycle.recover()).pending, [enrolled.accountRef]);
    assert.ok((await other.vault.read()).slots[active.slotRef]);
  } finally { release(); await observed; }
  assert.equal((await f.vault.read()).floors[enrolled.accountRef].revocation, null);
  assert.equal((await f.vault.read()).slots[active.slotRef], undefined);
});

test('revocation does not dispatch a provider mutation when its durable outcome revision is exhausted', nativeLinux, async t => {
  const f = await fixture(t), enrolled = await f.lifecycle.enroll(input);
  const state = await f.vault.read();
  state.controls[enrolled.accountRef].revision = Number.MAX_SAFE_INTEGER - 1;
  state.floors[enrolled.accountRef].revision = Number.MAX_SAFE_INTEGER - 1;
  await f.vault.write(state);
  const result = await f.lifecycle.invalidateAccount(enrolled.accountRef, 'revoke');
  assert.equal(result.local, 'signed-out'); assert.equal(result.reconciliation, 'pending');
  assert.equal(f.vault.calls.includes('provider-revoke'), false);
});

test('review regression: recovery in another coordinator preserves live credential staging', nativeLinux, async t => {
  const f = await fixture(t), enrolled = await f.lifecycle.enroll(input);
  let enter, release;
  const started = new Promise(resolve => { enter = resolve; }), gate = new Promise(resolve => { release = resolve; });
  f.vault.stageGate = async () => { enter(); await gate; };
  const replacing = f.lifecycle.replace(enrolled.accountRef);
  const observed = replacing.then(value => ({ value }), error => ({ error }));
  try {
    await started;
    assert.equal(Object.keys((await f.vault.read()).slots).length, 2);
    const other = await f.restart(); await other.lifecycle.recover();
    assert.equal(Object.keys((await f.vault.read()).slots).length, 2);
  } finally { release(); }
  const result = await observed;
  assert.equal(result.error, undefined);
  assert.equal(result.value.local, 'active');
});

test('review regression: a stale cleanup candidate cannot delete activated credential work', nativeLinux, async t => {
  const f = await fixture(t), enrolled = await f.lifecycle.enroll(input);
  const oldSlot = (await f.vault.read()).controls[enrolled.accountRef].slotRef;
  let enter, release;
  const started = new Promise(resolve => { enter = resolve; }), gate = new Promise(resolve => { release = resolve; });
  f.vault.stageGate = async () => { enter(); await gate; };
  const replacing = f.lifecycle.replace(enrolled.accountRef);
  const observed = replacing.then(value => value, error => { throw error; });
  let candidate;
  try {
    await started;
    candidate = Object.keys((await f.vault.read()).slots).find(ref => ref !== oldSlot);
  } finally { release(); await observed; }
  const other = await f.restart(), installation = (await f.registry.snapshot()).installationRef;
  assert.equal(await other.vault.deleteSlot(installation, candidate), false);
  assert.ok((await f.vault.read()).slots[candidate]);
  assert.equal(await other.lifecycle.withLease(await other.lifecycle.lease(enrolled.accountRef), async () => 'active'), 'active');
});

test('review regression: revoke after logout is undispatched and does not permanently block authentication', nativeLinux, async t => {
  const f = await fixture(t), enrolled = await f.lifecycle.enroll(input);
  await f.lifecycle.invalidateAccount(enrolled.accountRef, 'logout');
  const result = await f.lifecycle.invalidateAccount(enrolled.accountRef, 'revoke');
  assert.equal(result.provider, 'not-dispatched');
  assert.equal(f.vault.calls.includes('provider-revoke'), false);
  assert.equal((await f.lifecycle.replace(enrolled.accountRef)).local, 'active');
  assert.equal((await f.lifecycle.invalidateAccount(enrolled.accountRef, 'forget')).local, 'forgotten');
});

test('manager authority rejects forged identity, counters, receipts and unstaged activation', nativeLinux, async t => {
  const f = await fixture(t), enrolled = await f.lifecycle.enroll(input);
  const state = await f.vault.read(), record = state.controls[enrolled.accountRef], minimum = state.floors[enrolled.accountRef];
  const attempt = changes => f.vault.authority.compareAndSwap({ ...record, revision: minimum.revision + 1, ...changes }, minimum.revision);
  assert.equal(await attempt({ principalRef: 'foreign' }), false);
  assert.equal(await attempt({ credentialGeneration: record.credentialGeneration - 1 }), false);
  assert.equal(await attempt({ sessionEpoch: record.sessionEpoch - 1 }), false);
  assert.equal(await attempt({ slotRef: 'invented-slot' }), false);
  assert.equal(await attempt({ action: 'revoke', provider: 'confirmed', status: 'signed-out', slotRef: null }), false);
  assert.equal(await f.vault.authority.compareAndSwap({ ...record, accountRef: 'duplicate', revision: 1, status: 'signed-out', slotRef: null,
    action: 'authenticate', provider: 'not-requested', cleanup: [], closePending: false, credentialGeneration: 1, sessionEpoch: 1 }, null), false);
  assert.deepEqual((await f.vault.read()).controls, state.controls);
  await f.lifecycle.invalidateAccount(enrolled.accountRef, 'forget');
  const forgotten = (await f.vault.read()).controls[enrolled.accountRef];
  assert.equal(await f.vault.authority.compareAndSwap({ ...record, revision: forgotten.revision + 1,
    credentialGeneration: forgotten.credentialGeneration + 1, sessionEpoch: forgotten.sessionEpoch + 1 }, forgotten.revision), false);
});

test('manager authority retains unknown owners and cleans only positively abandoned staging', nativeLinux, async t => {
  const f = await fixture(t), enrolled = await f.lifecycle.enroll(input), installationRef = (await f.registry.snapshot()).installationRef;
  const context = { installationRef, accountRef: enrolled.accountRef, principalRef: input.principalRef, operationRef: 'abandoned-operation' };
  const slot = await f.vault.stage(context);
  await f.vault.verifySlot(slot, context);
  const other = await f.restart();
  assert.equal((await other.vault.listOrphans(installationRef)).includes(slot), false);
  let state = await f.vault.read(); delete state.owners[f.vault.ownerRef]; await f.vault.write(state);
  assert.equal(await other.vault.deleteSlot(installationRef, slot), false);
  assert.equal((await other.vault.listOrphans(installationRef)).includes(slot), false);
  await other.vault.confirmStoppedOwner(f.vault.ownerRef);
  assert.ok((await other.vault.listOrphans(installationRef)).includes(slot));
  assert.equal(await other.vault.deleteSlot(installationRef, slot), true);
  assert.equal((await other.vault.read()).slots[slot], undefined);
});

test('manager authority cannot activate abandoned or durably claimed deletion work', nativeLinux, async t => {
  const f = await fixture(t), enrolled = await f.lifecycle.enroll(input), installationRef = (await f.registry.snapshot()).installationRef;
  const operationRef = 'abandon-before-commit', slotRef = await f.vault.stage({ installationRef, accountRef: enrolled.accountRef, principalRef: input.principalRef, operationRef });
  await f.vault.verifySlot(slotRef, { installationRef, accountRef: enrolled.accountRef, operationRef });
  const old = (await f.vault.read()).controls[enrolled.accountRef];
  const next = { ...old, operationRef, slotRef, revision: old.revision + 1, credentialGeneration: old.credentialGeneration + 1, sessionEpoch: old.sessionEpoch + 1 };
  await f.vault.abandonStage(installationRef, operationRef);
  assert.equal(await f.vault.authority.compareAndSwap(next, old.revision), false);
  f.vault.fault = 'delete'; await assert.rejects(f.vault.deleteSlot(installationRef, slotRef));
  assert.equal((await f.vault.read()).staging[slotRef].phase, 'deleting');
  assert.equal(await f.vault.authority.compareAndSwap(next, old.revision), false);
  f.vault.fault = null; assert.equal(await f.vault.deleteSlot(installationRef, slotRef), true);
});

test('prepared provider work is canceled durably on recovery before dispatch and does not replay', nativeLinux, async t => {
  const f = await fixture(t), enrolled = await f.lifecycle.enroll(input), installationRef = (await f.registry.snapshot()).installationRef;
  const active = (await f.vault.read()).controls[enrolled.accountRef], operationRef = 'prepared-provider-operation';
  const pending = { ...active, slotRef: null, operationRef, action: 'revoke', status: 'signed-out', provider: 'pending',
    revision: active.revision + 1, credentialGeneration: active.credentialGeneration + 1, sessionEpoch: active.sessionEpoch + 1,
    closePending: true, cleanup: [active.slotRef] };
  assert.equal(await f.vault.authority.compareAndSwap(pending, active.revision), true);
  const other = await f.restart(); assert.deepEqual((await other.lifecycle.recover()).pending, []);
  assert.equal((await other.vault.read()).controls[enrolled.accountRef].provider, 'not-dispatched');
  assert.equal(await f.vault.revokeProvider(installationRef, operationRef, active.slotRef), 'not-dispatched');
  assert.equal(f.vault.calls.includes('provider-revoke'), false);
  assert.equal((await other.lifecycle.replace(enrolled.accountRef)).local, 'active');
});

for (const missing of ['identities', 'staging', 'revocations']) {
  test(`missing protected ${missing} ledger cannot become a fresh installation`, nativeLinux, async t => {
    const f = await fixture(t), enrolled = await f.lifecycle.enroll(input), state = await f.vault.read();
    delete state[missing]; await f.vault.write(state);
    await assert.rejects(f.lifecycle.lease(enrolled.accountRef), code('VAULT_UNAVAILABLE'));
    await assert.rejects(f.lifecycle.enroll({ ...input, principalRef: 'principal-b', label: 'Second' }), code('VAULT_UNAVAILABLE'));
    assert.equal((await f.vault.read())[missing], undefined);
  });
}

test('confirmed receipt retains material while a live native sender is held, then releases it on return', nativeLinux, async t => {
  const f = await fixture(t), enrolled = await f.lifecycle.enroll(input);
  let enter, release; const started = new Promise(resolve => { enter = resolve; }), gate = new Promise(resolve => { release = resolve; });
  f.vault.revokeReceiptGate = async () => { enter(); await gate; };
  const revoking = f.lifecycle.invalidateAccount(enrolled.accountRef, 'revoke');
  const observed = revoking.then(value => ({ value }), error => ({ error }));
  try {
    await started;
    const other = await f.restart();
    assert.deepEqual((await other.lifecycle.recover()).pending, [enrolled.accountRef]);
    assert.equal((await f.vault.read()).controls[enrolled.accountRef].provider, 'confirmed');
    assert.equal(Object.keys((await f.vault.read()).slots).length, 1);
    assert.equal(other.vault.calls.includes('provider-revoke'), false);
  } finally { release(); await observed; }
  const restart = await f.restart(); assert.deepEqual((await restart.lifecycle.recover()).pending, []);
  assert.equal(Object.keys((await f.vault.read()).slots).length, 0);
});

for (const providerState of ['confirmed', 'not-dispatched']) test(`native killed provider sender reconciles ${providerState} only after positive owner-stop proof`, nativeLinux, async t => {
  const f = await fixture(t), enrolled = await f.lifecycle.enroll(input);
  const child = fork(fileURLToPath(new URL('./fixtures/account-management/lifecycle-worker.mjs', import.meta.url)), [], {
    env: { PATH: process.env.PATH, REGISTRY_TEST_ROOT: f.root, REGISTRY_TEST_ACCOUNT: enrolled.accountRef, REGISTRY_TEST_MODE: 'provider', REGISTRY_TEST_PROVIDER_STATE: providerState },
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
  });
  const deadline = setTimeout(() => child.kill('SIGKILL'), 8000), exit = once(child, 'exit').then(([code, signal]) => ({ code, signal }));
  try {
    const [message] = await Promise.race([once(child, 'message'), exit.then(() => { throw Error('worker exited before receipt'); })]);
    assert.equal(message.event, 'provider-receipt');
    child.kill('SIGKILL'); assert.equal((await exit).signal, 'SIGKILL');
    const restart = await f.restart();
    assert.deepEqual((await restart.lifecycle.recover()).pending, [enrolled.accountRef]);
    assert.equal((await f.vault.read()).controls[enrolled.accountRef].provider, providerState === 'confirmed' ? 'confirmed' : 'unknown');
    assert.equal(Object.keys((await f.vault.read()).slots).length, 1);
    await restart.vault.confirmStoppedOwner(message.ownerRef);
    assert.deepEqual((await restart.lifecycle.recover()).pending, []);
    assert.equal(Object.keys((await f.vault.read()).slots).length, 0);
    assert.equal((await f.vault.read()).controls[enrolled.accountRef].provider, providerState);
    assert.equal(restart.vault.calls.includes('provider-revoke'), false);
    assert.equal((await restart.lifecycle.replace(enrolled.accountRef)).local, 'active');
  } finally {
    clearTimeout(deadline); if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL'); await exit;
  }
});
