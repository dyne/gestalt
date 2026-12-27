import { AccountStoreError } from './registry.ts';

export type GitHubPermission = 'metadata' | 'issues' | 'pull_requests' | 'contents' | 'actions' | 'workflows' | 'deployments' | 'pages' | 'administration';
export type GitHubGrant = Readonly<{ permission: GitHubPermission; level: 'read' | 'write' }>;
export type GitHubOperationAuthorization = Readonly<{
  permissions: Readonly<Partial<Record<GitHubPermission, 'read' | 'write'>>>;
  elevatedPages: boolean; artifact: boolean; oidc: boolean;
}>;
type Target = 'issue' | 'pull-request' | 'run' | 'workflow' | 'repository' | 'deployment' | 'pages-build';
type Fields = Readonly<Record<string, (value: unknown) => boolean>>;
type Definition = Readonly<{
  target: Target; write: boolean; grants: readonly GitHubGrant[]; fields: Fields;
  elevation: boolean; artifact: boolean; oidc: boolean; unavailable: boolean;
}>;
const text = (value: unknown, limit: number) => typeof value === 'string' && value.length > 0 &&
  Buffer.byteLength(value) <= limit && !/[\p{Cc}]/u.test(value.replace(/[\n\r\t]/g, '')) &&
  !/(?:github_pat_|gh[pousr]_|Bearer\s|-----BEGIN .*PRIVATE KEY)/i.test(value);
const title = (value: unknown) => text(value, 256);
const body = (value: unknown) => text(value, 16384);
export const gitHubCommitSha = (value: unknown): value is string => typeof value === 'string' && /^[0-9a-f]{40}$/.test(value);
export const gitHubOperationId = (value: unknown): value is string => typeof value === 'string' && /^[1-9][0-9]{0,19}$/.test(value);
export const gitHubRequestRef = (value: unknown): value is string => typeof value === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(value);
export const gitHubBranch = (value: unknown): value is string => typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9._/-]{0,199}$/.test(value) &&
  !value.includes('..') && !value.includes('//') && !value.endsWith('/') && !value.endsWith('.') &&
  value.split('/').every(part => !part.startsWith('.') && !part.endsWith('.lock'));
const positive = (value: unknown) => Number.isSafeInteger(value) && Number(value) > 0;
const oneOf = (...values: unknown[]) => (value: unknown) => values.includes(value);
const bool = (value: unknown) => typeof value === 'boolean';
const definition = (target: Target, write: boolean, grants: GitHubGrant[], fields: Fields = {}, extra: Partial<Definition> = {}): Definition =>
  Object.freeze({ target, write, grants: Object.freeze(grants.map(grant => Object.freeze(grant))), fields: Object.freeze(fields),
    elevation: false, artifact: false, oidc: false, unavailable: false, ...extra });
const grant = (permission: GitHubPermission, level: 'read' | 'write'): GitHubGrant => ({ permission, level });
const issues = (write: boolean, fields: Fields = {}, target: Target = 'issue') => definition(target, write, [grant('issues', write ? 'write' : 'read')], fields);
const pulls = (write: boolean, fields: Fields = {}, target: Target = 'pull-request') => definition(target, write, [grant('pull_requests', write ? 'write' : 'read')], fields);
const actions = (write: boolean, fields: Fields = {}, target: Target = 'run') => definition(target, write, [grant('actions', write ? 'write' : 'read')], fields);
const pages = (write: boolean, fields: Fields = {}, target: Target = 'repository') => definition(target, write, [grant('pages', write ? 'write' : 'read')], fields);
const pinnedBranch = { branch: gitHubBranch, commitSha: gitHubCommitSha };
const configuration = definition('repository', true, [grant('pages', 'write'), grant('administration', 'write')], {}, { elevation: true });

