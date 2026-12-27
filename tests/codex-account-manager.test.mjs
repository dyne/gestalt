import assert from 'node:assert/strict';
import test from 'node:test';
import { AsyncLocalStorage } from 'node:async_hooks';
import { mkdtemp, mkdir, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { openPrivateAccountRegistry, AccountStoreError } from '../src/cli/accounts/registry.ts';
import { createCodexAccountManager } from '../src/cli/accounts/codex.ts';
import { SyntheticLifecycleVault } from './fixtures/account-management/lifecycle-vault.mjs';

const nativeLinux = { skip: process.platform !== 'linux', timeout: 15000 };
const marker = 'SYNTHETIC_CODEX_PRIVATE_MARKER';
const code = expected => error => error.code === expected && error.message === expected && !String(error.stack).includes(marker);
function deferred() { let resolve; const promise = new Promise(r => { resolve = r; }); return { promise, resolve }; }
async function fixture(t, timeout = 1000) {
  const root = await mkdtemp(join(tmpdir(), 'codex-account-manager-'));
  await mkdir(join(root, 'workspace'));
  const registry = await openPrivateAccountRegistry({ directory: join(root, 'registry'), workspaceRoots: [join(root, 'workspace')], sharedHomes: [] });
  const vault = await new SyntheticLifecycleVault(join(root, 'vault', 'state.json')).initialize((await registry.snapshot()).installationRef);
  const candidate = new AsyncLocalStorage();
  const realStage = vault.stage.bind(vault);
  vault.stage = input => {
    assert.equal(candidate.getStore(), input.principalRef, 'production L2 staging consumes only the bound login candidate');
    return realStage(input);
  };
  const f = { root, registry, vault, principal: 'principal-a', calls: [], contexts: [], closed: 0, readerClosed: 0,
    authorized: true, admitted: true, change: null, wait: null, startWait: null,
    methods: new Set(['account/read', 'account/rateLimits/read']), activeRefresh: 0, maxRefresh: 0, refreshEntered: deferred(), beginEntered: deferred(),
    readerPrincipal: null, verifyCount: 0, activateBehavior: null,
    accountResult: { account: { type: 'chatgpt', email: marker, planType: 'plus', token: marker }, authUrl: marker },
    limitsResult: { rateLimits: { primary: { usedPercent: 40, windowDurationMins: 300, resetsAt: 1900000000, token: marker }, secondary: null }, raw: marker },
  };
  const provider = {
    async assertAdmitted() { f.calls.push('admission'); if (!f.admitted) throw Error(marker); },
    async begin(context, signal) {
      f.calls.push('begin'); f.contexts.push(context);
      f.beginEntered.resolve();
      if (f.startWait) await f.startWait.promise;
      if (f.beginError) throw Error(marker);
      const principal = f.principal;
      if (context.mode === 'refresh') { f.activeRefresh++; f.maxRefresh = Math.max(f.maxRefresh, f.activeRefresh); f.refreshEntered.resolve(); }
      return {
        async complete() {
          if (f.wait) await f.wait.promise;
          if (f.completeError) throw new AccountStoreError(marker);
          const value = { attemptRef: context.attemptRef, nonce: context.nonce, accountRef: context.accountRef,
            principalRef: principal, expiresAt: context.expiresAt };
          return f.change ? f.change(value) : value;
        },
        async activate(principalRef, operation) {
          f.calls.push('activate');
          assert.equal(signal.aborted, false);
          const run = () => candidate.run(principalRef, operation);
          if (f.activateBehavior) return f.activateBehavior(run);
          await run(); return { secret: marker }; // Production must discard even this adapter return.
        },
        async close() { f.closed++; if (context.mode === 'refresh') f.activeRefresh--; },
      };
    },
    async open(account) {
      f.calls.push('open');
      if (f.openError) throw new Error(marker);
      return {
        async supports(method) { f.calls.push('probe:' + method); return f.methods.has(method); },
        async verifyPrincipal() { f.verifyCount++; return typeof f.readerPrincipal === 'function' ? f.readerPrincipal() : f.readerPrincipal ?? account.principalRef; },
        async request(method, params) {
          f.calls.push([method, params]);
          if (f.readWait) { f.readEntered.resolve(); await f.readWait.promise; }
          if (f.readError) throw Error(marker);
          return method === 'account/read' ? f.accountResult : f.limitsResult;
        },
        async close() { f.readerClosed++; },
      };
    },
  };
  const options = { registry, vault, brokerRef: 'broker-test', provider,
    async authorize(operation, accountRef) {
      f.calls.push(['authorize', operation, accountRef]);
      if (f.authorizeHook) await f.authorizeHook(operation);
      if (!f.authorized) throw Error(marker);
    },
    sessions: { invalidate(accountRef) { f.calls.push(['invalidate', accountRef]); }, async close(accountRef) { f.calls.push(['close', accountRef]); } },
    loginTimeoutMs: timeout,
  };
  f.manager = createCodexAccountManager(options);
  f.newManager = changes => createCodexAccountManager({ ...options, ...changes });
  f.add = label => f.manager.add({ label: label ?? 'Account A' });
  t.after(async () => { f.wait?.resolve(); f.startWait?.resolve(); f.readWait?.resolve(); await registry.close(); await rm(root, { recursive: true, force: true }); });
  return f;
}

test('host ChatGPT add activates the production L2 authority without leaking adapter results', nativeLinux, async t => {
  const f = await fixture(t), outcome = await f.add();
  assert.equal(outcome.local, 'active'); assert.equal(outcome.reconciliation, 'complete');
  assert.equal(f.closed, 1);
  assert.equal(f.contexts[0].accountRef, null);
  assert.notEqual(f.contexts[0].nonce, f.contexts[0].attemptRef);
  assert.match(f.contexts[0].nonce, /^[a-f0-9-]{36}$/);
  const state = await f.vault.read();
  assert.equal(state.controls[outcome.accountRef].principalRef, 'principal-a');
  assert.equal(state.floors[outcome.accountRef].credentialGeneration, 2);
  assert.equal(JSON.stringify(outcome).includes(marker), false);
  for (const name of ['registry.json', 'configured']) assert.equal((await readFile(join(f.root, 'registry', name), 'utf8')).includes(marker), false);
});

test('host rename and default preserve identity and generations; remove tombstones and clears default', nativeLinux, async t => {
  const f = await fixture(t), { accountRef } = await f.add();
  const before = (await f.vault.read()).controls[accountRef];
  assert.deepEqual(await f.manager.rename({ accountRef, label: 'Work account' }), { accountRef, label: 'Work account' });
  await f.manager.setDefault({ accountRef });
  assert.deepEqual(await f.manager.list(), { accounts: [{ accountRef, label: 'Work account', status: 'active' }], defaultAccountRef: accountRef });
  assert.deepEqual((await f.vault.read()).controls[accountRef], before);
  const removed = await f.manager.remove({ accountRef });
  assert.equal(removed.local, 'forgotten'); assert.equal(removed.provider, 'not-requested');
  assert.deepEqual(await f.manager.list(), { accounts: [], defaultAccountRef: null });
  assert.equal((await f.vault.read()).floors[accountRef].tombstoned, true);
  await assert.rejects(f.manager.authenticate({ accountRef }), code('ACCOUNT_UNAVAILABLE'));
});

test('reauthentication pins the initiating account and advances its L2 generation', nativeLinux, async t => {
  const f = await fixture(t), { accountRef } = await f.add();
  const old = (await f.vault.read()).controls[accountRef];
  await f.manager.logout({ accountRef });
  const signedOut = await f.manager.status({ accountRef });
  assert.equal(signedOut.status, 'signed-out'); assert.equal(signedOut.freshness, 'unknown');
  await f.manager.authenticate({ accountRef });
  assert.equal(f.contexts.at(-1).accountRef, accountRef);
  assert.equal(f.contexts.at(-1).principalRef, 'principal-a');
  assert.ok((await f.vault.read()).controls[accountRef].credentialGeneration > old.credentialGeneration);
});

for (const [name, change, expected] of [
  ['wrong nonce', value => ({ ...value, nonce: 'wrong' }), 'AUTH_FAILED'],
  ['wrong attempt', value => ({ ...value, attemptRef: 'foreign' }), 'AUTH_FAILED'],
  ['wrong account', value => ({ ...value, accountRef: 'foreign' }), 'AUTH_FAILED'],
  ['expired login', value => ({ ...value, expiresAt: Date.now() - 1 }), 'AUTH_EXPIRED'],
  ['extra secret field', value => ({ ...value, accessToken: marker }), 'AUTH_FAILED'],
  ['malformed principal', value => ({ ...value, principalRef: 'https://secret.invalid/' }), 'AUTH_FAILED'],
]) test(`host rejects ${name} before L2 publication`, nativeLinux, async t => {
  const f = await fixture(t); f.change = change;
  await assert.rejects(f.add(), code(expected));
  assert.equal((await f.registry.snapshot()).accounts.length, 0);
  assert.equal(f.calls.includes('activate'), false); assert.equal(f.closed, 1);
});

test('wrong verified identity preserves the previous binding', nativeLinux, async t => {
  const f = await fixture(t), { accountRef } = await f.add(), old = (await f.vault.read()).controls[accountRef];
  f.principal = 'principal-b';
  await assert.rejects(f.manager.authenticate({ accountRef }), code('PRINCIPAL_MISMATCH'));
  assert.deepEqual((await f.vault.read()).controls[accountRef], old);
});

test('duplicate verified identity cannot create another active account or replace an existing one', nativeLinux, async t => {
  const f = await fixture(t), { accountRef } = await f.add(), old = (await f.vault.read()).controls[accountRef];
  await assert.rejects(f.add('Another account'), code('PRINCIPAL_EXISTS'));
  assert.deepEqual((await f.vault.read()).controls[accountRef], old);
  assert.equal((await f.registry.snapshot()).accounts.length, 1);
});

test('authorization and native admission fail before sign-in begins', nativeLinux, async t => {
  const f = await fixture(t);
  f.authorized = false;
  await assert.rejects(f.add(), code('CALLER_DENIED'));
  f.authorized = true; f.admitted = false;
  await assert.rejects(f.add(), code('ISOLATION_UNPROVEN'));
  const noNative = f.newManager({ provider: undefined });
  await assert.rejects(noNative.add({ label: 'Disabled' }), code('ISOLATION_UNPROVEN'));
  assert.equal(f.calls.includes('begin'), false);
});

for (const point of ['beginError', 'completeError']) test(`host ${point} drops provider errors at source`, nativeLinux, async t => {
  const f = await fixture(t); f[point] = true;
  await assert.rejects(f.add(), code('AUTH_FAILED'));
  assert.equal((await f.registry.snapshot()).accounts.length, 0);
});

for (const cancelled of [false, true]) test(`pending login ${cancelled ? 'cancellation' : 'timeout'} cannot activate a late callback`, nativeLinux, async t => {
  const f = await fixture(t, 35), controller = new AbortController(); f.wait = deferred();
  const operation = f.manager.add({ label: 'Pending' }, controller.signal);
  const result = assert.rejects(operation, code(cancelled ? 'AUTH_CANCELLED' : 'AUTH_TIMEOUT'));
  if (cancelled) { await f.beginEntered.promise; controller.abort(); }
  try { await result; } finally { f.wait.resolve(); }
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.calls.includes('activate'), false);
  assert.equal((await f.registry.snapshot()).accounts.length, 0);
});

