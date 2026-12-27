import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { authorize, errorEnvelope, negotiate, recordedRequest, restoreSession, revoke, selectAtCreation }
  from './fixtures/account-management/binding-model.mjs';

const fixture = JSON.parse(await readFile(new URL('./fixtures/account-management/binding-v1.json', import.meta.url), 'utf8'));
const fresh = () => {
  const state = structuredClone(fixture);
  state.negotiated = negotiate(state.hello, state.host);
  return state;
};
const decision = state => authorize(state.request, state.channel, state.host, state.negotiated);
const selection = (request, changes = {}, accounts = fixture.accounts) =>
  selectAtCreation(request, { ...fixture.installation, ...changes }, accounts);
const legacy = { state: 'unconfigured', interfaceAvailable: false, managedMarker: false };

test('new consumers negotiate v1 without granting authority through hello', () => {
  const { host, hello } = fresh();
  assert.equal(fixture.status, 'requirements-model-only');
  assert.deepEqual(negotiate(hello, host), { version: 1,
    capabilities: ['account-management-v1', 'binding-v1', 'github-scoped-v1'],
    installationRef: host.installationRef, runtimeRef: host.runtimeRef });
  assert.equal(decision(fresh()).code, 'ALLOW_MODEL_ONLY');
});

test('new sender interoperates with v1 and ignores unknown optional capabilities', () => {
  const { host, hello } = fresh();
  hello.versions = [2, 1]; hello.optionalCapabilities.push('future-optional-v2');
  const result = negotiate(hello, host);
  assert.equal(result.version, 1);
  assert.ok(!result.capabilities.includes('future-optional-v2'));
});

for (const [name, change, expected] of [
  ['old host missing interface', s => { s.host.interfaceAvailable = false; }, 'MANAGED_UNSUPPORTED'],
  ['no common version', s => { s.hello.versions = [2]; }, 'VERSION_UNSUPPORTED'],
  ['unknown required capability', s => { s.hello.requiredCapabilities.push('future-required-v2'); }, 'CAPABILITY_UNSUPPORTED'],
  ['missing mandatory binding capability', s => { s.host.capabilities = ['github-scoped-v1']; }, 'CAPABILITY_UNSUPPORTED'],
  ['unknown hello authority field', s => { s.hello.callerRef = 'caller-synthetic-a'; }, 'REQUEST_INVALID'],
  ['duplicate version', s => { s.hello.versions = [1, 1]; }, 'REQUEST_INVALID'],
  ['empty version list', s => { s.hello.versions = []; }, 'REQUEST_INVALID'],
  ['non-integer version', s => { s.hello.versions = [1.5]; }, 'REQUEST_INVALID'],
  ['string version', s => { s.hello.versions = ['1']; }, 'REQUEST_INVALID'],
  ['duplicate capability', s => { s.hello.requiredCapabilities = ['binding-v1', 'binding-v1']; }, 'REQUEST_INVALID'],
]) test(`negotiation rejects ${name}`, () => {
  const state = fresh(); change(state);
  assert.equal(negotiate(state.hello, state.host).code, expected);
});

test('optional capability absence leaves baseline binding validation available', () => {
  const state = fresh(); state.host.capabilities = ['binding-v1'];
  state.negotiated = negotiate(state.hello, state.host);
  assert.equal(decision(state).code, 'CAPABILITY_UNSUPPORTED');
  state.request.method = 'binding.validate'; state.request.params = { binding: state.request.params.binding };
  assert.equal(decision(state).code, 'ALLOW_MODEL_ONLY');
});

