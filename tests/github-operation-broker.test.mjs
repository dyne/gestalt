import assert from 'node:assert/strict';
import test from 'node:test';
import { createHash } from 'node:crypto';
import { AccountStoreError } from '../src/cli/accounts/registry.ts';
import { createGitHubOperationBroker } from '../src/cli/accounts/github-operations.ts';
import { createHostGitHubOperationApi } from '../src/cli/accounts/github-operation-api.ts';

const marker = 'SYNTHETIC_GITHUB_PRIVATE_MARKER';
const selection = { workspaceRef: 'workspace', repositoryRef: 'repository', accountRef: 'account',
  credentialGeneration: 1, sessionEpoch: 1, host: 'github.com', ownerId: '11', repositoryId: '101', source: 'explicit' };
const command = (operation = 'issue.close', label = 'request') => {
  const hex = createHash('sha256').update(label).digest('hex');
  return { requestRef: hex.slice(0, 8) + '-' + hex.slice(8, 12) + '-4' + hex.slice(13, 16) + '-8' + hex.slice(17, 20) + '-' + hex.slice(20, 32),
    operation, target: { id: '501', number: 7 } };
};
const code = expected => error => error instanceof AccountStoreError && error.code === expected && error.message === expected && !String(error.stack).includes(marker);
function gate() { let resolve; const promise = new Promise(r => { resolve = r; }); return { promise, resolve }; }
const options = { timeout: 5000 };