test('late begin is closed after timeout without returning a login URL or importing credentials', nativeLinux, async t => {
  const f = await fixture(t, 35); f.startWait = deferred();
  const operation = f.add();
  try { await assert.rejects(operation, code('AUTH_TIMEOUT')); } finally { f.startWait.resolve(); }
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.closed, 1); assert.equal(f.calls.includes('activate'), false);
});

test('removal while login waits rejects stale activation', nativeLinux, async t => {
  const f = await fixture(t), { accountRef } = await f.add(); f.wait = deferred();
  const pending = f.manager.authenticate({ accountRef });
  const result = assert.rejects(pending, code('ACCOUNT_UNAVAILABLE'));
  try { await f.manager.remove({ accountRef }); } finally { f.wait.resolve(); }
  await result;
  assert.equal((await f.vault.read()).controls[accountRef].status, 'forgotten');
});

test('simultaneous refresh is serialized per verified principal across host adapters', nativeLinux, async t => {
  const f = await fixture(t), { accountRef } = await f.add();
  const before = (await f.vault.read()).controls[accountRef].credentialGeneration;
  f.wait = deferred();
  const first = f.manager.refresh({ accountRef });
  let second;
  try {
    await f.refreshEntered.promise;
    second = f.newManager().refresh({ accountRef });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(f.activeRefresh, 1);
  } finally { f.wait.resolve(); }
  await Promise.all([first, second]);
  assert.equal(f.maxRefresh, 1); assert.equal(f.activeRefresh, 0);
  assert.equal((await f.vault.read()).controls[accountRef].credentialGeneration, before + 2);
});