test('only genuinely unconfigured omitted selection reaches legacy mode', () => {
  assert.deepEqual(selection({}, legacy), { mode: 'legacy' });
  assert.equal(selection({}, { ...legacy, managedMarker: true }).code, 'DOWNGRADE_DENIED');
  assert.equal(selection({ managedRequired: true }, legacy).code, 'DOWNGRADE_DENIED');
  assert.equal(selection({}, { state: 'unavailable' }).code, 'VAULT_UNAVAILABLE');
  assert.equal(selection({}, { state: 'unknown' }).code, 'DOWNGRADE_DENIED');
  assert.equal(selection({}, { interfaceAvailable: false }).code, 'MANAGED_UNSUPPORTED');
  assert.equal(selection({}, { defaultAccountRef: null }).code, 'ACCOUNT_REQUIRED');
  assert.equal(selection({ selection: { accountRef: 'account-synthetic-a' } }, legacy).code, 'ACCOUNT_UNAVAILABLE');
});

for (const value of [null, '', [], {}, { accountRef: '' }, { accountRef: null },
  { accountRef: 7 }, { accountRef: '../synthetic' }, { accountRef: 'account-synthetic-a', callerRef: 'forged' }]) {
  test(`invalid present selection never becomes omission: ${JSON.stringify(value)}`, () => {
    assert.equal(selection({ selection: value }).code, 'SELECTION_INVALID');
    assert.equal(selection({ selection: value }, legacy).code, 'SELECTION_INVALID');
  });
}

test('explicit unknown, removed, unauthorized and wrong-kind selections cannot use a default', () => {
  assert.equal(selection({ selection: { accountRef: 'account-synthetic-unknown' } }).code, 'ACCOUNT_UNAVAILABLE');
  assert.equal(selection({ selection: { accountRef: 'account-synthetic-codex' } }).code, 'ACCOUNT_UNAVAILABLE');
  for (const field of ['active', 'authorized']) {
    const accounts = structuredClone(fixture.accounts); accounts[0][field] = false;
    assert.equal(selection({ selection: { accountRef: accounts[0].accountRef } }, {}, accounts).code, 'ACCOUNT_UNAVAILABLE');
  }
});

test('creation resolves default once; explicit choice and durable resume ignore later defaults', () => {
  const omitted = selection({});
  const explicit = selection({ selection: { accountRef: 'account-synthetic-b' } });
  assert.equal(omitted.accountRef, 'account-synthetic-a');
  assert.equal(explicit.accountRef, 'account-synthetic-b');
  const session = { mode: 'managed', binding: fixture.request.params.binding };
  const restored = restoreSession(session, { ...fixture.installation, defaultAccountRef: 'account-synthetic-b' });
  assert.deepEqual(restored.binding, session.binding);
  assert.equal(restored.binding.accountRef, omitted.accountRef);
});

test('old/new compatibility rejects managed markers and persisted sessions during downgrade', () => {
  const managed = { mode: 'managed', binding: fixture.request.params.binding };
  assert.equal(restoreSession(managed, legacy).code, 'MANAGED_UNSUPPORTED');
  assert.equal(restoreSession(managed, { ...legacy, interfaceAvailable: true }).code, 'DOWNGRADE_DENIED');
  assert.deepEqual(restoreSession({ mode: 'legacy' }, legacy), { mode: 'legacy' });
  assert.equal(restoreSession({ mode: 'legacy' }, fixture.installation).code, 'DOWNGRADE_DENIED');
  assert.equal(restoreSession({ mode: 'legacy' }, { ...legacy, managedMarker: true }).code, 'DOWNGRADE_DENIED');
});

test('malformed persisted modes cannot disguise managed snapshots as legacy', () => {
  for (const session of [null, {}, { mode: 'unknown', binding: fixture.request.params.binding },
    { mode: 'legacy', binding: fixture.request.params.binding }]) {
    assert.equal(restoreSession(session, legacy).code, 'REQUEST_INVALID');
  }
});

for (const fixtureCase of fixture.denials) test(`authorization denies ${fixtureCase.name}`, () => {
  const state = fresh(); let target = state[fixtureCase.target];
  for (const key of fixtureCase.path.slice(0, -1)) target = target[key];
  target[fixtureCase.path.at(-1)] = fixtureCase.value;
  assert.equal(decision(state).code, fixtureCase.code);
});

