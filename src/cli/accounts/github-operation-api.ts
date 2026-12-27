import { AccountStoreError } from './registry.ts';
import type { AccountMetadata, openPrivateAccountRegistry } from './registry.ts';
import type { GitHubNativeCredentials } from './github-input.ts';
import type { GitHubResolvedSelection } from './github-repositories.ts';
import type { GitHubOperationRequest, GitHubOperationReceipt, HostGitHubOperationApi } from './github-operations.ts';
import { gitHubPathPart } from './github-diagnostics.ts';
import { stripVTControlCharacters } from 'node:util';
import { executeGitHubMatrixOperation } from './github-operation-endpoints.ts';
import type { HostGitHubLogArtifact, HostGitHubPagesArtifact } from './github-operation-endpoints.ts';

const record = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value);
const id = (value: unknown) => Number.isSafeInteger(value) && Number(value) > 0 ? String(value) : null;
const nodeId = (value: unknown): value is string => typeof value === 'string' && /^[A-Za-z0-9_=-]{1,256}$/.test(value);
const issueFields = 'id databaseId number state repository { databaseId owner { id } }';
function fail(code: string): never { throw new AccountStoreError(code); }
async function json(response: Response): Promise<unknown> {
  if (!response.body) fail('RESPONSE_INVALID');
  const reader = response.body.getReader(), chunks: Uint8Array[] = []; let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read(); if (done) break;
      size += value.byteLength; if (size > 262144) fail('RESPONSE_INVALID'); chunks.push(value);
    }
    return JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown;
  } finally { await reader.cancel().catch(() => {}); reader.releaseLock(); }
}