test('sanitized status uses probed read-only methods with verified principal and L2 lease', nativeLinux, async t => {
  const f = await fixture(t), { accountRef } = await f.add(), result = await f.manager.status({ accountRef });
  assert.equal(result.plan, 'plus'); assert.equal(result.freshness, 'current');
  assert.deepEqual(result.primary, { usedPercent: 40, windowDurationMins: 300, resetsAt: 1900000000 });
  assert.equal(result.secondary, null); assert.equal(typeof result.observedAt, 'number');
  assert.equal(JSON.stringify(result).includes(marker), false);
  assert.deepEqual(f.calls.filter(Array.isArray).find(call => call[0] === 'account/read'), ['account/read', { refreshToken: false }]);
  assert.equal(f.readerClosed, 1); assert.equal(f.verifyCount, 2);
});

for (const methods of [[], ['account/read'], ['account/rateLimits/read']]) test(`missing methods ${methods.join(',') || 'both'} retain explicit unknowns`, nativeLinux, async t => {
  const f = await fixture(t), { accountRef } = await f.add(); f.methods = new Set(methods);
  const result = await f.manager.status({ accountRef });
  assert.equal(result.freshness, methods.length ? 'partial' : 'unknown');
  assert.equal(result.plan, methods.includes('account/read') ? 'plus' : null);
  assert.equal(result.primary === null, !methods.includes('account/rateLimits/read'));
  assert.equal(f.calls.filter(Array.isArray).filter(call => call[0].startsWith('account/')).length, methods.length);
});

