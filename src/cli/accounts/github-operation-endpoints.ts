import { AccountStoreError } from './registry.ts';
import { gitHubCommitSha, gitHubOperationMatrix } from './github-operation-matrix.ts';
import type { GitHubOperationRequest } from './github-operation-matrix.ts';
import type { GitHubOperationReceipt } from './github-operations.ts';
import type { GitHubResolvedSelection } from './github-repositories.ts';

type Controls = { signal: AbortSignal; guard(): Promise<void> };
export type HostGitHubLogArtifact = {
  assertAdmitted(): Promise<void>;
  // Isolated archive download never forwards the PAT to a signed URL, relays
  // that URL, runs archive paths, or records raw bytes before source scrubbing.
  // Host enforces compressed/uncompressed/entry/time limits and current scope.
  read(selection: Readonly<GitHubResolvedSelection>, run: Readonly<{ id: string; attempt: number }>, controls: Controls): Promise<{ text: string; truncated: boolean }>;
};
export type HostGitHubPagesArtifact = {
  assertAdmitted(): Promise<void>;
  // Host verifies artifact origin/digest and OIDC audience/expiry/repository/
  // workflow/commit claims. No JWT or artifact URL comes from model input.
  withDeployment<T>(selection: Readonly<GitHubResolvedSelection>, artifactRef: string, commitSha: string, controls: Controls,
    operation: (input: Readonly<{ repositoryId: string; commitSha: string; artifactId: number; pagesBuildVersion: string; oidcToken: Uint8Array }>) => Promise<T>): Promise<T>;
};
type Transport = {
  send(path: string, method: 'GET' | 'POST' | 'PUT' | 'DELETE', body?: unknown, mutating?: boolean): Promise<Response>;
  json(response: Response): Promise<unknown>;
  sanitizeLog(input: { text: string; truncated: boolean }): Promise<{ text: string; truncated: boolean }>;
};
const record = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value);
const id = (value: unknown) => Number.isSafeInteger(value) && Number(value) > 0 ? String(value) : null;
const node = (value: unknown): value is string => typeof value === 'string' && /^[A-Za-z0-9_=-]{1,256}$/.test(value);
function fail(code: string): never { throw new AccountStoreError(code); }
const numberedFields = 'id databaseId number state repository { databaseId owner { id } }';

