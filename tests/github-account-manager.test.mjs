import assert from 'node:assert/strict';
import test from 'node:test';
import { AsyncLocalStorage } from 'node:async_hooks';
import { EventEmitter } from 'node:events';
import { mkdtemp, mkdir, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { openPrivateAccountRegistry, AccountStoreError } from '../src/cli/accounts/registry.ts';
import { createGitHubAccountManager, startGitHubReminderScheduler } from '../src/cli/accounts/github.ts';
import { createHostGitHubProvider, readGitHubTokenFromTty } from '../src/cli/accounts/github-input.ts';
import { SyntheticLifecycleVault } from './fixtures/account-management/lifecycle-vault.mjs';

const linux = { skip: process.platform !== 'linux', timeout: 15000 };
const marker = 'SYNTHETIC_GITHUB_PRIVATE_MARKER';
const code = expected => error => error.code === expected && error.message === expected && !String(error.stack).includes(marker);
const origin = Date.UTC(2026, 11, 26), day = 86400000;
function deferred() { let resolve; const promise = new Promise(r => { resolve = r; }); return { promise, resolve }; }
async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'github-account-manager-'));
  await mkdir(join(root, 'workspace'));
  const registry = await openPrivateAccountRegistry({ directory: join(root, 'registry'), workspaceRoots: [join(root, 'workspace')], sharedHomes: [] });
  const vault = await new SyntheticLifecycleVault(join(root, 'vault', 'state.json')).initialize((await registry.snapshot()).installationRef);
  const candidate = new AsyncLocalStorage();
  const f = { root, registry, vault, clock: origin, actor: 1, authorized: true, admitted: true, expiration: origin + 30 * day,
    buffers: [], requests: [], calls: [], ownerByRepo: { 101: 11, 102: 11, 201: 22 }, readCount: 0, closed: 0 };
  const realStage = vault.stage.bind(vault);
  vault.stage = async input => {
    const active = candidate.getStore();
    assert.ok(active && active.principalRef === input.principalRef, 'L2 stage consumes the bound candidate only');
    assert.ok(active.token.some(byte => byte !== 0), 'candidate remains live through protected staging');
    const slot = await realStage(input);
    await vault.locked(async () => { const state = await vault.read(); state.slots[slot].githubProfile = structuredClone(active.profile); await vault.write(state); });
    return slot;
  };
  const native = {
    async assertAdmitted() { if (!f.admitted) throw Error(marker); },
    async withCandidate(principalRef, profile, token, operation) {
      f.calls.push('activate');
      const run = () => candidate.run({ principalRef, profile, token }, operation);
      return f.activate ? f.activate(run) : run();
    },
    async profile(account) {
      if (f.profileHook) await f.profileHook(account);
      const state = await vault.read(), control = state.controls[account.accountRef];
      const result = { accountRef: account.accountRef, principalRef: account.principalRef,
        credentialGeneration: control.credentialGeneration, sessionEpoch: control.sessionEpoch,
        profile: state.slots[control.slotRef]?.githubProfile };
      return f.changeProfile ? f.changeProfile(result) : result;
    },
  };
  const providerOptions = { native, now: () => f.clock,
    async readSecret(signal) { f.readCount++; if (f.inputHook) await f.inputHook(signal); const bytes = Uint8Array.from(Buffer.from(marker)); f.buffers.push(bytes); return bytes; },
    async locateRepository(repositoryId) { return { owner: 'owner-' + f.ownerByRepo[repositoryId], repository: 'repository-' + repositoryId }; },
    async request(url, options) {
      f.requests.push({ url, method: options.method, redirect: options.redirect, credentials: options.credentials });
      assert.equal(options.headers.Authorization, 'Bearer ' + marker);
      if (f.networkHook) await f.networkHook(url, options);
      if (f.networkError) throw Error(marker);
      const repositoryId = /repository-([0-9]+)$/.exec(url)?.[1];
      const value = url.endsWith('/user') ? { id: f.actor, token: marker, email: marker } :
        { id: Number(repositoryId), owner: { id: f.ownerByRepo[repositoryId] }, raw: marker };
      const headers = f.expiration === null ? {} : { 'GitHub-Authentication-Token-Expiration': typeof f.expiration === 'string' ? f.expiration : new Date(f.expiration).toISOString() };
      return new Response(JSON.stringify(f.changeResponse ? f.changeResponse(value, url) : value), { status: f.responseStatus ?? 200, headers });
    },
  };
  f.provider = createHostGitHubProvider(providerOptions);
  const options = { registry, vault, brokerRef: 'broker-test', provider: f.provider, now: () => f.clock, inputTimeoutMs: 1000,
    async authorize(operation, accountRef) { f.calls.push(['authorize', operation, accountRef]); if (f.authorizeHook) await f.authorizeHook(operation, accountRef); if (!f.authorized) throw Error(marker); },
    sessions: { invalidate(accountRef) { f.calls.push(['invalidate', accountRef]); }, async close() { f.closed++; } },
  };
  f.manager = createGitHubAccountManager(options);
  f.newManager = changes => createGitHubAccountManager({ ...options, ...changes });
  f.add = (label = 'Connection A', ownerId = '11', repositoryIds = ['101', '102']) => f.manager.add({ label, ownerId, repositoryIds });
  f.replace = (accountRef, ownerId = '11', repositoryIds = ['101', '102']) => f.manager.replace({ accountRef, ownerId, repositoryIds });
  f.current = async accountRef => (await vault.read()).controls[accountRef];
  t.after(async () => { await registry.close(); await rm(root, { recursive: true, force: true }); });
  return f;
}

