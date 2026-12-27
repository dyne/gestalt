import assert from 'node:assert/strict';
import test from 'node:test';
import { createHash } from 'node:crypto';
import { createGitHubOperationBroker } from '../src/cli/accounts/github-operations.ts';
import { createHostGitHubOperationApi } from '../src/cli/accounts/github-operation-api.ts';
import { gitHubOperationMatrix } from '../src/cli/accounts/github-operation-matrix.ts';

const marker = 'SYNTHETIC_GITHUB_PRIVATE_MARKER', oidc = 'SYNTHETIC_PRIVATE_OIDC_MARKER';
const sha = 'a'.repeat(40), blob = 'b'.repeat(40), limits = { timeout: 5000 };
const scope = { workspaceRef: 'workspace', repositoryRef: 'project', accountRef: 'account', credentialGeneration: 1,
  sessionEpoch: 1, host: 'github.com', ownerId: '11', repositoryId: '101', source: 'explicit' };
const numbered = { id: '501', number: 7 }, repository = { id: '101' }, other = { id: '501' };
function uuid(label) { const hex = createHash('sha256').update(label).digest('hex'); return hex.slice(0, 8) + '-' + hex.slice(8, 12) + '-4' + hex.slice(13, 16) + '-8' + hex.slice(17, 20) + '-' + hex.slice(20, 32); }
const code = expected => error => error.code === expected && error.message === expected && !String(error.stack).includes(marker) && !String(error.stack).includes(oidc);
const pinned = { branch: 'main', commitSha: sha };
// Endpoint/method/grant expectations are explicit fixtures, not derived from
// production descriptors. Each row has an allow and missing-grant denial test.
const rows = [
  ['issue.read', numbered, null, 'GET', '/issues/7', ['issues']],
  ['issue.close', numbered, null, 'closeIssue', '/graphql', ['issues']],
  ['issue.reopen', numbered, null, 'reopenIssue', '/graphql', ['issues']],
  ['issue.create', repository, { title: 'Title', body: 'Body' }, 'createIssue', '/graphql', ['issues']],
  ['issue.update', numbered, { title: 'Title', body: 'Body' }, 'updateIssue', '/graphql', ['issues']],
  ['issue.comment', numbered, { body: 'Comment' }, 'addComment', '/graphql', ['issues']],
  ['issue.delete', numbered, null, 'deleteIssue', '/graphql', ['issues']],
  ['pr.read', numbered, null, 'query', '/graphql', ['pull_requests']],
  ['pr.create', repository, { title: 'Title', body: 'Body', base: 'main', baseSha: sha, head: 'topic', headSha: sha, draft: true }, 'createPullRequest', '/graphql', ['pull_requests', 'contents']],
  ['pr.update', numbered, { title: 'Title', body: 'Body' }, 'updatePullRequest', '/graphql', ['pull_requests']],
  ['pr.close', numbered, null, 'closePullRequest', '/graphql', ['pull_requests']],
  ['pr.reopen', numbered, null, 'reopenPullRequest', '/graphql', ['pull_requests']],
  ['pr.merge', numbered, { headSha: sha, method: 'SQUASH' }, 'mergePullRequest', '/graphql', ['pull_requests', 'contents']],
  ['pr.comment', numbered, { body: 'Comment' }, 'addComment', '/graphql', ['pull_requests']],
  ['pr.review', numbered, { body: 'Review', headSha: sha, event: 'APPROVE' }, 'addPullRequestReview', '/graphql', ['pull_requests']],
  ['actions.run.read', numbered, null, 'GET', '/actions/runs/501', ['actions']],
  ['actions.run.cancel', numbered, null, 'POST', '/actions/runs/501/cancel', ['actions']],
  ['actions.run.logs', numbered, { attempt: 2 }, 'artifact', '/actions/runs/501', ['actions']],
  ['actions.run.rerun', numbered, { attempt: 2 }, 'POST', '/actions/runs/501/rerun', ['actions']],
  ['actions.run.rerun-failed', numbered, { attempt: 2 }, 'POST', '/actions/runs/501/rerun-failed-jobs', ['actions']],
  ['workflow.read', other, null, 'GET', '/actions/workflows/501', ['actions']],
  ['workflow.enable', other, null, 'PUT', '/actions/workflows/501/enable', ['actions']],
  ['workflow.disable', other, null, 'PUT', '/actions/workflows/501/disable', ['actions']],
  ['workflow.dispatch', other, pinned, 'POST', '/actions/workflows/501/dispatches', ['actions', 'contents']],
  ['workflow.file.update', repository, { ...pinned, file: 'ci.yml', blobSha: blob, content: 'name: CI', message: 'Update CI' }, 'createCommitOnBranch', '/graphql', ['contents', 'workflows']],
  ['deployment.read', other, null, 'GET', '/deployments/501', ['deployments']],
  ['deployment.create', repository, { commitSha: sha, environment: 'preview' }, 'POST', '/deployments', ['deployments']],
  ['deployment.status', other, { state: 'success' }, 'POST', '/deployments/501/statuses', ['deployments']],
  ['deployment.delete', other, null, 'DELETE', '/deployments/501', ['deployments']],
  ['pages.read', repository, null, 'GET', '/pages', ['pages']],
  ['pages.build.read', other, { commitSha: sha }, 'GET', '/pages/builds/501', ['pages']],
  ['pages.build.request', repository, null, 'POST', '/pages/builds', ['pages']],
  ['pages.publish', repository, { artifactRef: uuid('artifact'), commitSha: sha }, 'POST', '/pages/deployments', ['pages']],
  ['pages.config.create', repository, null, 'POST', '/pages', ['pages', 'administration']],
  ['pages.config.update', repository, null, 'PUT', '/pages', ['pages', 'administration']],
];
function request(row, suffix = '') { return { requestRef: uuid(row[0] + suffix), operation: row[0], target: structuredClone(row[1]), ...(row[2] ? { parameters: structuredClone(row[2]) } : {}) }; }
function fixture(row) {
  const f = { calls: [], mutations: 0, journal: { version: 1, requests: {}, pendingTargets: {} },
    authorization: { permissions: { metadata: 'read', issues: 'write', pull_requests: 'write', contents: 'write', actions: 'write', workflows: 'write', deployments: 'write', pages: 'write', administration: 'write' },
      elevatedPages: true, artifact: true, oidc: true }, epoch: 1, logReads: 0, oidcBuffers: [] };
  const account = { accountRef: 'account', principalRef: 'principal', kind: 'github', status: 'active', credentialGeneration: 1, sessionEpoch: 1 };
  f.native = { async assertAdmitted() {}, async withCredential(_account, operation) { const token = Uint8Array.from(Buffer.from(marker));
    try { return await operation(token); } finally { token.fill(0); } } };
  f.logs = { async assertAdmitted() {}, async read(selected, run, controls) {
    await controls.guard(); assert.deepEqual(selected, scope); assert.deepEqual(run, { id: '501', attempt: 2 }); f.logReads++;
    return { text: 'safe line\n' + marker + '\nghp_syntheticcredential\nhttps://blob.invalid/log?sig=private\n\x1b[31mred\x1b[0m\n' + 'x'.repeat(70000), truncated: false };
  } };
  f.pages = { async assertAdmitted() {}, async withDeployment(selected, artifactRef, commit, controls, operation) {
    await controls.guard(); assert.deepEqual(selected, scope); assert.equal(artifactRef, uuid('artifact')); assert.equal(commit, sha);
    const token = Uint8Array.from(Buffer.from(oidc)); f.oidcBuffers.push(token);
    try { return await operation({ repositoryId: f.wrongArtifact ? '102' : '101', commitSha: sha, artifactId: 900, pagesBuildVersion: sha, oidcToken: token }); }
    finally { token.fill(0); }
  } };
  f.network = async (url, input) => {
    const parsed = new URL(url); assert.equal(parsed.origin, 'https://api.github.com'); assert.equal(input.redirect, 'manual');
    assert.equal(input.headers.Authorization, 'Bearer ' + marker);
    const path = parsed.pathname, graph = path === '/graphql' ? JSON.parse(input.body) : null;
    const mutating = graph ? graph.query.startsWith('mutation ') : input.method !== 'GET';
    f.calls.push({ path, method: input.method, body: input.body, query: graph?.query });
    if (mutating) { f.mutations++; assert.equal(Object.values(f.journal.requests).at(-1).phase, 'dispatching'); }
    if (f.hook) { const result = await f.hook(path, input, graph, mutating); if (result) return result; }
    if (path === '/repos/acme/project') return Response.json({ id: 101, node_id: 'R_101', owner: { id: 11, node_id: 'O_11' } });
    if (path.includes('/git/ref/heads/')) return Response.json({ ref: 'refs/heads/' + path.split('/heads/')[1], node_id: 'REF_101', object: { type: 'commit', sha } });
    if (path.includes('/contents/')) return Response.json({ type: 'file', sha: blob, path: '.github/workflows/ci.yml' });
    if (graph) {
      const state = graph.query.includes('close') ? 'CLOSED' : graph.query.includes('mergePullRequest') ? 'MERGED' : 'OPEN';
      const item = { id: 'I_501', databaseId: 501, number: 7, state, headRefOid: sha, repository: { databaseId: 101, owner: { id: 'O_11' } } };
      if (!mutating) return Response.json({ data: { node: item } });
      const name = graph.query.match(/\{ (\w+)\(input:/)[1];
      if (name.startsWith('create') && name !== 'createCommitOnBranch') return Response.json({ data: { [name]: { [name === 'createIssue' ? 'issue' : 'pullRequest']: { ...item, databaseId: 700 } } } });
      if (name === 'createCommitOnBranch') { assert.equal(graph.variables.input.branch.id, 'REF_101'); assert.equal(graph.variables.input.expectedHeadOid, sha);
        return Response.json({ data: { createCommitOnBranch: { commit: { oid: blob } } } }); }
      if (name === 'addComment') return Response.json({ data: { addComment: { commentEdge: { node: { databaseId: 701 } } } } });
      if (name === 'addPullRequestReview') return Response.json({ data: { addPullRequestReview: { pullRequestReview: { databaseId: 702 } } } });
      if (name === 'deleteIssue') return Response.json({ data: { deleteIssue: { clientMutationId: null } } });
      return Response.json({ data: { [name]: { [name.includes('PullRequest') ? 'pullRequest' : 'issue']: item } } });
    }
    if (path.includes('/issues/') || path.includes('/pulls/')) return Response.json({ id: 501, node_id: 'I_501', number: 7, state: 'open' });
    if (path.includes('/actions/runs/')) {
      if (input.method !== 'GET') return new Response(null, { status: path.endsWith('/cancel') ? 202 : 201 });
      return Response.json({ id: 501, run_number: 7, run_attempt: 2, status: 'in_progress', repository: { id: 101 } });
    }
    if (path.includes('/actions/workflows/')) {
      if (input.method === 'GET') return Response.json({ id: 501, state: 'active' });
      if (path.endsWith('/dispatches')) return Response.json({ workflow_run_id: 705, run_url: 'https://api.github.com/' + marker, html_url: 'https://github.com/' + marker });
      return new Response(null, { status: 204 });
    }
    if (path.endsWith('/pages/deployments')) { assert.equal(JSON.parse(input.body).oidc_token, oidc); return Response.json({ id: sha, status_url: 'https://evil.invalid/' + marker }); }
    if (path.endsWith('/pages/builds')) return Response.json({ status: 'queued', url: marker }, { status: 201 });
    if (path.includes('/pages/builds/')) return Response.json({ commit: sha, status: 'built' });
    if (path.endsWith('/pages')) return input.method === 'PUT' ? new Response(null, { status: 204 }) : Response.json({ status: 'built', build_type: 'workflow', url: marker }, { status: input.method === 'POST' ? 201 : 200 });
    if (path.endsWith('/deployments')) { assert.equal(JSON.parse(input.body).auto_merge, false); return Response.json({ id: 703, sha }, { status: 201 }); }
    if (path.endsWith('/statuses')) return Response.json({ id: 704, state: 'success' }, { status: 201 });
    if (path.includes('/deployments/')) return input.method === 'DELETE' ? new Response(null, { status: 204 }) : Response.json({ id: 501, sha });
    throw Error('unhandled fixed endpoint');
  };
  f.newBroker = changes => {
    const api = createHostGitHubOperationApi({ registry: { snapshot: async () => ({ accounts: [account] }) }, native: f.native,
      locateRepository: async () => ({ owner: 'acme', repository: 'project' }), request: (...args) => f.network(...args),
      logs: f.logs, pages: f.pages, ...changes });
    return createGitHubOperationBroker({ resolver: { withSelection: (_selection, consume) => consume(scope, new AbortController().signal) }, api,
      journal: { assertAdmitted: async () => {}, atomic: async operation => { const candidate = structuredClone(f.journal), result = operation(candidate); f.journal = candidate; return structuredClone(result); } },
      caller: async () => ({ callerRef: 'caller', sessionRef: 'session', epoch: f.epoch, workspaceRef: 'workspace', repositoryRef: 'project' }),
      authorize: async (_caller, selected, sent) => { assert.deepEqual(selected, scope); assert.equal(sent.operation, row[0]); return f.authorization; } });
  };
  f.broker = f.newBroker(); return f;
}

test('fixture coverage includes every supported matrix operation and explicit Checks denial', () => {
  assert.deepEqual([...rows.map(row => row[0]), 'checks.read'].sort(), Object.keys(gitHubOperationMatrix).sort());
});
for (const row of rows) {
  test(`allow ${row[0]} uses its fixed adapter and bounded output`, limits, async () => {
    const f = fixture(row), read = row[0].endsWith('.read') || row[0] === 'actions.run.logs';
    f.authorization.permissions = { metadata: 'read', ...Object.fromEntries(row[5].map(permission => [permission,
      read || (permission === 'contents' && ['pr.create', 'workflow.dispatch'].includes(row[0])) ? 'read' : 'write'])) };
    const result = await f.broker.execute(request(row));
    assert.equal(result.outcome, 'confirmed');
    assert.equal(JSON.stringify(result).includes(marker), false); assert.equal(JSON.stringify(result).includes(oidc), false);
    assert.equal(JSON.stringify(f.journal).includes(marker), false); assert.equal(JSON.stringify(f.journal).includes(oidc), false);
    const last = f.calls.at(-1); assert.equal(last.path, row[4] === '/graphql' ? '/graphql' : '/repos/acme/project' + row[4]);
    if (['GET', 'POST', 'PUT', 'DELETE'].includes(row[3])) assert.equal(last.method, row[3]);
    else if (row[3] === 'artifact') { assert.equal(f.logReads, 1); assert.ok(result.log.text.startsWith('safe line\n')); assert.ok(!result.log.text.includes('sig='));
      assert.equal(result.log.truncated, true); assert.ok(Buffer.byteLength(result.log.text) <= 65536); assert.ok(Object.values(f.journal.requests).every(value => !value.receipt.log)); }
    else assert.ok(last.query.includes(row[3]));
    if (row[0].includes('rerun')) assert.deepEqual(JSON.parse(last.body), { enable_debug_logging: false });
    if (row[0] === 'workflow.dispatch') {
      assert.equal(result.resourceId, '705');
      assert.deepEqual(Object.keys(result).sort(), ['outcome', 'resourceId', 'state', 'targetId']);
      const calls = f.calls.length; assert.deepEqual(await f.newBroker().execute(request(row)), result); assert.equal(f.calls.length, calls);
    }
    if (row[0] === 'pages.publish') assert.ok(f.oidcBuffers.every(bytes => bytes.every(byte => byte === 0)));
  });
  test(`deny ${row[0]} without each required grant`, limits, async () => {
    for (const permission of ['metadata', ...row[5]]) {
      const f = fixture(row); delete f.authorization.permissions[permission];
      await assert.rejects(f.broker.execute(request(row)), code('PERMISSION_REQUIRED')); assert.equal(f.calls.length, 0);
    }
    if (!row[0].endsWith('.read') && row[0] !== 'actions.run.logs') for (const permission of row[5].filter(permission =>
      !(permission === 'contents' && ['pr.create', 'workflow.dispatch'].includes(row[0])))) {
      const f = fixture(row); f.authorization.permissions[permission] = 'read';
      await assert.rejects(f.broker.execute(request(row)), code('PERMISSION_REQUIRED')); assert.equal(f.calls.length, 0);
    }
  });
}

test('Checks cannot use a fine-grained PAT or a forged model App proof', limits, async () => {
  const row = ['checks.read', repository, null]; const f = fixture(row);
  await assert.rejects(f.broker.execute(request(row)), code('APP_REQUIRED')); assert.equal(f.calls.length, 0);
  await assert.rejects(f.broker.execute({ ...request(row), app: 'matching' }), code('REQUEST_INVALID'));
});
for (const operation of ['pages.config.create', 'pages.config.update']) test(`${operation} requires independent elevation even with Administration`, limits, async () => {
  const row = rows.find(row => row[0] === operation), f = fixture(row); f.authorization.elevatedPages = false;
  await assert.rejects(f.broker.execute(request(row)), code('ELEVATION_REQUIRED')); assert.equal(f.calls.length, 0);
});
test('Pages publishes only with matching private artifact and OIDC prerequisites', limits, async () => {
  const row = rows.find(row => row[0] === 'pages.publish');
  for (const [field, error] of [['artifact', 'ARTIFACT_REQUIRED'], ['oidc', 'OIDC_REQUIRED']]) {
    const f = fixture(row); f.authorization[field] = false;
    await assert.rejects(f.broker.execute(request(row)), code(error)); assert.equal(f.calls.length, 0);
  }
  const absent = fixture(row); await assert.rejects(absent.newBroker({ pages: undefined }).execute(request(row)), code('ARTIFACT_REQUIRED'));
  const mismatch = fixture(row); mismatch.wrongArtifact = true;
  await assert.rejects(mismatch.broker.execute(request(row)), code('OIDC_REQUIRED')); assert.equal(mismatch.mutations, 0);
});
test('logs require the isolated artifact port and wrong run attempts never reach it', limits, async () => {
  const row = rows.find(row => row[0] === 'actions.run.logs'), f = fixture(row);
  await assert.rejects(f.newBroker({ logs: undefined }).execute(request(row)), code('LOGS_UNAVAILABLE'));
  const wrong = fixture(row), input = request(row); input.parameters.attempt = 3;
  await assert.rejects(wrong.broker.execute(input), code('TARGET_MISMATCH')); assert.equal(wrong.logReads, 0);
});
for (const operation of ['pr.merge', 'workflow.file.update']) test(`protected branch denies ${operation} without fallback or replay`, limits, async () => {
  const row = rows.find(row => row[0] === operation), f = fixture(row);
  f.hook = async (_path, _input, _graph, mutating) => mutating ? Response.json({ errors: [{ message: marker, type: 'FORBIDDEN' }] }) : undefined;
  assert.equal((await f.broker.execute(request(row))).outcome, 'unknown');
  const calls = f.calls.length; assert.equal((await f.newBroker().execute(request(row))).outcome, 'unknown');
  assert.equal(f.mutations, 1); assert.ok(f.calls.slice(calls).every(call => call.method === 'GET'));
  await assert.rejects(f.newBroker().execute(request(row, '-new-id')), code('REQUEST_CONFLICT'));
});
for (const operation of ['workflow.dispatch', 'workflow.file.update', 'pr.create']) test(`${operation} rejects changed branch heads`, limits, async () => {
  const row = rows.find(row => row[0] === operation), f = fixture(row);
  f.hook = async path => path.includes('/git/ref/') ? Response.json({ ref: 'refs/heads/main', node_id: 'REF_101', object: { type: 'commit', sha: blob } }) : undefined;
  await assert.rejects(f.broker.execute(request(row)), code('BRANCH_CHANGED')); assert.equal(f.mutations, 0);
});
test('matrix requests reject unsupported fields, secrets, arbitrary paths and malformed grants', limits, async () => {
  const row = rows.find(row => row[0] === 'workflow.file.update'), f = fixture(row);
  for (const [field, value] of [['file', '../evil.yml'], ['branch', 'a/../main'], ['content', 'github_pat_synthetic'], ['commitSha', 'main']]) {
    const input = request(row); input.parameters[field] = value;
    await assert.rejects(f.broker.execute(input), code('REQUEST_INVALID'));
  }
  f.authorization.permissions.contents = ['write'];
  await assert.rejects(f.broker.execute(request(row)), code('PERMISSION_REQUIRED')); assert.equal(f.calls.length, 0);
});

for (const operation of ['pr.read', 'pr.merge']) test(`${operation} loses grant during provider await and cannot return or replay`, limits, async () => {
  const row = rows.find(row => row[0] === operation), f = fixture(row);
  f.hook = async (path, _input, graph, mutating) => {
    if (path === '/graphql' && (operation === 'pr.read' || mutating)) delete f.authorization.permissions.pull_requests;
  };
  await assert.rejects(f.broker.execute(request(row)), code('PERMISSION_REQUIRED'));
  await assert.rejects(f.newBroker().execute(request(row)), code('PERMISSION_REQUIRED'));
  assert.equal(f.mutations, operation === 'pr.read' ? 0 : 1);
});

test('uncertain rerun reconciliation rechecks grants and cannot release its target fence', limits, async () => {
  const row = rows.find(row => row[0] === 'actions.run.rerun'), f = fixture(row);
  f.hook = async (_path, _input, _graph, mutating) => { if (mutating) throw Error(marker); };
  assert.equal((await f.broker.execute(request(row))).outcome, 'unknown');
  delete f.authorization.permissions.actions;
  await assert.rejects(f.newBroker().execute(request(row)), code('PERMISSION_REQUIRED'));
  f.authorization.permissions.actions = 'write';
  assert.equal((await f.newBroker().execute(request(row))).outcome, 'unknown');
  await assert.rejects(f.newBroker().execute(request(row, '-new-id')), code('REQUEST_CONFLICT')); assert.equal(f.mutations, 1);
});

test('journal persists no free-text parameters for issues, PRs or workflow changes', limits, async () => {
  for (const operation of ['issue.create', 'issue.update', 'issue.comment', 'pr.create', 'pr.update', 'pr.comment', 'pr.review', 'workflow.file.update']) {
    const row = rows.find(row => row[0] === operation), f = fixture(row), sent = request(row), values = [];
    for (const field of ['title', 'body', 'message', 'content']) if (Object.hasOwn(sent.parameters, field)) {
      sent.parameters[field] = 'SYNTHETIC_PRIVATE_PAYLOAD_' + field; values.push(sent.parameters[field]);
    }
    await f.broker.execute(sent);
    const stored = Object.values(f.journal.requests)[0];
    assert.deepEqual(Object.keys(stored.request).sort(), ['operation', 'requestRef', 'target']);
    for (const value of values) assert.equal(JSON.stringify(f.journal).includes(value), false);
    assert.equal(Object.hasOwn(stored.request, 'parameters'), false);
  }
});

test('log normalization precedes masking and handles split tokens and mixed-case signed URLs', limits, async () => {
  const row = rows.find(row => row[0] === 'actions.run.logs'), f = fixture(row);
  f.logs.read = async () => ({ text: marker.slice(0, 10) + '\x1b[31m' + marker.slice(10) + '\n' +
    marker.slice(0, 12) + '\x00' + marker.slice(12) + '\nHtTpS://blob.invalid/a?sig=private\n' +
    'ghp_\x1b[0msyntheticsecret\nhtt\x00ps://blob.invalid/second?sig=private\n', truncated: false });
  const result = await f.broker.execute(request(row));
  assert.equal(result.outcome, 'confirmed'); assert.equal(result.log.text.includes(marker), false);
  assert.equal(/https?:\/\//i.test(result.log.text), false); assert.equal(result.log.text.includes('sig='), false);
  assert.equal(result.log.text.includes('syntheticsecret'), false);
  assert.ok(Object.values(f.journal.requests).every(value => !Object.hasOwn(value.receipt, 'log')));
});

test('cached Actions log receipts cannot reintroduce journaled log text', limits, async () => {
  const row = rows.find(row => row[0] === 'actions.run.logs'), f = fixture(row);
  await f.broker.execute(request(row));
  Object.values(f.journal.requests)[0].receipt.log = { text: marker, truncated: false };
  await assert.rejects(f.newBroker().execute(request(row)), code('RESPONSE_INVALID')); assert.equal(f.logReads, 1);
});

for (const [operation, mode] of [
  ['pages.publish', 'wrong-id'], ['pages.build.request', 'malformed-state'], ['pages.build.read', 'wrong-commit'],
  ['pages.config.create', 'provider-denied'], ['pages.config.update', 'provider-denied'],
  ['pr.create', 'graphql-errors'], ['pr.merge', 'wrong-head'], ['pr.review', 'wrong-head'],
  ['workflow.file.update', 'malformed-commit'], ['workflow.dispatch', 'wrong-status'],
]) test(`documented ${operation} rejects ${mode} independently of local grants`, limits, async () => {
  const row = rows.find(row => row[0] === operation), f = fixture(row);
  f.hook = async (path, _input, graph, mutating) => {
    if (mode === 'provider-denied' && mutating) return Response.json({ message: marker }, { status: 403 });
    if (mode === 'wrong-status' && mutating) return new Response(null, { status: 201 });
    if (mode === 'graphql-errors' && mutating) return Response.json({ data: { createPullRequest: null }, errors: [{ message: marker }] });
    if (mode === 'wrong-id' && path.endsWith('/pages/deployments')) return Response.json({ id: blob, status_url: marker });
    if (mode === 'malformed-state' && path.endsWith('/pages/builds')) return Response.json({ status: ['queued'] }, { status: 201 });
    if (mode === 'wrong-commit' && path.includes('/pages/builds/')) return Response.json({ commit: blob, status: 'built' });
    if (mode === 'wrong-head' && graph && !mutating) return Response.json({ data: { node: { id: 'I_501', databaseId: 501, number: 7,
      state: 'OPEN', headRefOid: blob, repository: { databaseId: 101, owner: { id: 'O_11' } } } } });
    if (mode === 'malformed-commit' && mutating) return Response.json({ data: { createCommitOnBranch: { commit: { oid: ['a'] } } } });
  };
  if (['wrong-head', 'wrong-commit'].includes(mode)) {
    await assert.rejects(f.broker.execute(request(row)), code('TARGET_MISMATCH')); assert.equal(f.mutations, 0);
  } else {
    assert.equal((await f.broker.execute(request(row))).outcome, 'unknown'); assert.equal(f.mutations, 1);
    await assert.rejects(f.newBroker().execute(request(row, '-retry')), code('REQUEST_CONFLICT'));
  }
});

for (const [label, body, status] of [
  ['missing run ID', {}, 200], ['null run ID', { workflow_run_id: null }, 200],
  ['string run ID', { workflow_run_id: '705' }, 200], ['array run ID', { workflow_run_id: [705] }, 200],
  ['zero run ID', { workflow_run_id: 0 }, 200], ['unsafe run ID', { workflow_run_id: Number.MAX_SAFE_INTEGER + 1 }, 200],
  ['obsolete 204', null, 204], ['wrong 201', { workflow_run_id: 705 }, 201], ['wrong 202', { workflow_run_id: 705 }, 202],
]) test(`workflow dispatch rejects ${label} without replay or provider URLs`, limits, async () => {
  const row = rows.find(row => row[0] === 'workflow.dispatch'), f = fixture(row);
  f.hook = async path => path.endsWith('/dispatches') ? (status === 204 ? new Response(null, { status }) :
    Response.json({ ...body, run_url: marker, html_url: marker }, { status })) : undefined;
  const result = await f.broker.execute(request(row));
  assert.deepEqual(result, { outcome: 'unknown', targetId: '501', state: null }); assert.equal(f.mutations, 1);
  assert.equal(JSON.stringify(f.journal).includes(marker), false);
  await assert.rejects(f.newBroker().execute(request(row, '-retry')), code('REQUEST_CONFLICT'));
});