// Test-only host ports. This is neither a native isolation/storage adapter nor
// admission evidence: no real token, remote mutation or caller channel is used.
function fixture() {
  const f = { calls: [], authorizations: [], buffers: [], journalState: { version: 1, requests: {}, pendingTargets: {} }, mutations: 0, state: 'open',
    authorization: { permissions: { metadata: 'read', issues: 'write', pull_requests: 'write', actions: 'write', contents: 'write', workflows: 'write', deployments: 'write', pages: 'write', administration: 'write' }, elevatedPages: true, artifact: true, oidc: true },
    caller: { callerRef: 'caller', sessionRef: 'session', epoch: 1, workspaceRef: 'workspace', repositoryRef: 'repository' },
    account: { accountRef: 'account', principalRef: 'principal', kind: 'github', label: 'Synthetic',
      credentialGeneration: 1, sessionEpoch: 1, status: 'active' }, selection: structuredClone(selection), revoked: new AbortController() };
  f.native = {
    async assertAdmitted() { if (f.unadmitted) throw Error(marker); },
    async withCredential(account, operation) {
      if (f.nativeHook) await f.nativeHook();
      if (f.account.status !== 'active' || account.credentialGeneration !== f.account.credentialGeneration || account.sessionEpoch !== f.account.sessionEpoch)
        throw new AccountStoreError('REVOKED');
      const bytes = Uint8Array.from(Buffer.from(marker)); f.buffers.push(bytes);
      try { return await operation(bytes); } finally { bytes.fill(0); }
    },
  };
  f.storage = {
    async assertAdmitted() { if (f.journalUnadmitted) throw Error(marker); },
    async atomic(operation) {
      if (f.storageHook) await f.storageHook();
      const state = structuredClone(f.journalState), result = operation(state);
      f.journalState = structuredClone(state); return structuredClone(result);
    },
  };
  f.request = async (url, input) => {
    assert.equal(new URL(url).origin, 'https://api.github.com');
    assert.equal(input.redirect, 'manual'); assert.equal(input.credentials, 'omit');
    assert.equal(input.cache, 'no-store'); assert.equal(input.referrerPolicy, 'no-referrer');
    assert.equal(input.headers.Authorization, 'Bearer ' + marker);
    assert.deepEqual(Object.keys(input.headers).sort(), ['Accept', 'Authorization', 'User-Agent', 'X-GitHub-Api-Version',
      ...(input.body ? ['Content-Type'] : [])].sort());
    const path = new URL(url).pathname;
    f.calls.push({ path, method: input.method, body: input.body });
    if (f.hook) { const result = await f.hook(path, input); if (result) return result; }
    const graph = path === '/graphql' ? JSON.parse(input.body) : null;
    const mutating = graph ? graph.query.startsWith('mutation ') : input.method !== 'GET';
    if (mutating) {
      assert.equal(Object.values(f.journalState.requests).at(-1).phase, 'dispatching', 'durable dispatch receipt precedes mutation');
      f.mutations++;
      if (graph) f.state = graph.query.includes('closeIssue(') ? 'closed' : 'open';
      if (f.afterDispatch) await f.afterDispatch(input);
    }
    if (graph) {
      assert.equal(graph.variables.id, 'I_synthetic501');
      const issue = { id: 'I_synthetic501', databaseId: 501, number: 7, state: f.state.toUpperCase(), repository: { databaseId: 101, owner: { id: 'O_synthetic11' } } };
      return Response.json({ data: mutating ? { [graph.query.includes('closeIssue(') ? 'closeIssue' : 'reopenIssue']: { issue } } : { node: issue } });
    }
    if (path === '/repos/acme/project') return Response.json({ id: 101, owner: { id: 11, node_id: 'O_synthetic11' }, private_token: marker });
    if (path.endsWith('/cancel')) return new Response(null, { status: 202 });
    if (path.includes('/actions/runs/')) return Response.json({ id: 501, run_number: 7, repository: { id: 101 }, status: 'in_progress', token: marker });
    return Response.json({ id: 501, node_id: 'I_synthetic501', number: 7, state: f.state, body: marker, html_url: 'https://evil.invalid/' + marker });
  };
  f.api = createHostGitHubOperationApi({ registry: { snapshot: async () => ({ accounts: [structuredClone(f.account)] }) }, native: f.native,
    locateRepository: async () => ({ owner: 'acme', repository: 'project' }), request: (...args) => f.request(...args) });
  f.newBroker = changes => createGitHubOperationBroker({
    resolver: { async withSelection(selected, operation) {
      assert.deepEqual(selected, { workspaceRef: f.caller.workspaceRef, repositoryRef: f.caller.repositoryRef });
      return operation(Object.freeze(structuredClone(f.selection)), f.revoked.signal);
    } }, api: f.api, journal: f.storage, caller: async () => f.direct ? null : structuredClone(f.caller),
    authorize: async (caller, selected, request) => {
      f.authorizations.push({ caller, selected, request });
      if (f.denied) throw Error(marker);
      if (f.authorizeHook) await f.authorizeHook();
      return f.authorization;
    }, ...changes });
  f.broker = f.newBroker(); return f;
}

test('typed issue mutation checks immutable IDs and returns scalar metadata only', options, async () => {
  const f = fixture(), result = await f.broker.execute(command());
  assert.deepEqual(result, { outcome: 'confirmed', targetId: '501', state: 'closed' });
  assert.deepEqual(f.calls.slice(0, 2), [
    { path: '/repos/acme/project', method: 'GET', body: undefined },
    { path: '/repos/acme/project/issues/7', method: 'GET', body: undefined },
  ]);
  assert.equal(f.calls[2].path, '/graphql'); assert.equal(f.calls[3].path, '/graphql');
  assert.equal(JSON.parse(f.calls[2].body).query.startsWith('query '), true);
  assert.equal(JSON.parse(f.calls[3].body).query.startsWith('mutation '), true);
  assert.equal(JSON.parse(f.calls[3].body).variables.id, 'I_synthetic501');
  assert.ok(f.authorizations.length >= 3);
  assert.deepEqual(f.authorizations[0], { caller: f.caller, selected: selection, request: command() });
  assert.ok(f.buffers.every(bytes => bytes.every(byte => byte === 0)));
  assert.equal(JSON.stringify(f.journalState).includes(marker), false);
  assert.equal(JSON.stringify(result).includes(marker), false);
});