test('concrete trusted input verifies actor and selected repositories and stages an immutable protected profile', linux, async t => {
  const f = await fixture(t), outcome = await f.add();
  assert.equal(outcome.local, 'active'); assert.equal(outcome.reconciliation, 'complete');
  const status = await f.manager.status({ accountRef: outcome.accountRef });
  assert.deepEqual(status.profile, { host: 'github.com', actorId: '1', ownerId: '11', repositoryIds: ['101', '102'],
    expiresAt: origin + 30 * day, expirationSource: 'github-header', lastCheckedAt: origin });
  assert.equal(status.expired, false);
  assert.ok(f.requests.every(item => item.url.startsWith('https://api.github.com/') && item.method === 'GET' && item.redirect === 'error' && item.credentials === 'omit'));
  assert.ok(f.buffers.every(bytes => bytes.every(byte => byte === 0)), 'input buffers erased after successful activation');
  assert.equal(JSON.stringify(status).includes(marker), false);
  for (const name of ['registry.json', 'configured']) assert.equal((await readFile(join(f.root, 'registry', name), 'utf8')).includes(marker), false);
});

test('two actors and two owners remain distinct; one actor may enroll multiple independent named tokens', linux, async t => {
  const f = await fixture(t), first = await f.add();
  const second = await f.add('Second token', '22', ['201']);
  f.actor = 2; const third = await f.add('Another actor', '22', ['201']);
  const ids = await Promise.all([first, second, third].map(async row => (await f.current(row.accountRef)).principalRef));
  assert.equal(new Set(ids).size, 3);
  assert.equal((await f.manager.status({ accountRef: first.accountRef })).profile.actorId, '1');
  assert.equal((await f.manager.status({ accountRef: second.accountRef })).profile.ownerId, '22');
  assert.equal((await f.manager.status({ accountRef: third.accountRef })).profile.actorId, '2');
});