test('malformed provider fields and unknown plans cannot escape status', nativeLinux, async t => {
  const f = await fixture(t), { accountRef } = await f.add();
  f.accountResult.account.planType = marker;
  f.limitsResult.rateLimits.primary = { usedPercent: marker, windowDurationMins: -1, resetsAt: Infinity };
  const result = await f.manager.status({ accountRef });
  assert.equal(result.plan, null);
  assert.deepEqual(result.primary, { usedPercent: null, windowDurationMins: null, resetsAt: null });
  assert.equal(JSON.stringify(result).includes(marker), false);
});

for (const point of ['openError', 'readError']) test(`status ${point} does not expose provider errors`, nativeLinux, async t => {
  const f = await fixture(t), { accountRef } = await f.add(); f[point] = true;
  await assert.rejects(f.manager.status({ accountRef }), code('AUTH_FAILED'));
  assert.equal(f.readerClosed, point === 'readError' ? 1 : 0);
});

test('status rejects identity changes before and after the provider read', nativeLinux, async t => {
  const f = await fixture(t), { accountRef } = await f.add();
  f.readerPrincipal = 'foreign';
  await assert.rejects(f.manager.status({ accountRef }), code('PRINCIPAL_MISMATCH'));
  assert.equal(f.calls.filter(Array.isArray).some(call => call[0] === 'account/read'), false);
  f.verifyCount = 0; f.readerPrincipal = () => f.verifyCount === 1 ? 'principal-a' : 'foreign';
  await assert.rejects(f.manager.status({ accountRef }), code('PRINCIPAL_MISMATCH'));
  assert.equal(f.readerClosed, 2);
});