test('read operations and fixed Actions cancellation expose no arbitrary gh or API transport', options, async () => {
  for (const operation of ['issue.read', 'issue.reopen', 'actions.run.read', 'actions.run.cancel']) {
    const f = fixture(); await f.broker.execute(command(operation));
    assert.equal(f.mutations, operation.endsWith('.read') ? 0 : 1);
    if (operation === 'actions.run.cancel') assert.deepEqual(f.calls.at(-1), { path: '/repos/acme/project/actions/runs/501/cancel', method: 'POST', body: undefined });
  }
});

test('missing private caller, explicit denial and absent host capabilities refuse direct broker access', options, async () => {
  for (const mode of ['direct', 'denied', 'unadmitted', 'journalUnadmitted', 'api', 'journal']) {
    const f = fixture();
    if (mode === 'api' || mode === 'journal') f.broker = f.newBroker({ [mode]: undefined }); else f[mode] = true;
    await assert.rejects(f.broker.execute(command()), code(['direct', 'denied'].includes(mode) ? 'CALLER_DENIED' : 'ISOLATION_UNPROVEN'));
    assert.equal(f.calls.length, 0); assert.equal(Object.keys(f.journalState.requests).length, 0);
  }
});

test('forged operation IDs, aliases, flags, URLs, environments and caller proofs are rejected before host use', options, async () => {
  const f = fixture();
  for (const input of [
    { ...command(), operation: 'gh.auth.token' }, { ...command(), operation: 'api' },
    { ...command(), operation: 'issue.close;env' }, { ...command(), operation: '__proto__' },
    ...['url', 'args', 'env', 'debug', 'caller', 'sessionRef', 'epoch', 'host', 'accountRef'].map(key => ({ ...command(), [key]: marker })),
    { ...command(), target: { id: '../501', number: 7 } }, { ...command(), target: { id: '501', number: 7, url: 'https://evil.invalid' } },
    { ...command(), target: { id: '501', number: 0 } }, { ...command(), requestRef: 'request\n--verbose' }, { ...command(), requestRef: marker },
  ]) await assert.rejects(f.broker.execute(input), code('REQUEST_INVALID'));
  assert.equal(f.calls.length, 0); assert.equal(Object.keys(f.journalState.requests).length, 0);
});

test('untrusted gh environment and aliases cannot affect typed request transport', options, async () => {
  const f = fixture(), keys = ['GH_TOKEN', 'GITHUB_TOKEN', 'GH_HOST', 'GH_DEBUG', 'GH_CONFIG_DIR'];
  const previous = keys.map(key => process.env[key]);
  try {
    for (const key of keys) process.env[key] = marker;
    await f.broker.execute(command());
    assert.equal(f.mutations, 1);
    assert.ok(f.calls.every(call => !JSON.stringify(call).includes(marker)));
  } finally { keys.forEach((key, index) => { if (previous[index] === undefined) delete process.env[key]; else process.env[key] = previous[index]; }); }
});

for (const mode of ['redirect', 'wrong-repository', 'wrong-owner', 'wrong-target', 'pull-request', 'wrong-run']) {
  test(`preflight ${mode} denies mutation without returning provider data`, options, async () => {
    const f = fixture(); f.hook = async path => {
      if (mode === 'redirect') return new Response(marker, { status: 302, headers: { Location: 'https://evil.invalid/' + marker } });
      if (path === '/repos/acme/project') {
        if (mode === 'wrong-repository') return Response.json({ id: 102, owner: { id: 11 } });
        if (mode === 'wrong-owner') return Response.json({ id: 101, owner: { id: 22 } });
      } else {
        if (mode === 'wrong-target') return Response.json({ id: 502, number: 7, state: 'open' });
        if (mode === 'pull-request') return Response.json({ id: 501, number: 7, state: 'open', pull_request: {} });
        if (mode === 'wrong-run') return Response.json({ id: 501, run_number: 8, repository: { id: 101 }, status: 'in_progress' });
      }
    };
    await assert.rejects(f.broker.execute(command(mode === 'wrong-run' ? 'actions.run.cancel' : 'issue.close')),
      code(mode === 'redirect' ? 'REDIRECT_DENIED' : ['wrong-repository', 'wrong-owner'].includes(mode) ? 'SCOPE_MISMATCH' : 'TARGET_MISMATCH'));
    assert.equal(f.mutations, 0); assert.equal(JSON.stringify(f.journalState).includes(marker), false);
  });
}