for (const field of Object.keys(fixture.request.params.binding)) {
  test(`forged or omitted binding ${field} cannot acquire another grant`, () => {
    const forged = fresh();
    forged.request.params.binding[field] = typeof forged.request.params.binding[field] === 'number'
      ? forged.request.params.binding[field] + 1 : 'synthetic-foreign';
    assert.equal(decision(forged).code, 'BINDING_INVALID');
    const omitted = fresh(); delete omitted.request.params.binding[field];
    assert.equal(decision(omitted).code, 'REQUEST_INVALID');
  });
}

test('unsafe counters, authority fields, raw input and unknown message fields fail strict schema', () => {
  for (const field of ['sessionEpoch', 'credentialGeneration', 'scopeRevision']) {
    for (const value of [0, -1, 1.5, '3', null, Number.MAX_SAFE_INTEGER + 1]) {
      const state = fresh(); state.request.params.binding[field] = value;
      assert.equal(decision(state).code, 'REQUEST_INVALID');
    }
  }
  for (const mutate of [s => { s.request.callerRef = s.channel.callerRef; },
    s => { s.request.params.principalVerified = true; },
    s => { s.request.params.credentialMaterial = 'SYNTHETIC_SECRET_MARKER'; },
    s => { s.request.params.resource.url = 'https://synthetic.invalid'; },
    s => { s.request.params.binding.extensions = {}; }]) {
    const state = fresh(); mutate(state);
    assert.deepEqual(decision(state), { code: 'REQUEST_INVALID' });
    assert.ok(!JSON.stringify(decision(state)).includes('SYNTHETIC_SECRET_MARKER'));
  }
});

test('channel role separates management from runtime even with a valid binding', () => {
  const state = fresh(); state.request.api = 'management'; state.request.method = 'account.rename';
  state.request.params = { accountRef: 'account-synthetic-a', label: 'Synthetic renamed account' };
  assert.equal(decision(state).code, 'CALLER_DENIED');
  state.channel.role = 'management';
  assert.equal(decision(state).code, 'ALLOW_MODEL_ONLY');
  for (const change of [s => { s.channel.recentlyVerified = false; },
    s => { s.channel.callerRef = 'caller-synthetic-foreign'; },
    s => { s.channel.current = false; }]) {
    const denied = structuredClone(state); change(denied);
    assert.equal(decision(denied).code, 'CALLER_DENIED');
  }
  state.request.params.token = 'SYNTHETIC_SECRET_MARKER';
  assert.deepEqual(decision(state), { code: 'REQUEST_INVALID' });
});

test('negotiation is invalidated on host restart, protocol loss or capability loss', () => {
  const restarted = fresh(); restarted.host.runtimeRef = 'runtime-synthetic-restarted';
  assert.equal(decision(restarted).code, 'MANAGED_UNSUPPORTED');
  const protocolLost = fresh(); protocolLost.host.versions = [2];
  assert.equal(decision(protocolLost).code, 'VERSION_UNSUPPORTED');
  const capabilityLost = fresh(); capabilityLost.host.capabilities = ['binding-v1'];
  assert.equal(decision(capabilityLost).code, 'CAPABILITY_UNSUPPORTED');
  const disconnected = fresh(); disconnected.negotiated = null;
  assert.equal(decision(disconnected).code, 'MANAGED_UNSUPPORTED');
});

test('writes need independent current consent; read authority never implies write authority', () => {
  const state = fresh(); state.request.params.operation = 'github.issue.comment';
  assert.equal(decision(state).code, 'ALLOW_MODEL_ONLY');
  state.host.writeConsents[0].active = false;
  assert.equal(decision(state).code, 'OPERATION_DENIED');
  state.request.params.operation = 'github.issue.read';
  assert.equal(decision(state).code, 'ALLOW_MODEL_ONLY');
});

test('current registry account must match the pinned account for invocation and validation', () => {
  for (const method of ['github.invoke', 'binding.validate']) {
    const state = fresh();
    state.host.account.accountRef = 'account-synthetic-b';
    state.request.method = method;
    if (method === 'binding.validate') state.request.params = { binding: state.request.params.binding };
    // Keep principal and generation unchanged: another token for the same actor
    // is still a different registry account with its own grants and lifecycle.
    assert.equal(decision(state).code, 'BINDING_INVALID', method);
  }
});