// A typed adapter, deliberately independent of gh, environment/config, shell,
// aliases and extensions. request/native/locator are private host dependencies.
// Only allowlisted scalar metadata leaves this boundary. Remote bodies, headers,
// URLs, errors, text and credentials never reach the caller or journal.
export function createHostGitHubOperationApi(options: {
  registry: Awaited<ReturnType<typeof openPrivateAccountRegistry>>; native: GitHubNativeCredentials;
  locateRepository(repositoryId: string): Promise<{ owner: string; repository: string }>;
  request?: typeof fetch;
  logs?: HostGitHubLogArtifact; pages?: HostGitHubPagesArtifact;
}): HostGitHubOperationApi {
  const request = options.request ?? fetch;
  async function admitted() {
    if (!options.native.withCredential) fail('ISOLATION_UNPROVEN');
    await options.native.assertAdmitted();
  }
  async function run(selection: Readonly<GitHubResolvedSelection>, command: GitHubOperationRequest,
    controls: { signal: AbortSignal; guard(): Promise<void>; dispatch?: () => Promise<void> }, reconcile: boolean): Promise<GitHubOperationReceipt> {
    await admitted();
    if (selection.host !== 'github.com') fail('SCOPE_MISMATCH');
    const snapshot = await options.registry.snapshot();
    const account = snapshot.accounts.find(item => item.accountRef === selection.accountRef && item.kind === 'github' && item.status === 'active');
    if (!account || account.credentialGeneration !== selection.credentialGeneration || account.sessionEpoch !== selection.sessionEpoch) fail('CREDENTIAL_STALE');
    const pinned: Readonly<AccountMetadata> = Object.freeze({ ...account });
    const location = await options.locateRepository(selection.repositoryId);
    if (!gitHubPathPart(location.owner) || !gitHubPathPart(location.repository)) fail('SCOPE_MISMATCH');
    const root = '/repos/' + encodeURIComponent(location.owner) + '/' + encodeURIComponent(location.repository);
    async function send(path: string, method: 'GET' | 'POST' | 'PUT' | 'DELETE', body?: string, mutating = method !== 'GET'): Promise<Response> {
      await admitted(); await controls.guard();
      return options.native.withCredential!(pinned, async token => {
        if (token.byteLength < 1 || token.byteLength > 512 || token.some(byte => byte < 33 || byte > 126)) fail('CREDENTIAL_STALE');
        if (mutating) { if (!controls.dispatch) fail('REQUEST_INVALID'); await controls.dispatch(); }
        await controls.guard();
        if (controls.signal.aborted) fail('CANCELLED');
        const response = await request('https://api.github.com' + path, { method, signal: controls.signal, redirect: 'manual',
          credentials: 'omit', cache: 'no-store', referrerPolicy: 'no-referrer',
          headers: { Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2026-03-10',
            'User-Agent': 'Gestalt-GitHub-Operation-Broker', Authorization: 'Bearer ' + Buffer.from(token).toString('ascii'),
            ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) }, ...(body === undefined ? {} : { body }) });
        try { await controls.guard(); }
        catch (error) { await response.body?.cancel().catch(() => {}); throw error; }
        if (response.redirected || (response.status >= 300 && response.status < 400)) {
          await response.body?.cancel().catch(() => {}); fail('REDIRECT_DENIED');
        }
        if (!response.ok) { await response.body?.cancel().catch(() => {}); fail('REMOTE_DENIED'); }
        if (method === 'GET' && response.status !== 200) { await response.body?.cancel().catch(() => {}); fail('RESPONSE_INVALID'); }
        return response;
      });
    }
    const repository = await json(await send(root, 'GET'));
    if (!record(repository) || id(repository.id) !== selection.repositoryId || !record(repository.owner) || id(repository.owner.id) !== selection.ownerId)
      fail('SCOPE_MISMATCH');
    if (!['issue.read', 'issue.close', 'issue.reopen', 'actions.run.read', 'actions.run.cancel'].includes(command.operation))
      return executeGitHubMatrixOperation({ selection, command, root, repository, controls, reconcile,
        ...(options.logs ? { logs: options.logs } : {}), ...(options.pages ? { pages: options.pages } : {}),
        transport: { json, send: (path, method, body, mutating) => send(path, method, body === undefined ? undefined : JSON.stringify(body), mutating),
          async sanitizeLog(log) {
            if (!record(log) || typeof log.text !== 'string' || Buffer.byteLength(log.text) > 262144 || typeof log.truncated !== 'boolean') fail('RESPONSE_INVALID');
            return options.native.withCredential!(pinned, async token => {
              if (!token.byteLength || token.byteLength > 512) fail('CREDENTIAL_STALE');
              await controls.guard();
              const normalized = stripVTControlCharacters(log.text)
                .replace(/[\p{Cc}\p{Cf}]/gu, char => /[\n\r\t]/.test(char) ? char : '');
              const text = normalized.split(Buffer.from(token).toString('ascii')).join('[redacted]')
                .replace(/(?:github_pat_|gh[pousr]_)[A-Za-z0-9_]+/gi, '[redacted]')
                .replace(/\bBearer[ \t]+[A-Za-z0-9._~+\/=-]+/gi, 'Bearer [redacted]')
                .replace(/\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\b/g, '[redacted]')
                .replace(/https?:\/\/[^\s]+/gi, '[remote URL removed]');
              const bytes = Buffer.from(text);
              return { text: bytes.subarray(0, 65532).toString('utf8'), truncated: log.truncated || bytes.byteLength > 65532 };
            });
          } } });
    const issue = command.operation.startsWith('issue.');
    const target = issue ? root + '/issues/' + command.target.number : root + '/actions/runs/' + command.target.id;
    function project(value: unknown): GitHubOperationReceipt {
      if (!record(value) || id(value.id) !== command.target.id) fail('TARGET_MISMATCH');
      if (issue) {
        // Issue endpoints also return PRs: never authorize one under issue grants.
        if (value.number !== command.target.number || Object.hasOwn(value, 'pull_request') || typeof value.state !== 'string' || !['open', 'closed'].includes(value.state)) fail('TARGET_MISMATCH');
        return { outcome: 'confirmed', targetId: command.target.id, state: value.state as 'open' | 'closed' };
      }
      if (!record(value.repository) || id(value.repository.id) !== selection.repositoryId || value.run_number !== command.target.number ||
        typeof value.status !== 'string' || !['queued', 'in_progress', 'completed'].includes(value.status)) fail('TARGET_MISMATCH');
      return { outcome: 'confirmed', targetId: command.target.id, state: value.status as 'queued' | 'in_progress' | 'completed' };
    }
    const observed = await json(await send(target, 'GET'));
    const current = project(observed);
    const desired = command.operation === 'issue.close' ? 'closed' : command.operation === 'issue.reopen' ? 'open' : null;
    if (reconcile) {
      // A completed run does not prove that our cancellation caused it. Leave
      // this non-idempotent outcome unknown; the broker never repeats the POST.
      return { ...current, outcome: desired !== null && current.state === desired ? 'confirmed' : 'unknown' };
    }
    if (command.operation === 'issue.read' || command.operation === 'actions.run.read') return current;
    if (desired !== null) {
      if (!record(observed) || !nodeId(observed.node_id) || !nodeId(repository.owner.node_id)) fail('TARGET_MISMATCH');
      const issueId = observed.node_id, ownerNodeId = repository.owner.node_id;
      function projectNode(value: unknown): GitHubOperationReceipt {
        if (!record(value) || value.id !== issueId || id(value.databaseId) !== command.target.id || value.number !== command.target.number ||
          !record(value.repository) || id(value.repository.databaseId) !== selection.repositoryId ||
          !record(value.repository.owner) || value.repository.owner.id !== ownerNodeId || typeof value.state !== 'string' || !['OPEN', 'CLOSED'].includes(value.state)) fail('TARGET_MISMATCH');
        return { outcome: 'confirmed', targetId: command.target.id, state: value.state === 'OPEN' ? 'open' : 'closed' };
      }
      async function graphql(query: string, mutation: boolean) {
        const response = await send('/graphql', 'POST', JSON.stringify({ query, variables: { id: issueId } }), mutation);
        if (response.status !== 200) { await response.body?.cancel().catch(() => {}); fail('RESPONSE_INVALID'); }
        const value = await json(response);
        if (!record(value) || Object.hasOwn(value, 'errors') || !record(value.data)) fail('REMOTE_DENIED');
        return value.data;
      }
      // Check present repository/owner membership by immutable global node ID.
      // GitHub has no atomic repository predicate on closeIssue/reopenIssue:
      // a simultaneous provider-side transfer remains a documented race. A
      // changed postcondition is unknown, never retried under another scope.
      const checked = await graphql('query GestaltIssueTarget($id: ID!) { node(id: $id) { ... on Issue { ' + issueFields + ' } } }', false);
      projectNode(checked.node);
      const mutation = desired === 'closed' ? 'closeIssue' : 'reopenIssue';
      const result = await graphql('mutation GestaltIssueState($id: ID!) { ' + mutation + '(input: { issueId: $id }) { issue { ' + issueFields + ' } } }', true);
      if (!record(result[mutation])) fail('RESPONSE_INVALID');
      const projected = projectNode(result[mutation].issue);
      if (projected.state !== desired) fail('RESPONSE_INVALID');
      return projected;
    }
    if (command.operation !== 'actions.run.cancel') fail('REQUEST_INVALID');
    const response = await send(target + '/cancel', 'POST'); await response.body?.cancel().catch(() => {});
    if (response.status !== 202) fail('RESPONSE_INVALID');
    return { outcome: 'confirmed', targetId: command.target.id, state: null };
  }
  return { assertAdmitted: admitted,
    execute: (selection, command, controls) => run(selection, command, controls, false),
    reconcile: (selection, command, controls) => run(selection, command, controls, true) };
}