test('provider failures and oversized responses have bounded error projections', options, async () => {
  for (const mode of ['error', 'body', 'size', 'http']) {
    const f = fixture(); f.hook = async () => {
      if (mode === 'error') throw Error(marker);
      if (mode === 'body') return new Response(marker);
      if (mode === 'size') return new Response(' '.repeat(262145));
      return new Response(marker, { status: 403, headers: { 'X-Accepted-GitHub-Permissions': marker } });
    };
    await assert.rejects(f.broker.execute(command()), code(mode === 'http' ? 'REMOTE_DENIED' : mode === 'size' ? 'RESPONSE_INVALID' : 'ACCESS_UNVERIFIED'));
    assert.equal(f.mutations, 0);
  }
});

test('confirmed duplicate receipts survive host reconstruction and never repeat a mutation', options, async () => {
  const f = fixture(), result = await f.broker.execute(command());
  f.broker = f.newBroker();
  assert.deepEqual(await f.broker.execute(command()), result); assert.equal(f.mutations, 1);
  await assert.rejects(f.broker.execute(command('issue.reopen')), code('REQUEST_CONFLICT'));
  f.selection.repositoryId = '102'; await assert.rejects(f.broker.execute(command()), code('REQUEST_CONFLICT'));
  assert.equal(f.mutations, 1);
});

test('cancelled-before-dispatch request and stale protected credential dispatch no mutation', options, async () => {
  const f = fixture(), abort = new AbortController(); abort.abort();
  await assert.rejects(f.broker.execute(command(), abort.signal), code('CANCELLED')); assert.equal(f.calls.length, 0);
  f.nativeHook = async () => { f.account.credentialGeneration++; };
  await assert.rejects(f.broker.execute(command()), code('REVOKED')); assert.equal(f.calls.length, 0);
});

for (const event of ['epoch', 'caller', 'denial', 'cancel']) test(`held final authorization ${event} prevents the mutation`, options, async () => {
  const f = fixture(), entered = gate(), release = gate(), abort = new AbortController(); let held = false;
  f.authorizeHook = async () => {
    if (f.calls.length === 2 && !held) { held = true; entered.resolve(); await release.promise; }
  };
  const pending = f.broker.execute(command(), abort.signal); void pending.catch(() => {});
  try {
    await Promise.race([entered.promise, pending.then(() => assert.fail('missing final gate'))]);
    assert.equal(held, true); assert.equal(f.mutations, 0);
    if (event === 'epoch') f.caller.epoch++;
    if (event === 'caller') f.caller.callerRef = 'other';
    if (event === 'denial') f.denied = true;
    if (event === 'cancel') abort.abort();
  } finally { release.resolve(); await assert.rejects(pending, code(event === 'cancel' ? 'CANCELLED' : 'CALLER_DENIED')); }
  assert.equal(f.mutations, 0);
});

