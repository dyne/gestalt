import type { GitHubProfile } from './github.ts';

export type GitHubRemote = Readonly<{ host: 'github.com'; owner: string; repository: string }>;
type Requirement = { permission: string; level: 'read' | 'write' | 'admin' };
export type GitHubDiagnostic = {
  identity: 'verified' | 'unknown' | 'mismatch'; repositoryRead: 'verified' | 'unknown'; writes: 'untested';
  reason: 'ok' | 'expired' | 'authentication-required' | 'permission-or-policy' | 'not-found-or-hidden' |
    'throttled' | 'offline' | 'cancelled' | 'identity-mismatch' | 'repository-mismatch' | 'malformed' | 'redirect';
  remediation: 'none' | 'replace-credential' | 'check-owner-repositories-approval-and-policy' | 'wait-before-retry' |
    'check-network' | 'retry' | 'rebind-repository';
  actorId: string | null; ownerId: string | null; repositoryId: string | null;
  requiredPermissions: Requirement[][] | null; retryAt: number | null; observedAt: number;
};
const permissions = new Set(['metadata', 'contents', 'issues', 'pull_requests', 'actions', 'workflows', 'pages', 'deployments', 'administration',
  'checks', 'statuses', 'discussions', 'packages', 'members', 'organization_administration']);
// Commas are AND, semicolons are alternative sets. Requirements describe the
// endpoint, never the token's actual grants. Unknown fields fail closed instead
// of forwarding arbitrary header text into diagnostics or granting capability.
export function parseGitHubPermissionRequirements(value: string | null): Requirement[][] | null {
  if (!value || value.length > 2048) return null;
  const groups = value.split(';'); if (groups.length > 8) return null;
  const result: Requirement[][] = [];
  for (const group of groups) {
    const members = group.split(','); if (members.length > 16) return null;
    const row: Requirement[] = [];
    for (const member of members) {
      const match = /^\s*([a-z_]+)\s*=\s*(read|write|admin)\s*$/.exec(member);
      if (!match || !permissions.has(match[1]!) || row.some(item => item.permission === match[1])) return null;
      row.push({ permission: match[1]!, level: match[2] as Requirement['level'] });
    }
    result.push(row);
  }
  return result;
}
export function validGitHubDiagnostic(value: unknown): value is GitHubDiagnostic {
  if (!record(value) || Object.keys(value).length !== 11 || !['identity', 'repositoryRead', 'writes', 'reason', 'remediation',
    'actorId', 'ownerId', 'repositoryId', 'requiredPermissions', 'retryAt', 'observedAt'].every(key => Object.hasOwn(value, key))) return false;
  const identifier = (item: unknown) => item === null || (typeof item === 'string' && /^[1-9][0-9]{0,19}$/.test(item));
  const timestamp = (item: unknown) => typeof item === 'number' && Number.isSafeInteger(item) && item >= 0 && item <= 8640000000000000;
  if (!['verified', 'unknown', 'mismatch'].includes(String(value.identity)) || !['verified', 'unknown'].includes(String(value.repositoryRead)) ||
    value.writes !== 'untested' || !['ok', 'expired', 'authentication-required', 'permission-or-policy', 'not-found-or-hidden', 'throttled', 'offline',
      'cancelled', 'identity-mismatch', 'repository-mismatch', 'malformed', 'redirect'].includes(String(value.reason)) ||
    !['none', 'replace-credential', 'check-owner-repositories-approval-and-policy', 'wait-before-retry', 'check-network', 'retry', 'rebind-repository'].includes(String(value.remediation)) ||
    !identifier(value.actorId) || !identifier(value.ownerId) || !identifier(value.repositoryId) ||
    !timestamp(value.observedAt) || (value.retryAt !== null && !timestamp(value.retryAt))) return false;
  if (value.requiredPermissions === null) return true;
  return Array.isArray(value.requiredPermissions) && value.requiredPermissions.length > 0 && value.requiredPermissions.length <= 8 &&
    value.requiredPermissions.every(group => Array.isArray(group) && group.length > 0 && group.length <= 16 && group.every(item => record(item) &&
      Object.keys(item).length === 2 && typeof item.permission === 'string' && permissions.has(item.permission) && ['read', 'write', 'admin'].includes(String(item.level))));
}
const id = (value: unknown) => Number.isSafeInteger(value) && Number(value) > 0 ? String(value) : null;
const record = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value);
export const gitHubPathPart = (value: string) => /^[A-Za-z0-9_.-]{1,100}$/.test(value) && value !== '.' && value !== '..';