// Every endpoint/query is selected here by a validated operation enum. No
// serialized URL, method, query, header, executable or arbitrary option exists.
export async function executeGitHubMatrixOperation(input: {
  selection: Readonly<GitHubResolvedSelection>; command: GitHubOperationRequest; root: string;
  repository: Record<string, unknown>; controls: Controls; transport: Transport; reconcile: boolean;
  logs?: HostGitHubLogArtifact; pages?: HostGitHubPagesArtifact;
}): Promise<GitHubOperationReceipt> {
  const { selection, command, root, repository, controls, transport: api } = input;
  const spec = gitHubOperationMatrix[command.operation], params = command.parameters ?? {};
  const receipt: GitHubOperationReceipt = { outcome: 'confirmed', targetId: command.target.id, state: null };
  if (spec.target === 'repository' && command.target.id !== selection.repositoryId) fail('TARGET_MISMATCH');
  // Non-idempotent creates, reruns, reviews, publishing and branch writes have
  // no generally safe automatic reconciliation. Keep unknown without replay.
  if (input.reconcile) { await controls.guard(); return { ...receipt, outcome: 'unknown' }; }
  async function get(path: string) {
    const response = await api.send(path, 'GET');
    if (response.status !== 200) { await response.body?.cancel().catch(() => {}); fail('RESPONSE_INVALID'); }
    const result = await api.json(response); await controls.guard(); return result;
  }
  async function mutation(path: string, method: 'POST' | 'PUT' | 'DELETE', body?: unknown) {
    const response = await api.send(path, method, body, true);
    const operation = command.operation;
    const expected = operation === 'workflow.enable' || operation === 'workflow.disable' ||
      operation === 'deployment.delete' || operation === 'pages.config.update' ? 204 :
      operation === 'pages.publish' || operation === 'workflow.dispatch' ? 200 : 201;
    if (response.status !== expected) { await response.body?.cancel().catch(() => {}); fail('RESPONSE_INVALID'); }
    if (response.status === 204 || !response.body) { await response.body?.cancel().catch(() => {}); return null; }
    const result = await api.json(response); await controls.guard(); return result;
  }
  async function graph(query: string, variables: Record<string, unknown>, mutating: boolean) {
    const response = await api.send('/graphql', 'POST', { query, variables }, mutating);
    if (response.status !== 200) { await response.body?.cancel().catch(() => {}); fail('RESPONSE_INVALID'); }
    const value = await api.json(response); await controls.guard();
    if (!record(value) || Object.hasOwn(value, 'errors') || !record(value.data)) fail('REMOTE_DENIED');
    return value.data;
  }
  function resource(value: unknown): GitHubOperationReceipt {
    if (!record(value) || !id(value.id)) fail('RESPONSE_INVALID');
    return { ...receipt, resourceId: id(value.id)! };
  }
  async function branch(name: string, expected: string) {
    const value = await get(root + '/git/ref/heads/' + name.split('/').map(encodeURIComponent).join('/'));
    if (!record(value) || value.ref !== 'refs/heads/' + name || !record(value.object) || value.object.type !== 'commit' || value.object.sha !== expected || !node(value.node_id)) fail('BRANCH_CHANGED');
    return value.node_id;
  }
  const operation = command.operation;
  if (operation === 'issue.create' || operation === 'pr.create') {
    if (!node(repository.node_id)) fail('TARGET_MISMATCH');
    const creatingPull = operation === 'pr.create';
    if (creatingPull) { await branch(String(params.base), String(params.baseSha)); await branch(String(params.head), String(params.headSha)); }
    const name = creatingPull ? 'createPullRequest' : 'createIssue';
    const type = creatingPull ? 'CreatePullRequestInput!' : 'CreateIssueInput!';
    const field = creatingPull ? 'pullRequest' : 'issue';
    const variables = { input: { repositoryId: repository.node_id, title: params.title, body: params.body,
      ...(creatingPull ? { baseRefName: params.base, headRefName: params.head, draft: params.draft } : {}) } };
    const data = await graph('mutation GestaltCreate($input: ' + type + ') { ' + name + '(input: $input) { ' + field + ' { ' + numberedFields + ' } } }', variables, true);
    if (!record(data[name]) || !record(data[name][field])) fail('RESPONSE_INVALID');
    const created = data[name][field];
    if (!id(created.databaseId) || !node(created.id) || !Number.isSafeInteger(created.number) || Number(created.number) < 1 || created.state !== 'OPEN' ||
      !record(created.repository) || id(created.repository.databaseId) !== selection.repositoryId ||
      !record(created.repository.owner) || !record(repository.owner) || created.repository.owner.id !== repository.owner.node_id) fail('TARGET_MISMATCH');
    return { ...receipt, resourceId: id(created.databaseId)! };
  }
  if (spec.target === 'issue' || spec.target === 'pull-request') {
    const pull = spec.target === 'pull-request';
    const current = await get(root + (pull ? '/pulls/' : '/issues/') + command.target.number);
    if (!record(current) || id(current.id) !== command.target.id || current.number !== command.target.number || !node(current.node_id) ||
      (!pull && Object.hasOwn(current, 'pull_request'))) fail('TARGET_MISMATCH');
    const type = pull ? 'PullRequest' : 'Issue', targetNode = current.node_id;
    function checked(value: unknown) {
      if (!record(value) || value.id !== targetNode || id(value.databaseId) !== command.target.id || value.number !== command.target.number ||
        !record(value.repository) || id(value.repository.databaseId) !== selection.repositoryId || !record(value.repository.owner) ||
        !record(repository.owner) || value.repository.owner.id !== repository.owner.node_id ||
        typeof value.state !== 'string' || !['OPEN', 'CLOSED', 'MERGED'].includes(value.state)) fail('TARGET_MISMATCH');
      return value;
    }
    const observed = checked((await graph('query GestaltTarget($id: ID!) { node(id: $id) { ... on ' + type + ' { ' + numberedFields + (pull ? ' headRefOid' : '') + ' } } }', { id: targetNode }, false)).node);
    if ((operation === 'pr.merge' || operation === 'pr.review') && observed.headRefOid !== params.headSha) fail('TARGET_MISMATCH');
    if (operation === 'pr.read') return { ...receipt, state: observed.state === 'OPEN' ? 'open' : 'closed' };
    const name = operation === 'issue.update' ? 'updateIssue' : operation === 'issue.delete' ? 'deleteIssue' :
      operation.endsWith('.comment') ? 'addComment' : operation === 'pr.update' ? 'updatePullRequest' :
      operation === 'pr.close' ? 'closePullRequest' : operation === 'pr.reopen' ? 'reopenPullRequest' :
      operation === 'pr.merge' ? 'mergePullRequest' : operation === 'pr.review' ? 'addPullRequestReview' : null;
    if (!name) fail('REQUEST_INVALID');
    const typeName = name[0]!.toUpperCase() + name.slice(1) + 'Input!';
    const content = operation.endsWith('.comment') ? { subjectId: targetNode, body: params.body } :
      operation === 'issue.update' ? { id: targetNode, title: params.title, body: params.body } :
      operation === 'issue.delete' ? { issueId: targetNode } :
      operation === 'pr.update' ? { pullRequestId: targetNode, title: params.title, body: params.body } :
      operation === 'pr.merge' ? { pullRequestId: targetNode, expectedHeadOid: params.headSha, mergeMethod: params.method } :
      operation === 'pr.review' ? { pullRequestId: targetNode, commitOID: params.headSha, event: params.event, body: params.body } : { pullRequestId: targetNode };
    const returned = operation.endsWith('.comment') ? 'commentEdge { node { databaseId } }' : operation === 'pr.review' ? 'pullRequestReview { databaseId }' :
      operation === 'issue.delete' ? 'clientMutationId' : (pull ? 'pullRequest' : 'issue') + ' { ' + numberedFields + ' }';
    const data = await graph('mutation GestaltChange($input: ' + typeName + ') { ' + name + '(input: $input) { ' + returned + ' } }', { input: content }, true);
    if (!record(data[name])) fail('RESPONSE_INVALID');
    const changed = data[name];
    if (operation.endsWith('.comment')) {
      if (!record(changed.commentEdge) || !record(changed.commentEdge.node) || !id(changed.commentEdge.node.databaseId)) fail('RESPONSE_INVALID');
      return { ...receipt, resourceId: id(changed.commentEdge.node.databaseId)! };
    }
    if (operation === 'pr.review') {
      if (!record(changed.pullRequestReview) || !id(changed.pullRequestReview.databaseId)) fail('RESPONSE_INVALID');
      return { ...receipt, resourceId: id(changed.pullRequestReview.databaseId)! };
    }
    if (operation === 'issue.delete') { if (!Object.hasOwn(changed, 'clientMutationId')) fail('RESPONSE_INVALID'); }
    else {
      const target = checked(changed[pull ? 'pullRequest' : 'issue']);
      const expected = operation === 'pr.close' ? 'CLOSED' : operation === 'pr.reopen' ? 'OPEN' : operation === 'pr.merge' ? 'MERGED' : null;
      if (expected !== null && target.state !== expected) fail('RESPONSE_INVALID');
    }
    return receipt;
  }
  if (spec.target === 'run') {
    const path = root + '/actions/runs/' + command.target.id, run = await get(path);
    if (!record(run) || id(run.id) !== command.target.id || run.run_number !== command.target.number || !record(run.repository) ||
      id(run.repository.id) !== selection.repositoryId || run.run_attempt !== params.attempt) fail('TARGET_MISMATCH');
    if (operation === 'actions.run.logs') {
      if (!input.logs) fail('LOGS_UNAVAILABLE');
      await input.logs.assertAdmitted(); await controls.guard();
      const log = await input.logs.read(selection, { id: command.target.id, attempt: Number(params.attempt) }, controls);
      await controls.guard();
      return { ...receipt, log: await api.sanitizeLog(log) };
    }
    await mutation(path + (operation === 'actions.run.rerun-failed' ? '/rerun-failed-jobs' : '/rerun'), 'POST', { enable_debug_logging: false });
    return receipt;
  }
  if (spec.target === 'workflow') {
    const path = root + '/actions/workflows/' + command.target.id, workflow = await get(path);
    if (!record(workflow) || id(workflow.id) !== command.target.id) fail('TARGET_MISMATCH');
    if (operation === 'workflow.read') return receipt;
    if (operation === 'workflow.dispatch') {
      await branch(String(params.branch), String(params.commitSha));
      const dispatched = await mutation(path + '/dispatches', 'POST', { ref: params.branch });
      if (!record(dispatched) || !id(dispatched.workflow_run_id)) fail('RESPONSE_INVALID');
      return { ...receipt, resourceId: id(dispatched.workflow_run_id)! };
    } else await mutation(path + (operation === 'workflow.enable' ? '/enable' : '/disable'), 'PUT');
    return receipt;
  }
  if (operation === 'workflow.file.update') {
    const branchId = await branch(String(params.branch), String(params.commitSha));
    const path = '.github/workflows/' + params.file;
    const existing = await get(root + '/contents/' + path + '?ref=' + encodeURIComponent(String(params.commitSha)));
    if (!record(existing) || existing.sha !== params.blobSha || existing.path !== path || existing.type !== 'file') fail('TARGET_MISMATCH');
    const data = await graph('mutation GestaltWorkflow($input: CreateCommitOnBranchInput!) { createCommitOnBranch(input: $input) { commit { oid } } }', {
      input: { branch: { id: branchId }, expectedHeadOid: params.commitSha, message: { headline: params.message },
        fileChanges: { additions: [{ path, contents: Buffer.from(String(params.content)).toString('base64') }] } },
    }, true);
    if (!record(data.createCommitOnBranch) || !record(data.createCommitOnBranch.commit) || !gitHubCommitSha(data.createCommitOnBranch.commit.oid)) fail('RESPONSE_INVALID');
    return receipt;
  }
  if (operation.startsWith('deployment.')) {
    const path = root + '/deployments/' + command.target.id;
    if (operation === 'deployment.create') {
      const value = await mutation(root + '/deployments', 'POST', { ref: params.commitSha, environment: params.environment, auto_merge: false });
      if (!record(value) || value.sha !== params.commitSha) fail('TARGET_MISMATCH'); return resource(value);
    }
    const deployment = await get(path);
    if (!record(deployment) || id(deployment.id) !== command.target.id) fail('TARGET_MISMATCH');
    if (operation === 'deployment.read') return receipt;
    if (operation === 'deployment.delete') { await mutation(path, 'DELETE'); return receipt; }
    return resource(await mutation(path + '/statuses', 'POST', { state: params.state, auto_inactive: false }));
  }
  if (operation === 'pages.read') { if (!record(await get(root + '/pages'))) fail('RESPONSE_INVALID'); return receipt; }
  if (operation === 'pages.build.read') {
    const build = await get(root + '/pages/builds/' + command.target.id);
    if (!record(build) || build.commit !== params.commitSha || typeof build.status !== 'string' ||
      !['queued', 'building', 'built', 'errored'].includes(build.status)) fail('TARGET_MISMATCH'); return receipt;
  }
  if (operation === 'pages.build.request') {
    const build = await mutation(root + '/pages/builds', 'POST');
    if (!record(build) || build.status !== 'queued') fail('RESPONSE_INVALID'); return receipt;
  }
  if (operation === 'pages.config.create' || operation === 'pages.config.update') {
    const configured = await mutation(root + '/pages', operation.endsWith('.create') ? 'POST' : 'PUT', { build_type: 'workflow' });
    if (operation === 'pages.config.create' && !record(configured)) fail('RESPONSE_INVALID'); return receipt;
  }
  if (operation === 'pages.publish') {
    if (!input.pages) fail('ARTIFACT_REQUIRED');
    await input.pages.assertAdmitted(); await controls.guard();
    return input.pages.withDeployment(selection, String(params.artifactRef), String(params.commitSha), controls, async artifact => {
      if (artifact.repositoryId !== selection.repositoryId || artifact.commitSha !== params.commitSha || !Number.isSafeInteger(artifact.artifactId) ||
        artifact.artifactId < 1 || artifact.pagesBuildVersion !== params.commitSha || !(artifact.oidcToken instanceof Uint8Array) ||
        artifact.oidcToken.byteLength < 1 || artifact.oidcToken.byteLength > 16384 || artifact.oidcToken.some(byte => byte < 33 || byte > 126)) fail('OIDC_REQUIRED');
      const response = await mutation(root + '/pages/deployments', 'POST', { artifact_id: artifact.artifactId,
        pages_build_version: artifact.pagesBuildVersion, oidc_token: Buffer.from(artifact.oidcToken).toString('ascii') });
      // Deployment IDs are strings in this endpoint; do not relay provider URLs.
      if (!record(response) || response.id !== params.commitSha) fail('RESPONSE_INVALID');
      return { ...receipt, resourceId: response.id };
    });
  }
  fail('REQUEST_INVALID');
}