for (const event of ['cancel', 'network', 'redirect']) test(`ambiguous write after ${event} reconciles read-only before any repeat`, options, async () => {
  const f = fixture(), abort = new AbortController();
  if (event === 'redirect') f.hook = async (_path, input) => {
    if (input.method !== 'GET' && JSON.parse(input.body).query.startsWith('mutation ')) { f.mutations++; f.state = 'closed'; return new Response(marker, { status: 307, headers: { Location: 'https://evil.invalid' } }); }
  };
  else f.afterDispatch = async () => { if (event === 'cancel') abort.abort(); throw Error(marker); };
  assert.equal((await f.broker.execute(command(), abort.signal)).outcome, 'unknown');
  assert.equal(f.mutations, 1);
  f.afterDispatch = null; f.hook = null; const calls = f.calls.length; f.broker = f.newBroker();
  assert.equal((await f.broker.execute(command())).outcome, 'confirmed');
  assert.ok(f.calls.slice(calls).every(call => call.method === 'GET')); assert.equal(f.mutations, 1);
});

test('unknown non-idempotent Actions cancellation never retries its POST', options, async () => {
  const f = fixture(); f.afterDispatch = async () => { throw Error(marker); };
  assert.equal((await f.broker.execute(command('actions.run.cancel'))).outcome, 'unknown');
  f.afterDispatch = null;
  assert.equal((await f.newBroker().execute(command('actions.run.cancel'))).outcome, 'unknown');
  assert.equal(f.mutations, 1);
});

test('new operation IDs, sessions, verbs and credentials cannot bypass an unresolved target write', options, async () => {
  const f = fixture(); f.afterDispatch = async () => { throw Error(marker); };
  assert.equal((await f.broker.execute(command())).outcome, 'unknown');
  f.afterDispatch = null;
  for (const operation of ['issue.close', 'issue.reopen']) {
    await assert.rejects(f.newBroker().execute(command(operation, 'another-request')), code('REQUEST_CONFLICT'));
  }
  f.caller.sessionRef = 'another-session';
  await assert.rejects(f.newBroker().execute(command()), code('REQUEST_CONFLICT'));
  f.selection.accountRef = 'another-account';
  await assert.rejects(f.newBroker().execute(command('issue.close', 'third-request')), code('REQUEST_CONFLICT'));
  f.selection.repositoryId = '102';
  await assert.rejects(f.newBroker().execute(command('issue.close', 'cross-scope')), code('REQUEST_CONFLICT'));
  assert.equal(f.mutations, 1);
  f.selection.accountRef = 'account'; f.selection.repositoryId = '101'; f.caller.sessionRef = 'session';
  assert.equal((await f.newBroker().execute(command())).outcome, 'confirmed');
  assert.equal((await f.newBroker().execute(command('issue.reopen', 'explicit-new-operation'))).outcome, 'confirmed');
  assert.equal(f.mutations, 2);
});

for (const mode of ['transferred-repository', 'transferred-owner', 'wrong-node', 'unsupported']) test(`immutable issue preflight ${mode} denies all writes`, options, async () => {
  const f = fixture(); f.hook = async (path, input) => {
    if (path !== '/graphql') return;
    const graph = JSON.parse(input.body); assert.equal(graph.query.startsWith('query '), true);
    if (mode === 'unsupported') return Response.json({ errors: [{ message: marker }] });
    return Response.json({ data: { node: { id: mode === 'wrong-node' ? 'I_other' : 'I_synthetic501', databaseId: 501, number: 7, state: 'OPEN',
      repository: { databaseId: mode === 'transferred-repository' ? 102 : 101, owner: { id: mode === 'transferred-owner' ? 'O_other' : 'O_synthetic11' } } } } });
  };
  await assert.rejects(f.broker.execute(command()), code(mode === 'unsupported' ? 'REMOTE_DENIED' : 'TARGET_MISMATCH'));
  assert.equal(f.mutations, 0); assert.ok(f.calls.every(call => call.method === 'GET' || JSON.parse(call.body).query.startsWith('query ')));
});