test('rename and explicit default preserve authority; local deletion tombstones without claiming provider revocation', linux, async t => {
  const f = await fixture(t), { accountRef } = await f.add(), before = await f.current(accountRef);
  assert.equal((await f.manager.list()).defaultAccountRef, null);
  await f.manager.rename({ accountRef, label: 'Work connection' }); await f.manager.setDefault({ accountRef });
  assert.deepEqual(await f.current(accountRef), before);
  assert.equal((await f.manager.list()).accounts[0].label, 'Work connection');
  const removed = await f.manager.remove({ accountRef });
  assert.equal(removed.local, 'forgotten'); assert.equal(removed.providerRevocation, 'not-requested');
  assert.equal(removed.revokeUrl, 'https://github.com/settings/personal-access-tokens');
  assert.deepEqual(await f.manager.list(), { accounts: [], defaultAccountRef: null });
  await assert.rejects(f.replace(accountRef), code('ACCOUNT_UNAVAILABLE'));
  assert.equal((await f.vault.read()).floors[accountRef].tombstoned, true);
});

test('rotation keeps connection and actor and can only narrow the pinned owner/repository subset', linux, async t => {
  const f = await fixture(t), { accountRef } = await f.add(), before = await f.current(accountRef);
  await f.replace(accountRef, '11', ['101']); const after = await f.current(accountRef);
  assert.equal(after.principalRef, before.principalRef); assert.ok(after.credentialGeneration > before.credentialGeneration);
  assert.deepEqual((await f.manager.status({ accountRef })).profile.repositoryIds, ['101']);
  const reads = f.readCount;
  await assert.rejects(f.replace(accountRef), code('SCOPE_MISMATCH'));
  await assert.rejects(f.replace(accountRef, '22', ['201']), code('SCOPE_MISMATCH'));
  assert.equal(f.readCount, reads, 'broadened replacement rejected before secret input');
  assert.deepEqual(await f.current(accountRef), after);
});

test('changed verified actor during rotation preserves the previous valid credential', linux, async t => {
  const f = await fixture(t), { accountRef } = await f.add(), before = await f.current(accountRef);
  f.actor = 2; await assert.rejects(f.replace(accountRef), code('PRINCIPAL_MISMATCH'));
  assert.deepEqual(await f.current(accountRef), before);
  assert.ok(f.buffers.every(bytes => bytes.every(byte => byte === 0)));
});

for (const fault of ['stage-before', 'verify', 'commit-before']) test(`failed rotation at ${fault} preserves the previous binding`, linux, async t => {
  const f = await fixture(t), { accountRef } = await f.add(), before = await f.current(accountRef);
  f.vault.fault = fault; await assert.rejects(f.replace(accountRef), code('VAULT_UNAVAILABLE')); f.vault.fault = null;
  assert.deepEqual(await f.current(accountRef), before);
  assert.equal((await f.manager.status({ accountRef })).profile.actorId, '1');
});

test('unknown expiry and malformed expiry remain unknown with no reminders', linux, async t => {
  const f = await fixture(t); f.expiration = null; const first = await f.add();
  f.expiration = 'not-a-date'; const second = await f.add('Malformed date');
  for (const result of [first, second]) {
    const status = await f.manager.status({ accountRef: result.accountRef });
    assert.equal(status.profile.expiresAt, null); assert.equal(status.profile.expirationSource, 'unknown'); assert.equal(status.expired, null);
  }
  assert.deepEqual(await f.manager.pollReminders(), { due: [], nextAt: null });
});

test('reminders persist and deduplicate 14/7/1/expiry across schedulers, restart and clock shifts', linux, async t => {
  const f = await fixture(t), { accountRef } = await f.add();
  assert.deepEqual(await f.manager.pollReminders(), { due: [], nextAt: origin + 16 * day });
  const seen = [];
  for (const elapsed of [16, 23, 29, 30]) {
    f.clock = origin + elapsed * day;
    const simultaneous = await Promise.all([f.manager.pollReminders(), f.newManager().pollReminders()]);
    seen.push(...simultaneous.flatMap(item => item.due));
  }
  assert.deepEqual(seen.map(item => item.days), [14, 7, 1, 0]);
  assert.ok(seen.every(item => item.accountRef === accountRef));
  f.clock = origin + 17 * day; assert.equal((await f.newManager().pollReminders()).due.length, 0);
  f.clock = origin + 40 * day; assert.equal((await f.manager.pollReminders()).due.length, 0);
  const claims = JSON.parse(await readFile(join(f.root, 'registry', 'github-reminders.json'), 'utf8'));
  assert.equal(claims.length, 4); assert.equal(JSON.stringify(claims).includes(marker), false);
  assert.equal((await f.manager.status({ accountRef })).expired, true);
});