test('an otherwise eligible second write target needs its own matching consent', () => {
  const state = fresh();
  state.request.params.operation = 'github.issue.comment';
  state.request.params.resource.targetRef = 'issue-synthetic-43';
  state.host.operations.push({ ...state.host.operations[1], targetRef: 'issue-synthetic-43' });
  assert.equal(decision(state).code, 'OPERATION_DENIED');
  state.host.writeConsents.push({ ...state.host.writeConsents[0], targetRef: 'issue-synthetic-43' });
  assert.equal(decision(state).code, 'ALLOW_MODEL_ONLY');
});

test('write consent is bound to the operation, repository, request and current grant context', () => {
  for (const [field, value] of [['operation', 'github.issue.close'],
    ['repositoryRef', 'repository-synthetic-b']]) {
    const state = fresh(); state.request.params.operation = 'github.issue.comment';
    const permitted = { ...state.host.operations[1] };
    if (field === 'operation') {
      permitted.name = value; state.request.params.operation = value;
    } else {
      permitted.repositoryRef = value; state.request.params.resource.repositoryRef = value;
    }
    state.host.operations.push(permitted);
    assert.equal(decision(state).code, 'OPERATION_DENIED', field);
    state.host.writeConsents.push({ ...state.host.writeConsents[0], [field]: value });
    assert.equal(decision(state).code, 'ALLOW_MODEL_ONLY', field);
  }
  for (const [field, value] of [['callerRef', 'caller-synthetic-b'], ['bindingRef', 'binding-synthetic-b'],
    ['requestId', 'request-synthetic-2'], ['sessionEpoch', 4], ['credentialGeneration', 6], ['scopeRevision', 3]]) {
    const state = fresh(); state.request.params.operation = 'github.issue.comment';
    state.host.writeConsents[0][field] = value;
    assert.equal(decision(state).code, 'OPERATION_DENIED', field);
  }
  const missing = fresh(); missing.request.params.operation = 'github.issue.comment';
  delete missing.host.writeConsents;
  assert.equal(decision(missing).code, 'OPERATION_DENIED');
});

test('every unknown native proof prevents managed operation despite a valid message', () => {
  for (const proof of ['filesystem', 'process', 'vault', 'ipc', 'tools']) {
    const state = fresh(); state.host.isolation[proof] = 'unknown';
    assert.equal(decision(state).code, 'ISOLATION_UNPROVEN');
  }
});

test('revocation survives restoration of stale metadata without lowering protected fences', () => {
  const state = fresh(); state.host = revoke(state.host);
  assert.equal(decision(state).code, 'REVOKED');
  state.host.account = structuredClone(fixture.host.account);
  state.host.grant = structuredClone(fixture.host.grant);
  state.host.session = structuredClone(fixture.host.session);
  assert.equal(decision(state).code, 'REVOKED');
});

test('missing protected revocation state cannot be treated as an older valid installation', () => {
  for (const field of ['minimumGeneration', 'minimumEpoch']) {
    const state = fresh(); delete state.host[field];
    assert.equal(decision(state).code, 'VAULT_UNAVAILABLE');
  }
});

test('re-revoking stale restored metadata advances the already higher protected fences', () => {
  const state = fresh(); state.host.minimumGeneration = 9; state.host.minimumEpoch = 8;
  const revoked = revoke(state.host);
  assert.equal(revoked.minimumGeneration, 10);
  assert.equal(revoked.minimumEpoch, 9);
  assert.equal(revoked.account.credentialGeneration, 10);
  assert.equal(revoked.session.sessionEpoch, 9);
  assert.equal(state.host.minimumGeneration, 9);
  // Restoring old rows again and repeating revocation cannot erase the fence.
  revoked.account = structuredClone(fixture.host.account);
  revoked.session = structuredClone(fixture.host.session);
  const repeated = revoke(revoked);
  assert.equal(repeated.minimumGeneration, 11);
  assert.equal(repeated.minimumEpoch, 10);
});