test('provider transfer race after issue dispatch remains unknown and cannot retry across scope', options, async () => {
  const f = fixture();
  f.hook = async (path, input) => {
    if (path === '/graphql' && JSON.parse(input.body).query.startsWith('mutation ')) {
      f.mutations++;
      return Response.json({ data: { closeIssue: { issue: { id: 'I_synthetic501', databaseId: 501, number: 7, state: 'CLOSED',
        repository: { databaseId: 102, owner: { id: 'O_other' } } } } } });
    }
  };
  assert.equal((await f.broker.execute(command())).outcome, 'unknown');
  await assert.rejects(f.newBroker().execute(command('issue.close', 'new-id')), code('REQUEST_CONFLICT'));
  f.hook = async path => path.includes('/issues/') ? Response.json({ id: 502, number: 7, state: 'closed' }) : undefined;
  assert.equal((await f.newBroker().execute(command())).outcome, 'unknown');
  assert.equal(f.mutations, 1);
});

test('concurrent duplicate cannot adopt a live claim and all held work settles', options, async () => {
  const f = fixture(), entered = gate(), release = gate(); let held = false;
  f.hook = async path => { if (path === '/repos/acme/project' && !held) { held = true; entered.resolve(); await release.promise; } };
  const pending = f.broker.execute(command()); void pending.catch(() => {});
  try {
    await Promise.race([entered.promise, pending.then(() => assert.fail('missing read gate'))]);
    assert.equal(held, true);
    await assert.rejects(f.newBroker().execute(command()), code('REQUEST_CONFLICT'));
    assert.equal(f.mutations, 0);
  } finally { release.resolve(); assert.equal((await pending).outcome, 'confirmed'); }
  assert.equal(f.mutations, 1);
});

test('journal failure after durable dispatch leaves uncertainty and never replays automatically', options, async () => {
  const f = fixture(); f.afterDispatch = async () => { f.storageHook = async () => { throw Error(marker); }; };
  assert.equal((await f.broker.execute(command())).outcome, 'unknown'); assert.equal(f.mutations, 1);
  assert.equal(Object.values(f.journalState.requests)[0].phase, 'dispatching');
  f.storageHook = null; f.afterDispatch = null;
  const reads = f.calls.length;
  await assert.rejects(f.newBroker().execute(command()), code('REQUEST_CONFLICT'));
  await assert.rejects(f.newBroker().execute(command('issue.reopen', 'opposite')), code('REQUEST_CONFLICT'));
  assert.equal(f.calls.length, reads); assert.equal(f.mutations, 1);
});

test('log fields cannot come from another operation or a cached journal receipt', options, async () => {
  const f = fixture(), value = { outcome: 'confirmed', targetId: '501', state: 'open', log: { text: 'unexpected text', truncated: false } };
  const api = { assertAdmitted: async () => {}, execute: async () => value, reconcile: async () => value };
  await assert.rejects(f.newBroker({ api }).execute(command('issue.read')), code('RESPONSE_INVALID'));
  const cached = fixture(); await cached.broker.execute(command());
  Object.values(cached.journalState.requests)[0].receipt.log = { text: 'unexpected cached text', truncated: false };
  await assert.rejects(cached.newBroker().execute(command()), code('RESPONSE_INVALID'));
});

for (const initial of ['open', 'closed']) test(`live dispatch with initial ${initial} keeps its target fence across broker instances`, options, async () => {
  const f = fixture(), entered = gate(), release = gate(); f.state = initial; let held = false;
  f.hook = async (path, input) => {
    if (path === '/graphql' && JSON.parse(input.body).query.startsWith('mutation ')) { held = true; entered.resolve(); await release.promise; }
  };
  const pending = f.broker.execute(command()); void pending.catch(() => {});
  try {
    await Promise.race([entered.promise, pending.then(() => assert.fail('missing live dispatch gate'))]);
    assert.equal(held, true); assert.equal(Object.values(f.journalState.requests)[0].phase, 'dispatching');
    await assert.rejects(f.newBroker().execute(command()), code('REQUEST_CONFLICT'));
    await assert.rejects(f.newBroker().execute(command('issue.reopen', 'opposite')), code('REQUEST_CONFLICT'));
    assert.equal(Object.keys(f.journalState.pendingTargets).length, 1); assert.equal(f.mutations, 0);
  } finally { release.resolve(); await pending; }
  assert.equal(f.mutations, 1); assert.equal(Object.keys(f.journalState.pendingTargets).length, 0);
});

