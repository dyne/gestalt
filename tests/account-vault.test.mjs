import assert from 'node:assert/strict';
import test from 'node:test';
import { createAccountVaultReadiness } from '../src/cli/accounts/vault.ts';

const code = expected => error => error.code === expected && error.message === expected;
const request = { principalRef: 'principal-a' };
const ready = principalRef => ({ state: 'ready', brokerRef: 'broker-test', principalRef,
  slotRef: 'slot-' + principalRef, brokerOnly: true, principalIsolated: true });
function fixture(inspect) {
  const calls = [];
  const vault = createAccountVaultReadiness({ kind: 'secret-service', async inspect(principalRef) {
    calls.push(principalRef); return inspect(principalRef);
  } }, 'broker-test');
  return { vault, calls };
}

// These injected adapters are synthetic trusted-host observations, not native
// vault admission evidence. Requests themselves cannot supply any such facts.
for (const state of ['locked', 'missing', 'failed']) {
  test(`vault ${state} fails closed through the observed backend boundary`, async () => {
    const { vault, calls } = fixture(principalRef => ({ ...ready(principalRef), state }));
    assert.deepEqual(await vault.status(request), {
      backend: 'secret-service', available: false, state, code: 'VAULT_UNAVAILABLE',
    });
    await assert.rejects(vault.requireReady(request), code('VAULT_UNAVAILABLE'));
    assert.deepEqual(calls, ['principal-a', 'principal-a']);
  });
}

test('backend failure never forwards native service error text or synthetic secrets', async () => {
  const { vault } = fixture(() => { throw Error('SYNTHETIC_SECRET_MARKER /private/test-slot'); });
  assert.equal(JSON.stringify(await vault.status(request)).includes('SYNTHETIC_SECRET_MARKER'), false);
  await assert.rejects(vault.requireReady(request), code('VAULT_UNAVAILABLE'));
});

for (const [name, change] of [
  ['unproven native isolation', { state: 'unproven' }],
  ['foreign broker identity', { brokerRef: 'broker-foreign' }],
  ['no broker-only enforcement', { brokerOnly: false }],
  ['no per-principal isolation', { principalIsolated: false }],
  ['invalid protected slot', { slotRef: '/private/path' }],
]) {
  test(name + ' denies readiness', async () => {
    const { vault } = fixture(principalRef => ({ ...ready(principalRef), ...change }));
    await assert.rejects(vault.requireReady(request), code('ISOLATION_UNPROVEN'));
    assert.equal((await vault.status(request)).available, false);
  });
}

test('a different observed principal cannot satisfy the pinned principal', async () => {
  const { vault } = fixture(() => ready('principal-b'));
  await assert.rejects(vault.requireReady(request), code('PRINCIPAL_MISMATCH'));
});

test('two synthetically verified protected principals have distinct host-only slots', async () => {
  const { vault, calls } = fixture(ready);
  assert.deepEqual(await vault.requireReady({ principalRef: 'principal-a' }),
    { principalRef: 'principal-a', slotRef: 'slot-principal-a' });
  assert.deepEqual(await vault.requireReady({ principalRef: 'principal-b' }),
    { principalRef: 'principal-b', slotRef: 'slot-principal-b' });
  assert.deepEqual(await vault.status(request),
    { backend: 'secret-service', available: true, state: 'ready', code: null });
  assert.equal(calls.length, 3);
});

test('reused slots contradict isolation and fence both principals', async () => {
  const { vault } = fixture(principalRef => ({ ...ready(principalRef), slotRef: 'shared-slot' }));
  await vault.requireReady(request);
  await assert.rejects(vault.requireReady({ principalRef: 'principal-b' }), code('ISOLATION_UNPROVEN'));
  await assert.rejects(vault.requireReady(request), code('ISOLATION_UNPROVEN'));
});

test('a lock after a ready observation is rechecked and denied without cached availability', async () => {
  let state = 'ready';
  const { vault, calls } = fixture(principalRef => ({ ...ready(principalRef), state }));
  assert.equal((await vault.status(request)).available, true);
  state = 'locked';
  await assert.rejects(vault.requireReady(request), code('VAULT_UNAVAILABLE'));
  assert.equal(calls.length, 2);
});

test('malformed or overbroad backend observations never become readiness', async () => {
  for (const observation of [null, {}, { ...ready('principal-a'), token: 'SYNTHETIC_SECRET_MARKER' },
    { ...ready('principal-a'), brokerOnly: 'true' }, { ...ready('principal-a'), state: 'unknown' }]) {
    const { vault } = fixture(() => observation);
    const status = await vault.status(request);
    assert.equal(status.code, 'VAULT_UNAVAILABLE');
    assert.equal(JSON.stringify(status).includes('SYNTHETIC_SECRET_MARKER'), false);
  }
});

test('caller proofs, backend selection and secrets are rejected before probing the adapter', async () => {
  const { vault, calls } = fixture(ready);
  for (const input of [null, {}, { principalRef: '../path' },
    { ...request, proofs: { brokerOnly: true, principalIsolated: true } },
    { ...request, backend: 'keychain' }, { ...request, token: 'SYNTHETIC_SECRET_MARKER' }]) {
    await assert.rejects(vault.requireReady(input), code('REQUEST_INVALID'));
  }
  assert.deepEqual(calls, []);
});

test('native default stays unproven and cannot advertise a managed capability', async () => {
  const vault = createAccountVaultReadiness();
  const status = await vault.status(request);
  assert.equal(status.available, false);
  assert.equal(status.state, 'unproven');
  await assert.rejects(vault.requireReady(request), code('ISOLATION_UNPROVEN'));
});

test('mutable input cannot change the principal during an asynchronous backend probe', async () => {
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const { vault } = fixture(async principalRef => { await gate; return ready(principalRef); });
  const input = { principalRef: 'principal-a' };
  const result = vault.requireReady(input);
  try { input.principalRef = 'principal-b'; }
  finally { release(); }
  assert.deepEqual(await result, { principalRef: 'principal-a', slotRef: 'slot-principal-a' });
});