test('forward clock skips produce each outstanding reminder once and rotation gets fresh generation claims', linux, async t => {
  const f = await fixture(t), { accountRef } = await f.add(); f.clock = origin + 40 * day;
  assert.deepEqual((await f.manager.pollReminders()).due.map(item => item.days), [14, 7, 1, 0]);
  f.expiration = origin + 45 * day; await f.replace(accountRef);
  assert.deepEqual((await f.manager.pollReminders()).due.map(item => item.days), [14, 7]);
  assert.equal((await f.manager.pollReminders()).due.length, 0);
});

for (const failure of ['unavailable', 'stale', 'denied']) test(`reminder poll isolates ${failure} connection between healthy connections without losing claimed alerts`, linux, async t => {
  const f = await fixture(t), first = await f.add(), middle = await f.add('Middle connection'), last = await f.add('Last connection');
  f.clock = origin + 16 * day;
  const reads = [];
  f.profileHook = account => { reads.push(account.accountRef); if (failure === 'unavailable' && account.accountRef === middle.accountRef) throw Error(marker); };
  f.changeProfile = result => failure === 'stale' && result.accountRef === middle.accountRef ? { ...result, credentialGeneration: result.credentialGeneration - 1 } : result;
  f.authorizeHook = (operation, accountRef) => { if (failure === 'denied' && operation === 'reminders' && accountRef === middle.accountRef) throw Error(marker); };
  const result = await f.manager.pollReminders();
  assert.deepEqual(result.due.map(item => [item.accountRef, item.days]), [[first.accountRef, 14], [last.accountRef, 14]]);
  assert.equal(result.nextAt, origin + 23 * day);
  assert.equal(JSON.stringify(result).includes(marker), false);
  if (failure === 'denied') assert.equal(reads.includes(middle.accountRef), false, 'denied connection is not inspected');
  assert.equal((await f.newManager().pollReminders()).due.length, 0, 'healthy alerts were returned and remain deduplicated');
  f.profileHook = null; f.changeProfile = null; f.authorizeHook = null;
  assert.deepEqual((await f.manager.pollReminders()).due.map(item => [item.accountRef, item.days]), [[middle.accountRef, 14]], 'failed connection can recover without losing its alert');
});

test('host scheduler starts, delivers sanitized reminders, reschedules and drains on stop', linux, async t => {
  const f = await fixture(t); await f.add(); f.clock = origin + 16 * day;
  const scheduled = deferred(), seen = [], timers = [], cleared = [];
  const scheduler = startGitHubReminderScheduler(f.manager, async value => { seen.push(value); throw Error(marker); }, {
    now: () => f.clock,
    setTimer(callback, delay) { const timer = { callback, delay }; timers.push(timer); scheduled.resolve(); return timer; },
    clearTimer(timer) { cleared.push(timer); },
  });
  try { await scheduled.promise; assert.equal(seen.length, 1); assert.equal(seen[0].days, 14); assert.equal(timers[0].delay, 60000); }
  finally { await scheduler.stop(); }
  assert.equal(cleared.length, 1); assert.equal(JSON.stringify(seen).includes(marker), false);
});

test('authorization and native admission fail before private input and arbitrary failures are sanitized', linux, async t => {
  const f = await fixture(t); f.authorized = false;
  await assert.rejects(f.add(), code('CALLER_DENIED')); f.authorized = true; f.admitted = false;
  await assert.rejects(f.add(), code('ISOLATION_UNPROVEN'));
  await assert.rejects(f.newManager({ provider: undefined }).add({ label: 'Disabled', ownerId: '11', repositoryIds: ['101'] }), code('ISOLATION_UNPROVEN'));
  assert.equal(f.readCount, 0); f.admitted = true; f.networkError = true;
  await assert.rejects(f.add(), code('AUTH_FAILED')); assert.ok(f.buffers[0].every(byte => byte === 0));
  f.networkError = false; f.inputHook = () => { throw new AccountStoreError(marker); };
  await assert.rejects(f.add(), code('AUTH_FAILED'));
});