test('late status after removal is discarded by production L2 authority', nativeLinux, async t => {
  const f = await fixture(t), { accountRef } = await f.add();
  f.readWait = deferred(); f.readEntered = deferred();
  const reading = f.manager.status({ accountRef });
  const result = assert.rejects(reading, error => ['REVOKED', 'VAULT_UNAVAILABLE'].includes(error.code));
  try { await f.readEntered.promise; await f.manager.remove({ accountRef }); } finally { f.readWait.resolve(); }
  await result; assert.equal(f.readerClosed, 1);
});

test('L2 locked vault stops provider status before opening an authenticated reader', nativeLinux, async t => {
  const f = await fixture(t), { accountRef } = await f.add(); f.vault.state = 'locked';
  await assert.rejects(f.manager.status({ accountRef }), code('VAULT_UNAVAILABLE'));
  assert.equal(f.calls.includes('open'), false);
});

test('activation is single-use and a delayed saved callback cannot enroll', nativeLinux, async t => {
  const f = await fixture(t); let saved;
  f.activateBehavior = async run => { saved = run; };
  await assert.rejects(f.add(), code('AUTH_FAILED'));
  await assert.rejects(saved(), code('REQUEST_CONFLICT'));
  assert.equal((await f.registry.snapshot()).accounts.length, 0);
  f.activateBehavior = async run => { await run(); await run(); };
  await assert.rejects(f.add(), code('OUTCOME_UNKNOWN'));
  assert.equal((await f.registry.snapshot()).accounts.length, 1);
});

test('strict management input rejects raw secrets, omitted selection and wrong-kind records', nativeLinux, async t => {
  const f = await fixture(t);
  await assert.rejects(f.manager.add({ label: 'No', token: marker }), code('REQUEST_INVALID'));
  for (const input of [{}, { accountRef: '' }, { accountRef: 'a', proof: marker }]) {
    await assert.rejects(f.manager.authenticate(input), code('REQUEST_INVALID'));
    await assert.rejects(f.manager.status(input), code('REQUEST_INVALID'));
  }
  const row = await f.registry.registerMetadata({ principalRef: 'github-principal', kind: 'github', label: 'GitHub' });
  await assert.rejects(f.manager.authenticate({ accountRef: row.accountRef }), code('ACCOUNT_UNAVAILABLE'));
  await assert.rejects(f.manager.remove({ accountRef: row.accountRef }), code('ACCOUNT_UNAVAILABLE'));
  assert.equal(f.calls.includes('begin'), false);
});

test('pre-aborted login neither begins nor produces an unhandled rejection', nativeLinux, async t => {
  const f = await fixture(t), controller = new AbortController(); controller.abort();
  await assert.rejects(f.manager.add({ label: 'Cancelled' }, controller.signal), code('AUTH_CANCELLED'));
  assert.equal(f.calls.includes('begin'), false);
});

test('two overlapping distinct principals activate independent L2 slots', nativeLinux, async t => {
  const f = await fixture(t); f.wait = deferred();
  const first = f.add('A'); let second;
  try {
    await f.beginEntered.promise; f.principal = 'principal-b';
    second = f.add('B');
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(f.contexts.length, 2, 'both login flows reached the held callback');
    assert.notEqual(f.contexts[0].nonce, f.contexts[1].nonce);
  } finally { f.wait.resolve(); }
  const [a, b] = await Promise.all([first, second]);
  const state = await f.vault.read();
  assert.equal(state.controls[a.accountRef].principalRef, 'principal-a');
  assert.equal(state.controls[b.accountRef].principalRef, 'principal-b');
  assert.notEqual(state.controls[a.accountRef].slotRef, state.controls[b.accountRef].slotRef);
  assert.equal((await f.manager.status({ accountRef: a.accountRef })).plan, 'plus');
  assert.equal((await f.manager.status({ accountRef: b.accountRef })).plan, 'plus');
});