for (const operation of ['issue.read', 'actions.run.read']) test(`malformed ${operation} scalar state is rejected`, options, async () => {
  for (const value of [['open'], ['queued'], { toString: 'open' }, null, 1, true]) {
    const f = fixture(); f.hook = async path => {
      if (path.includes('/issues/')) return Response.json({ id: 501, number: 7, state: value });
      if (path.includes('/actions/runs/')) return Response.json({ id: 501, run_number: 7, repository: { id: 101 }, status: value });
    };
    await assert.rejects(f.broker.execute(command(operation)), code('TARGET_MISMATCH'));
    assert.equal(f.mutations, 0); assert.ok(Object.values(f.journalState.requests).every(row => row.receipt.state === null));
  }
});

test('malformed GraphQL state cannot coerce an incorrect issue state', options, async () => {
  const f = fixture(); f.hook = async path => {
    if (path === '/graphql') return Response.json({ data: { node: { id: 'I_synthetic501', databaseId: 501, number: 7, state: ['OPEN'],
      repository: { databaseId: 101, owner: { id: 'O_synthetic11' } } } } });
  };
  await assert.rejects(f.broker.execute(command()), code('TARGET_MISMATCH')); assert.equal(f.mutations, 0);
});

for (const field of ['outcome', 'state']) test(`malformed adapter receipt ${field} is rejected before recording`, options, async () => {
  const f = fixture(), bad = { outcome: 'confirmed', targetId: '501', state: 'open', [field]: [field === 'outcome' ? 'confirmed' : 'open'] };
  const api = { assertAdmitted: async () => {}, execute: async () => bad, reconcile: async () => bad };
  await assert.rejects(f.newBroker({ api }).execute(command('issue.read')), code('RESPONSE_INVALID'));
  assert.ok(Object.values(f.journalState.requests).every(row => row.receipt.state === null && row.receipt.outcome === 'not-dispatched'));
  const cached = fixture(); await cached.broker.execute(command());
  Object.values(cached.journalState.requests)[0].receipt[field] = field === 'state' ? ['closed'] : ['confirmed'];
  await assert.rejects(cached.newBroker().execute(command()), code('RESPONSE_INVALID'));
});

for (const mode of ['read-response', 'mutation-response', 'journal-result']) test(`lost caller epoch during held ${mode} denies returned receipts`, options, async () => {
  const f = fixture(), entered = gate(), release = gate(); let held = false;
  if (mode === 'journal-result') {
    await f.broker.execute(command());
    f.storageHook = async () => { if (!held) { held = true; entered.resolve(); await release.promise; } };
  } else f.hook = async (path, input) => {
    if ((mode === 'read-response' && path.includes('/issues/')) ||
      (mode === 'mutation-response' && path === '/graphql' && JSON.parse(input.body).query.startsWith('mutation '))) {
      held = true; entered.resolve(); await release.promise;
    }
  };
  const pending = f.newBroker().execute(command(mode === 'read-response' ? 'issue.read' : 'issue.close')); void pending.catch(() => {});
  try {
    await Promise.race([entered.promise, pending.then(() => assert.fail('missing held response'))]);
    assert.equal(held, true); f.caller.epoch++;
  } finally { release.resolve(); await assert.rejects(pending, code('CALLER_DENIED')); }
  assert.equal(f.mutations, mode === 'read-response' ? 0 : 1);
  if (mode === 'mutation-response') {
    await assert.rejects(f.newBroker().execute(command('issue.reopen', 'epoch-replay')), code('REQUEST_CONFLICT'));
    assert.equal(f.mutations, 1);
  }
});