test('tokens and caller-supplied proofs are rejected as management fields before authorization/input', linux, async t => {
  const f = await fixture(t), input = { label: 'Connection', ownerId: '11', repositoryIds: ['101'] };
  for (const extra of [{ token: marker }, { Authorization: marker }, { proofs: { brokerOnly: true } }, { host: 'other.invalid' }])
    await assert.rejects(f.manager.add({ ...input, ...extra }), code('REQUEST_INVALID'));
  assert.equal(f.readCount, 0); assert.equal(f.calls.length, 0);
});

test('repository identity and owner mismatch deny enrollment without publishing metadata', linux, async t => {
  const f = await fixture(t);
  await assert.rejects(f.add('Mixed owners', '11', ['101', '201']), code('SCOPE_MISMATCH'));
  f.changeResponse = (value, url) => url.endsWith('/user') ? value : { ...value, id: 999 };
  await assert.rejects(f.add(), code('SCOPE_MISMATCH'));
  assert.equal((await f.registry.snapshot()).accounts.length, 0);
});

test('expired token and malformed actor reject enrollment and wipe input', linux, async t => {
  const f = await fixture(t); f.expiration = origin;
  await assert.rejects(f.add(), code('AUTH_EXPIRED')); f.expiration = null; f.actor = '1';
  await assert.rejects(f.add(), code('AUTH_FAILED'));
  assert.equal((await f.registry.snapshot()).accounts.length, 0); assert.ok(f.buffers.every(bytes => bytes.every(byte => byte === 0)));
});

test('stale protected profile generation and secret-bearing profile fields are discarded', linux, async t => {
  const f = await fixture(t), { accountRef } = await f.add();
  f.changeProfile = result => ({ ...result, credentialGeneration: result.credentialGeneration - 1 });
  await assert.rejects(f.manager.status({ accountRef }), code('CREDENTIAL_STALE'));
  f.changeProfile = result => ({ ...result, profile: { ...result.profile, token: marker } });
  await assert.rejects(f.manager.status({ accountRef }), code('CREDENTIAL_STALE'));
});

test('held private profile read cannot return after local deletion and all held work settles', linux, async t => {
  const f = await fixture(t), { accountRef } = await f.add(), entered = deferred(), release = deferred();
  f.profileHook = async () => { entered.resolve(); await release.promise; };
  const pending = f.manager.status({ accountRef }); void pending.catch(() => {});
  try { await entered.promise; await f.manager.remove({ accountRef }); }
  finally { release.resolve(); await assert.rejects(pending); }
  assert.equal((await f.manager.list()).accounts.length, 0);
});

test('late private input after cancellation cannot activate and its returned buffer is wiped', linux, async t => {
  const f = await fixture(t), entered = deferred(), release = deferred(), abort = new AbortController();
  f.inputHook = async () => { entered.resolve(); await release.promise; };
  const pending = f.manager.add({ label: 'Cancelled', ownerId: '11', repositoryIds: ['101'] }, abort.signal); void pending.catch(() => {});
  try { await entered.promise; abort.abort(); await assert.rejects(pending, code('AUTH_CANCELLED')); }
  finally { release.resolve(); }
  // Allow the owned late begin cleanup to settle before the fixture closes.
  await new Promise(resolve => setImmediate(resolve));
  assert.equal((await f.registry.snapshot()).accounts.length, 0); assert.equal(f.calls.includes('activate'), false);
  assert.ok(f.buffers.every(bytes => bytes.every(byte => byte === 0)));
});

