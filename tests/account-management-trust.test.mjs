import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';

const matrix = JSON.parse(await readFile(new URL('./fixtures/account-management/trust-matrix.json', import.meta.url), 'utf8'));
const document = await readFile(new URL('../docs/account-management-trust.md', import.meta.url), 'utf8');

// Test-only specification model. Proofs come from trusted host observations,
// never from a model request, repository configuration or browser payload.
function decide(boundary, request, evidence) {
  if (!matrix.boundaries.some(item => item.id === boundary)) return 'BOUNDARY_UNKNOWN';
  if (request.responseFields?.some(field => field !== 'sanitizedStatus')) return 'DISCLOSURE_FORBIDDEN';
  if (evidence.currentCaller !== true) return 'CALLER_STALE';
  if (matrix.proofs.some(proof => evidence.proofs?.[proof] !== true)) return 'ISOLATION_UNPROVEN';
  if (evidence.scopeAuthorized !== true) return 'SCOPE_DENIED';
  return 'ALLOW_MODEL_ONLY';
}

function proven(overrides = {}) {
  return {
    currentCaller: true,
    scopeAuthorized: true,
    ...overrides,
    proofs: { ...Object.fromEntries(matrix.proofs.map(proof => [proof, true])), ...overrides.proofs },
  };
}

test('trust inventory covers every route with an enforcer, risk and documented row', () => {
  assert.equal(matrix.revision, 1);
  assert.equal(matrix.status, 'requirements-model-only');
  assert.deepEqual(matrix.boundaries.map(item => item.id),
    ['cli', 'relay', 'child', 'connector', 'host-runner', 'recovery', 'browser', 'vault']);
  assert.deepEqual(matrix.proofs, ['filesystem', 'process', 'vault', 'ipc', 'tools']);
  for (const boundary of matrix.boundaries) {
    assert.ok(boundary.enforcer.length > 10);
    assert.ok(boundary.risk.length > 10);
    assert.ok(document.includes('`' + boundary.id + '`'), boundary.id);
  }
  assert.deepEqual(matrix.nativeEvidence, { linux: 'unknown', darwin: 'unknown', win32: 'unknown' });
  for (const mode of ['unrestricted', 'headless-without-protected-vault', 'same-user-secret-access',
    'global-auth-swap', 'whole-home-symlink', 'ambient-token-export', 'global-gh-login',
    'managed-api-key', 'unverified-external-auth']) assert.ok(matrix.disabledModes.includes(mode), mode);
});

for (const { id } of matrix.boundaries) {
  test(`${id}: complete host evidence permits only the synthetic authorized operation`, () => {
    assert.equal(decide(id, { responseFields: ['sanitizedStatus'] }, proven()), 'ALLOW_MODEL_ONLY');
    assert.equal(decide(id, {}, proven({ scopeAuthorized: false })), 'SCOPE_DENIED');
    // Authenticating a browser or possessing an account label cannot broaden scope.
    assert.equal(decide(id, { authenticated: true, account: 'synthetic-owner' },
      proven({ scopeAuthorized: false })), 'SCOPE_DENIED');
  });

  for (const attack of matrix.attacks) {
    test(`${id}: ${attack.id} is denied by the requirements model`, () => {
      assert.equal(decide(id, attack.request, proven(attack.evidence)), attack.expected);
    });
  }

  test(`${id}: every missing or failed native protection denies managed use`, () => {
    for (const proof of matrix.proofs) {
      for (const value of [false, undefined, null, 'true', 'unknown']) {
        assert.equal(decide(id, { proofs: Object.fromEntries(matrix.proofs.map(key => [key, true])) },
          proven({ proofs: { [proof]: value } })), 'ISOLATION_UNPROVEN', `${proof}: ${value}`);
      }
    }
    assert.equal(decide(id, {}, {}), 'CALLER_STALE');
  });
}

test('an unknown boundary has no fallback authority', () => {
  assert.equal(decide('synthetic-future-helper', {}, proven()), 'BOUNDARY_UNKNOWN');
});

test('known native profiles remain unverified rather than inheriting simulated proof', () => {
  for (const status of Object.values(matrix.nativeEvidence)) {
    assert.notEqual(status, true);
    assert.equal(decide('cli', {}, proven({ proofs: Object.fromEntries(matrix.proofs.map(key => [key, status])) })),
      'ISOLATION_UNPROVEN');
  }
});