export const gitHubOperationMatrix = Object.freeze({
  'issue.read': issues(false), 'issue.close': issues(true), 'issue.reopen': issues(true),
  'issue.create': issues(true, { title, body }, 'repository'), 'issue.update': issues(true, { title, body }),
  'issue.comment': issues(true, { body }), 'issue.delete': issues(true),
  'pr.read': pulls(false), 'pr.create': definition('repository', true, [grant('pull_requests', 'write'), grant('contents', 'read')], { title, body, base: gitHubBranch, baseSha: gitHubCommitSha,
    head: gitHubBranch, headSha: gitHubCommitSha, draft: bool }),
  'pr.update': pulls(true, { title, body }), 'pr.close': pulls(true), 'pr.reopen': pulls(true),
  'pr.merge': definition('pull-request', true, [grant('pull_requests', 'write'), grant('contents', 'write')], { headSha: gitHubCommitSha, method: oneOf('MERGE', 'SQUASH', 'REBASE') }),
  'pr.comment': pulls(true, { body }), 'pr.review': pulls(true, { body, headSha: gitHubCommitSha, event: oneOf('APPROVE', 'REQUEST_CHANGES', 'COMMENT') }),
  'actions.run.read': actions(false), 'actions.run.cancel': actions(true),
  'actions.run.logs': actions(false, { attempt: positive }),
  'actions.run.rerun': actions(true, { attempt: positive }), 'actions.run.rerun-failed': actions(true, { attempt: positive }),
  'workflow.read': actions(false, {}, 'workflow'), 'workflow.enable': actions(true, {}, 'workflow'),
  'workflow.disable': actions(true, {}, 'workflow'), 'workflow.dispatch': definition('workflow', true, [grant('actions', 'write'), grant('contents', 'read')], pinnedBranch),
  'workflow.file.update': definition('repository', true, [grant('contents', 'write'), grant('workflows', 'write')], {
    ...pinnedBranch, file: value => typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9_-]{0,99}\.ya?ml$/.test(value),
    blobSha: gitHubCommitSha, content: body, message: title,
  }),
  'deployment.read': definition('deployment', false, [grant('deployments', 'read')]),
  'deployment.create': definition('repository', true, [grant('deployments', 'write')], { commitSha: gitHubCommitSha, environment: title }),
  'deployment.status': definition('deployment', true, [grant('deployments', 'write')], { state: oneOf('error', 'failure', 'inactive', 'in_progress', 'queued', 'pending', 'success') }),
  'deployment.delete': definition('deployment', true, [grant('deployments', 'write')]),
  'pages.read': pages(false), 'pages.build.read': pages(false, { commitSha: gitHubCommitSha }, 'pages-build'), 'pages.build.request': pages(true),
  'pages.publish': definition('repository', true, [grant('pages', 'write')], { artifactRef: gitHubRequestRef, commitSha: gitHubCommitSha }, { artifact: true, oidc: true }),
  'pages.config.create': configuration, 'pages.config.update': configuration,
  // The PAT adapter has no separately authorized matching App implementation.
  'checks.read': definition('repository', false, [], {}, { unavailable: true }),
});
export type GitHubOperation = keyof typeof gitHubOperationMatrix;
export type GitHubOperationTarget = Readonly<{ id: string; number?: number }>;
export type GitHubOperationParameters = Readonly<Record<string, string | number | boolean>>;
export type GitHubOperationRequest = Readonly<{
  requestRef: string; operation: GitHubOperation; target: GitHubOperationTarget; parameters?: GitHubOperationParameters;
}>;
function fail(code: string): never { throw new AccountStoreError(code); }
function object(input: unknown): input is Record<string, unknown> { return input !== null && typeof input === 'object' && !Array.isArray(input); }
function keys(input: Record<string, unknown>, expected: string[]) { return Object.keys(input).length === expected.length && expected.every(key => Object.hasOwn(input, key)); }
export function parseGitHubOperationRequest(input: unknown): GitHubOperationRequest {
  if (!object(input) || typeof input.operation !== 'string' || !Object.hasOwn(gitHubOperationMatrix, input.operation) || !gitHubRequestRef(input.requestRef)) fail('REQUEST_INVALID');
  const spec = gitHubOperationMatrix[input.operation as GitHubOperation];
  const fields = Object.keys(spec.fields), numbered = ['issue', 'pull-request', 'run'].includes(spec.target);
  if (!keys(input, fields.length ? ['requestRef', 'operation', 'target', 'parameters'] : ['requestRef', 'operation', 'target']) ||
    !object(input.target) || !keys(input.target, numbered ? ['id', 'number'] : ['id']) || !gitHubOperationId(input.target.id) ||
    (numbered && !positive(input.target.number))) fail('REQUEST_INVALID');
  if (fields.length) {
    const parameters = input.parameters;
    if (!object(parameters) || !keys(parameters, fields) || fields.some(field => !spec.fields[field]!(parameters[field]))) fail('REQUEST_INVALID');
  }
  const request = structuredClone(input) as GitHubOperationRequest;
  Object.freeze(request.target); if (request.parameters) Object.freeze(request.parameters); return Object.freeze(request);
}
export function enforceGitHubOperationAuthorization(value: unknown, operation: GitHubOperation): void {
  const spec = gitHubOperationMatrix[operation];
  if (spec.unavailable) fail('APP_REQUIRED');
  if (!object(value) || !keys(value, ['permissions', 'elevatedPages', 'artifact', 'oidc']) || !object(value.permissions) ||
    typeof value.elevatedPages !== 'boolean' || typeof value.artifact !== 'boolean' || typeof value.oidc !== 'boolean' ||
    Object.entries(value.permissions).some(([permission, level]) => !['metadata', 'issues', 'pull_requests', 'contents', 'actions', 'workflows', 'deployments', 'pages', 'administration'].includes(permission) || typeof level !== 'string' || !['read', 'write'].includes(level))) fail('PERMISSION_REQUIRED');
  for (const required of [{ permission: 'metadata', level: 'read' }, ...spec.grants]) {
    const level = value.permissions[required.permission];
    if (!Object.hasOwn(value.permissions, required.permission) || (level !== 'write' && !(level === 'read' && required.level === 'read'))) fail('PERMISSION_REQUIRED');
  }
  if (spec.elevation && !value.elevatedPages) fail('ELEVATION_REQUIRED');
  if (spec.artifact && !value.artifact) fail('ARTIFACT_REQUIRED');
  if (spec.oidc && !value.oidc) fail('OIDC_REQUIRED');
}