test('TTY input refuses pipes and shared/raw, initially flowing or encoded terminals without reading token bytes', async () => {
  const inputDescriptor = Object.getOwnPropertyDescriptor(process, 'stdin');
  let touched = false;
  const base = { isTTY: true, isRaw: false, listenerCount: () => 0, readableEncoding: null, readableFlowing: null,
    setRawMode() { touched = true; }, resume() { touched = true; } };
  try {
    for (const input of [{ ...base, isTTY: false }, { ...base, isRaw: true }, { ...base, listenerCount: event => event === 'data' ? 1 : 0 },
      { ...base, listenerCount: event => event === 'readable' ? 1 : 0 }, { ...base, readableFlowing: true }, { ...base, readableEncoding: 'utf8' }]) {
      Object.defineProperty(process, 'stdin', { configurable: true, value: input });
      await assert.rejects(readGitHubTokenFromTty(new AbortController().signal), code('INPUT_UNAVAILABLE'));
    }
    assert.equal(touched, false, 'denied terminal remains untouched');
  } finally { Object.defineProperty(process, 'stdin', inputDescriptor); }
});

test('TTY adapter never echoes token, restores terminal, handles backspace and clears owned input chunks', async () => {
  const inputDescriptor = Object.getOwnPropertyDescriptor(process, 'stdin'), outputDescriptor = Object.getOwnPropertyDescriptor(process, 'stderr');
  const input = new EventEmitter(), writes = [], modes = [], pauses = [], chunk = Buffer.from('SYNTHETICx\x7f_TOKEN\r');
  Object.assign(input, { isTTY: true, isRaw: false, readableEncoding: null, readableFlowing: null, isPaused: () => false,
    pause() { pauses.push(true); input.readableFlowing = false; }, setRawMode(value) { modes.push(value); },
    resume() { queueMicrotask(() => input.emit('data', chunk)); } });
  try {
    Object.defineProperty(process, 'stdin', { configurable: true, value: input });
    Object.defineProperty(process, 'stderr', { configurable: true, value: { isTTY: true, write(value) { writes.push(value); } } });
    const result = await readGitHubTokenFromTty(new AbortController().signal);
    assert.equal(Buffer.from(result).toString(), 'SYNTHETIC_TOKEN'); assert.deepEqual(modes, [true, false]);
    assert.equal(writes.join(''), 'GitHub token (hidden): \n'); assert.ok(chunk.every(byte => byte === 0));
    assert.equal(pauses.length, 1); assert.equal(input.readableFlowing, false, 'initially null flow is paused on cleanup');
    result.fill(0); assert.equal(input.listenerCount('data'), 0);
  } finally { Object.defineProperty(process, 'stdin', inputDescriptor); Object.defineProperty(process, 'stderr', outputDescriptor); }
});

test('TTY adapter pauses initially paused input after cancellation and removes every owned listener', async () => {
  const inputDescriptor = Object.getOwnPropertyDescriptor(process, 'stdin'), outputDescriptor = Object.getOwnPropertyDescriptor(process, 'stderr');
  const input = new EventEmitter(), abort = new AbortController(), modes = [], pauses = [], writes = [];
  Object.assign(input, { isTTY: true, isRaw: false, readableEncoding: null, readableFlowing: false,
    pause() { pauses.push(true); }, setRawMode(value) { modes.push(value); }, resume() { queueMicrotask(() => abort.abort()); } });
  try {
    Object.defineProperty(process, 'stdin', { configurable: true, value: input });
    Object.defineProperty(process, 'stderr', { configurable: true, value: { isTTY: true, write(value) { writes.push(value); } } });
    await assert.rejects(readGitHubTokenFromTty(abort.signal), code('AUTH_CANCELLED'));
    assert.deepEqual(modes, [true, false]); assert.equal(pauses.length, 1);
    assert.equal(input.listenerCount('data') + input.listenerCount('error') + input.listenerCount('end'), 0);
    assert.equal(writes.join(''), 'GitHub token (hidden): \n');
  } finally { Object.defineProperty(process, 'stdin', inputDescriptor); Object.defineProperty(process, 'stderr', outputDescriptor); }
});