// get is the host's current-slot dispatch: fixed origin, GET-only, redirect
// refusal and protected-floor checking. No response bodies/errors are returned.
export async function inspectGitHubReadOnly(remote: GitHubRemote, profile: GitHubProfile,
  get: (path: string, signal: AbortSignal) => Promise<Response>, signal: AbortSignal, now: () => number = Date.now): Promise<GitHubDiagnostic> {
  const result: GitHubDiagnostic = { identity: 'unknown', repositoryRead: 'unknown', writes: 'untested', reason: 'offline',
    remediation: 'check-network', actorId: null, ownerId: null, repositoryId: null, requiredPermissions: null, retryAt: null, observedAt: now() };
  if (profile.expiresAt !== null && profile.expiresAt <= now()) return { ...result, reason: 'expired', remediation: 'replace-credential' };
  if (remote.host !== 'github.com' || !gitHubPathPart(remote.owner) || !gitHubPathPart(remote.repository))
    return { ...result, reason: 'malformed', remediation: 'rebind-repository' };
  async function probe(path: string): Promise<unknown | null> {
    if (signal.aborted) { result.reason = 'cancelled'; result.remediation = 'retry'; return null; }
    let response: Response;
    try { response = await get(path, signal); }
    catch { result.reason = signal.aborted ? 'cancelled' : 'offline'; result.remediation = signal.aborted ? 'retry' : 'check-network'; return null; }
    result.observedAt = now();
    result.requiredPermissions = parseGitHubPermissionRequirements(response.headers.get('X-Accepted-GitHub-Permissions'));
    if (response.status !== 200 || response.redirected) {
      await response.body?.cancel().catch(() => {});
      if (response.redirected || (response.status >= 300 && response.status < 400)) { result.reason = 'redirect'; result.remediation = 'rebind-repository'; }
      else if (response.status === 401) { result.reason = 'authentication-required'; result.remediation = 'replace-credential'; }
      else if (response.status === 429 || (response.status === 403 &&
        (response.headers.get('x-ratelimit-remaining') === '0' || response.headers.has('retry-after')))) {
        result.reason = 'throttled'; result.remediation = 'wait-before-retry';
        const after = response.headers.get('retry-after'), reset = response.headers.get('x-ratelimit-reset');
        const seconds = after && /^\d{1,6}$/.test(after) ? Number(after) : null;
        const resetAt = reset && /^\d{1,12}$/.test(reset) ? Number(reset) * 1000 : null;
        result.retryAt = seconds !== null ? now() + seconds * 1000 : resetAt !== null && resetAt > now() ? resetAt : now() + 60000;
      } else if (response.status === 403) { result.reason = 'permission-or-policy'; result.remediation = 'check-owner-repositories-approval-and-policy'; }
      else if (response.status === 404) { result.reason = 'not-found-or-hidden'; result.remediation = 'check-owner-repositories-approval-and-policy'; }
      else { result.reason = 'offline'; result.remediation = 'retry'; }
      return null;
    }
    try {
      if (!response.body) throw Error();
      const reader = response.body.getReader(), chunks: Uint8Array[] = []; let size = 0;
      try {
        for (;;) { const { done, value } = await reader.read(); if (done) break;
          size += value.byteLength; if (size > 262144) throw Error(); chunks.push(value); }
        return JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown;
      } finally { await reader.cancel().catch(() => {}); reader.releaseLock(); }
    } catch { result.reason = 'malformed'; result.remediation = 'retry'; return null; }
  }
  const user = await probe('/user'); if (user === null) return result;
  if (!record(user) || !id(user.id)) return { ...result, reason: 'malformed', remediation: 'retry' };
  if (id(user.id) !== profile.actorId) return { ...result, identity: 'mismatch', reason: 'identity-mismatch', remediation: 'replace-credential' };
  result.identity = 'verified'; result.actorId = profile.actorId;
  const repository = await probe('/repos/' + encodeURIComponent(remote.owner) + '/' + encodeURIComponent(remote.repository));
  if (repository === null) return result;
  if (!record(repository) || !id(repository.id) || !record(repository.owner) || !id(repository.owner.id))
    return { ...result, reason: 'malformed', remediation: 'retry' };
  if (id(repository.owner.id) !== profile.ownerId || !profile.repositoryIds.includes(id(repository.id)!))
    return { ...result, reason: 'repository-mismatch', remediation: 'rebind-repository' };
  return { ...result, repositoryRead: 'verified', reason: 'ok', remediation: 'none', ownerId: profile.ownerId, repositoryId: id(repository.id) };
}