for (const gate of ['authorization', 'admission']) test(`${gate} is rechecked after login before activation`, nativeLinux, async t => {
  const f = await fixture(t); f.wait = deferred();
  const pending = f.add();
  const result = assert.rejects(pending, code(gate === 'authorization' ? 'CALLER_DENIED' : 'ISOLATION_UNPROVEN'));
  try {
    await f.beginEntered.promise;
    if (gate === 'authorization') f.authorized = false; else f.admitted = false;
  } finally { f.wait.resolve(); }
  await result;
  assert.equal(f.calls.includes('activate'), false);
  assert.equal((await f.registry.snapshot()).accounts.length, 0);
});

test('failed staging preserves the prior valid binding and sanitizes the native error', nativeLinux, async t => {
  const f = await fixture(t), { accountRef } = await f.add(), old = (await f.vault.read()).controls[accountRef];
  f.vault.fault = 'stage-before';
  await assert.rejects(f.manager.authenticate({ accountRef }), code('VAULT_UNAVAILABLE'));
  f.vault.fault = null;
  assert.deepEqual((await f.vault.read()).controls[accountRef], old);
});

test('cancellation after activation dispatch finishes the durable lifecycle decision', nativeLinux, async t => {
  const f = await fixture(t), controller = new AbortController();
  f.vault.stageGate = async () => { controller.abort(); };
  const outcome = await f.manager.add({ label: 'Committed' }, controller.signal);
  assert.equal(outcome.local, 'active'); assert.equal(outcome.reconciliation, 'complete');
  assert.equal(f.closed, 1);
});

test('refresh cannot sign in again after logout or reauthentication-required metadata', nativeLinux, async t => {
  const f = await fixture(t), { accountRef } = await f.add();
  await f.manager.logout({ accountRef });
  const before = f.contexts.length;
  await assert.rejects(f.manager.refresh({ accountRef }), code('REVOKED'));
  assert.equal(f.contexts.length, before, 'no provider refresh after logout');
  const row = (await f.registry.snapshot()).accounts[0];
  await f.registry.mirrorLifecycle({ accountRef: row.accountRef, principalRef: row.principalRef, kind: row.kind,
    status: 'reauthentication-required', credentialGeneration: row.credentialGeneration, sessionEpoch: row.sessionEpoch });
  await assert.rejects(f.manager.refresh({ accountRef }), code('REVOKED'));
  assert.equal(f.contexts.length, before);
});

test('logout while a second refresh waits prevents its provider dispatch', nativeLinux, async t => {
  const f = await fixture(t), { accountRef } = await f.add(); f.wait = deferred();
  const first = f.manager.refresh({ accountRef });
  const rejectedFirst = assert.rejects(first, error => ['REVOKED', 'CREDENTIAL_STALE'].includes(error.code));
  let rejectedSecond;
  try {
    await f.refreshEntered.promise;
    rejectedSecond = assert.rejects(f.newManager().refresh({ accountRef }), code('REVOKED'));
    await f.manager.logout({ accountRef });
  } finally { f.wait.resolve(); }
  await Promise.all([rejectedFirst, rejectedSecond]);
  assert.equal(f.contexts.filter(x => x.mode === 'refresh').length, 1);
  assert.equal((await f.vault.read()).controls[accountRef].status, 'signed-out');
});

test('logout while the activation adapter waits prevents refresh callback dispatch', nativeLinux, async t => {
  const f = await fixture(t), { accountRef } = await f.add(), held = deferred(), entered = deferred();
  f.activateBehavior = async run => { entered.resolve(); await held.promise; await run(); };
  const operation = f.manager.refresh({ accountRef });
  const rejected = assert.rejects(operation, error => ['REVOKED', 'CREDENTIAL_STALE', 'BINDING_INVALID'].includes(error.code));
  try { await entered.promise; await f.manager.logout({ accountRef }); } finally { held.resolve(); }
  await rejected;
  assert.equal((await f.vault.read()).controls[accountRef].status, 'signed-out');
});