test('revocation refuses missing protected fences instead of inventing new floors', () => {
  for (const field of ['minimumGeneration', 'minimumEpoch']) {
    const state = fresh(); delete state.host[field];
    const original = structuredClone(state.host);
    assert.deepEqual(revoke(state.host), { code: 'VAULT_UNAVAILABLE' });
    assert.deepEqual(state.host, original);
  }
});

test('same-principal refresh requires a fresh grant; stale snapshots cannot regain access', () => {
  const state = fresh(); state.host.account.credentialGeneration += 1;
  assert.equal(decision(state).code, 'CREDENTIAL_STALE');
  state.host.grant.binding.credentialGeneration = state.host.account.credentialGeneration;
  state.host.grant.binding.bindingRef = 'binding-synthetic-refreshed';
  assert.equal(decision(state).code, 'BINDING_INVALID');
  state.request.params.binding = structuredClone(state.host.grant.binding);
  assert.equal(decision(state).code, 'ALLOW_MODEL_ONLY');
  state.host.livePrincipalRef = 'principal-synthetic-b';
  assert.equal(decision(state).code, 'PRINCIPAL_MISMATCH');
});

test('write replay returns recorded outcome or requires reconciliation without redispatch', () => {
  const state = fresh(); state.request.params.operation = 'github.issue.comment';
  state.host.replays = [recordedRequest(state.request, state.channel, 'completed')];
  assert.deepEqual(decision(state), { code: 'RECORDED_OUTCOME', outcome: 'synthetic-success' });
  state.host.replays[0].state = 'inFlight';
  assert.equal(decision(state).code, 'OUTCOME_UNKNOWN');
  state.host.replays[0].state = 'unknown';
  assert.equal(decision(state).code, 'OUTCOME_UNKNOWN');
  state.request.params.operation = 'github.issue.read';
  assert.equal(decision(state).code, 'REQUEST_CONFLICT');
});

test('idempotency ignores object key order but never bypasses current ownership checks', () => {
  const state = fresh(); state.host.replays = [recordedRequest(state.request, state.channel, 'completed')];
  state.request.params.resource = Object.fromEntries(Object.entries(state.request.params.resource).reverse());
  assert.equal(decision(state).code, 'RECORDED_OUTCOME');
  state.channel.current = false;
  assert.equal(decision(state).code, 'SESSION_STALE');
});

test('revocation cannot wrap exhausted counters into valid older authority', () => {
  for (const [owner, field] of [['account', 'credentialGeneration'], ['session', 'sessionEpoch'],
    [null, 'minimumGeneration'], [null, 'minimumEpoch']]) {
    const state = fresh(); const counters = owner ? state.host[owner] : state.host;
    counters[field] = Number.MAX_SAFE_INTEGER;
    assert.deepEqual(revoke(state.host), { code: 'STATE_EXHAUSTED' });
    assert.equal(counters[field], Number.MAX_SAFE_INTEGER);
  }
});

test('public errors are bounded enums and never echo provider text or malformed request IDs', () => {
  assert.deepEqual(errorEnvelope('VAULT_UNAVAILABLE', 'request-synthetic-1'),
    { requestId: 'request-synthetic-1', code: 'VAULT_UNAVAILABLE', recovery: 'wait-for-vault', retryable: true });
  assert.deepEqual(errorEnvelope('SYNTHETIC_SECRET_MARKER /private/path', '../SYNTHETIC_SECRET_MARKER'),
    { code: 'REQUEST_INVALID', recovery: 'correct-request', retryable: false });
  for (const code of ['BINDING_INVALID', 'PRINCIPAL_MISMATCH', 'OUTCOME_UNKNOWN']) {
    assert.equal(errorEnvelope(code, 'request-synthetic-1').retryable, false);
    assert.equal(JSON.stringify(errorEnvelope(code, 'request-synthetic-1')).includes('SYNTHETIC_SECRET_MARKER'), false);
  }
});