test('logout during refresh staging wins its protected CAS and cannot be undone', nativeLinux, async t => {
  const f = await fixture(t), { accountRef } = await f.add(), held = deferred(), entered = deferred();
  f.vault.stageGate = async () => { entered.resolve(); await held.promise; };
  const operation = f.manager.refresh({ accountRef });
  const rejected = assert.rejects(operation, code('REQUEST_CONFLICT'));
  try { await entered.promise; await f.manager.logout({ accountRef }); } finally { held.resolve(); }
  await rejected;
  assert.equal((await f.vault.read()).controls[accountRef].status, 'signed-out');
});

test('candidate expiry after delayed authorization prevents enrollment', nativeLinux, async t => {
  const f = await fixture(t);
  f.change = value => ({ ...value, expiresAt: Date.now() + 25 });
  let authorizations = 0;
  f.authorizeHook = async operation => {
    if (operation === 'add' && ++authorizations === 2) await new Promise(resolve => setTimeout(resolve, 70));
  };
  await assert.rejects(f.add(), code('AUTH_EXPIRED'));
  assert.equal((await f.registry.snapshot()).accounts.length, 0);
});

for (const action of ['expiry', 'timeout', 'cancel']) test(`delayed activation callback respects ${action} before L2 dispatch`, nativeLinux, async t => {
  const f = await fixture(t, action === 'timeout' ? 100 : 1000), held = deferred(), entered = deferred();
  const controller = new AbortController();
  if (action === 'expiry') f.change = value => ({ ...value, expiresAt: Date.now() + 500 });
  f.activateBehavior = async run => { entered.resolve(); await held.promise; await run(); };
  const operation = f.manager.add({ label: 'Delayed' }, controller.signal);
  const rejected = assert.rejects(operation, code(action === 'expiry' ? 'AUTH_EXPIRED' : action === 'timeout' ? 'AUTH_TIMEOUT' : 'AUTH_CANCELLED'));
  try {
    await entered.promise;
    if (action === 'cancel') controller.abort();
    else await new Promise(resolve => setTimeout(resolve, action === 'expiry' ? 600 : 125));
  } finally { held.resolve(); }
  await rejected;
  await new Promise(resolve => setImmediate(resolve));
  assert.equal((await f.registry.snapshot()).accounts.length, 0);
});

test('status rechecks operator authorization after a delayed provider read', nativeLinux, async t => {
  const f = await fixture(t), { accountRef } = await f.add(); f.readWait = deferred(); f.readEntered = deferred();
  const operation = f.manager.status({ accountRef });
  const rejected = assert.rejects(operation, code('CALLER_DENIED'));
  try { await f.readEntered.promise; f.authorized = false; } finally { f.readWait.resolve(); }
  await rejected;
  assert.equal(f.readerClosed, 1);
});

test('empty rate-limit objects count as observed while all missing values remain unknown', nativeLinux, async t => {
  const f = await fixture(t), { accountRef } = await f.add();
  f.accountResult = { account: { type: 'chatgpt' } }; f.limitsResult = { rateLimits: { primary: {}, secondary: {} } };
  const result = await f.manager.status({ accountRef });
  assert.equal(result.freshness, 'current'); assert.equal(result.plan, null);
  assert.deepEqual(result.primary, { usedPercent: null, windowDurationMins: null, resetsAt: null });
  assert.deepEqual(result.secondary, result.primary);
  f.accountResult = {}; f.limitsResult = {};
  const missing = await f.manager.status({ accountRef });
  assert.equal(missing.freshness, 'unknown'); assert.equal(missing.observedAt, null);
});

test('host observes an activation transaction even when the adapter fails to await its callback', nativeLinux, async t => {
  const f = await fixture(t);
  f.activateBehavior = async run => { void run(); };
  const outcome = await f.add();
  assert.equal(outcome.local, 'active');
  assert.equal((await f.vault.read()).controls[outcome.accountRef].status, 'active');
});
