import { randomUUID } from 'node:crypto';
import { AccountStoreError } from './registry.ts';
import type { AccountMetadata, openPrivateAccountRegistry } from './registry.ts';
import { createAccountLifecycle } from './lifecycle.ts';
import type { LifecycleVaultBackend } from './lifecycle.ts';
import type { GitHubRemote, GitHubDiagnostic } from './github-diagnostics.ts';

type Registry = Awaited<ReturnType<typeof openPrivateAccountRegistry>>;
type Lifecycle = ReturnType<typeof createAccountLifecycle>;
type Operation = 'add' | 'replace' | 'rename' | 'default' | 'forget' | 'list' | 'status' | 'reminders';
export type GitHubProfile = Readonly<{
  host: 'github.com'; actorId: string; ownerId: string; repositoryIds: readonly string[];
  expiresAt: number | null; expirationSource: 'github-header' | 'unknown'; lastCheckedAt: number;
}>;
export type GitHubEnrollmentContext = Readonly<{
  attemptRef: string; nonce: string; accountRef: string | null; principalRef: string;
  ownerId: string; repositoryIds: readonly string[]; expiresAt: number;
}>;
export type HostGitHubCandidate = {
  inspect(): Promise<unknown>;
  // Bind the immutable verified profile AND private token to L2 native staging
  // for exactly this callback. No mutation of an active slot is permitted.
  activate<T>(profile: GitHubProfile, operation: () => Promise<T>): Promise<T>;
  close(): Promise<void>;
};
export type HostGitHubProvider = {
  assertAdmitted(): Promise<void>;
  begin(context: GitHubEnrollmentContext, signal: AbortSignal): Promise<HostGitHubCandidate>;
  // Read only the protected current slot, enforce the complete account floor at
  // dispatch, and return no token/provider response. Never use registry backups.
  profile(account: Readonly<AccountMetadata>): Promise<unknown>;
  probe?(account: Readonly<AccountMetadata>, profile: GitHubProfile, remote: GitHubRemote, signal: AbortSignal): Promise<GitHubDiagnostic>;
};
export type GitHubReminder = { accountRef: string; credentialGeneration: number; days: 14 | 7 | 1 | 0; expiresAt: number };
const ref = (value: unknown): value is string => typeof value === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(value);
export const gitHubId = (value: unknown): value is string => typeof value === 'string' && /^[1-9][0-9]{0,19}$/.test(value);
const label = (value: unknown): value is string => typeof value === 'string' && value.trim().length > 0 &&
  [...value].length <= 128 && !/[\p{Cc}]/u.test(value);
const object = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value);
const exact = (value: unknown, keys: string[]): value is Record<string, unknown> => object(value) &&
  Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
const time = (value: unknown): value is number => Number.isSafeInteger(value) && Number(value) >= 0 && Number(value) <= 8640000000000000;
const repositories = (value: unknown): value is string[] => Array.isArray(value) && value.length > 0 && value.length <= 100 &&
  value.every(gitHubId) && new Set(value).size === value.length;
function fail(code: string): never { throw new AccountStoreError(code); }
const codes = new Set(['REQUEST_INVALID', 'CALLER_DENIED', 'ACCOUNT_UNAVAILABLE', 'VAULT_UNAVAILABLE', 'ISOLATION_UNPROVEN',
  'PRINCIPAL_MISMATCH', 'PRINCIPAL_EXISTS', 'LABEL_EXISTS', 'REQUEST_CONFLICT', 'SCOPE_MISMATCH', 'CREDENTIAL_STALE',
  'REVOKED', 'OUTCOME_UNKNOWN', 'STATE_EXHAUSTED', 'AUTH_FAILED', 'AUTH_CANCELLED', 'AUTH_TIMEOUT', 'AUTH_EXPIRED',
    'REGISTRY_BUSY', 'REGISTRY_CLOSED', 'REGISTRY_UNAVAILABLE', 'REGISTRY_LIMIT', 'INPUT_UNAVAILABLE', 'BINDING_INVALID']);
async function bounded<T>(operation: () => Promise<T>): Promise<T> {
  try { return await operation(); }
  catch (error) { return fail(error instanceof AccountStoreError && codes.has(error.code) ? error.code : 'AUTH_FAILED'); }
}
export function validGitHubProfile(value: unknown): value is GitHubProfile {
  return exact(value, ['host', 'actorId', 'ownerId', 'repositoryIds', 'expiresAt', 'expirationSource', 'lastCheckedAt']) &&
    value.host === 'github.com' && gitHubId(value.actorId) && gitHubId(value.ownerId) && repositories(value.repositoryIds) &&
    time(value.lastCheckedAt) && (value.expiresAt === null ? value.expirationSource === 'unknown' :
      time(value.expiresAt) && value.expirationSource === 'github-header');
}

// Host management only. authorize is derived from the private caller channel.
// Requests contain metadata, never credentials, caller proofs, URLs or backends.
export function createGitHubAccountManager(options: {
  registry: Registry; vault: LifecycleVaultBackend; brokerRef: string;
  lifecycle?: Lifecycle; sessions: Parameters<typeof createAccountLifecycle>[3];
  authorize(operation: Operation, accountRef: string | null): Promise<void>;
  provider?: HostGitHubProvider; now?: () => number; inputTimeoutMs?: number;
}) {
  const { registry, provider } = options;
  const lifecycle = options.lifecycle ?? createAccountLifecycle(registry, options.vault, options.brokerRef, options.sessions);
  const now = options.now ?? Date.now, timeout = options.inputTimeoutMs ?? 300000;
  if (!Number.isSafeInteger(timeout) || timeout < 1 || timeout > 600000) fail('REQUEST_INVALID');
  async function authorized(operation: Operation, accountRef: string | null) {
    try { await options.authorize(operation, accountRef); } catch { fail('CALLER_DENIED'); }
  }
  async function admitted() {
    if (!provider) fail('ISOLATION_UNPROVEN');
    try { await provider.assertAdmitted(); } catch { fail('ISOLATION_UNPROVEN'); }
    return provider;
  }
  async function account(accountRef: unknown) {
    if (!ref(accountRef)) fail('REQUEST_INVALID');
    const snapshot = await registry.snapshot();
    const row = snapshot.accounts.find(item => item.accountRef === accountRef && item.kind === 'github' && item.status !== 'forgotten');
    if (!row) fail('ACCOUNT_UNAVAILABLE');
    return row;
  }
  async function profile(row: AccountMetadata): Promise<GitHubProfile> {
    const host = await admitted(), lease = await lifecycle.lease(row.accountRef);
    try {
      if (row.principalRef !== lease.principalRef || row.credentialGeneration !== lease.credentialGeneration || row.sessionEpoch !== lease.sessionEpoch)
        fail('CREDENTIAL_STALE');
      const observed = await lifecycle.withLease(lease, async () => {
        const value = await host.profile(Object.freeze({ ...row }));
        if (!exact(value, ['accountRef', 'principalRef', 'credentialGeneration', 'sessionEpoch', 'profile']) ||
          value.accountRef !== row.accountRef || value.principalRef !== row.principalRef ||
          value.credentialGeneration !== row.credentialGeneration || value.sessionEpoch !== row.sessionEpoch ||
          !validGitHubProfile(value.profile)) fail('CREDENTIAL_STALE');
        return structuredClone(value.profile);
      });
      await admitted();
      return await lifecycle.withLease(lease, async () => observed);
    } finally { lifecycle.releaseLease(lease); }
  }
  async function enroll(row: AccountMetadata | null, displayLabel: string | null, ownerId: string, repositoryIds: string[], signal?: AbortSignal) {
    const operation = row ? 'replace' : 'add', host = await admitted();
    const previous = row ? await profile(row) : null;
    if (previous && (ownerId !== previous.ownerId || repositoryIds.some(id => !previous.repositoryIds.includes(id)))) fail('SCOPE_MISMATCH');
    const context: GitHubEnrollmentContext = Object.freeze({ attemptRef: randomUUID(), nonce: randomUUID(),
      accountRef: row?.accountRef ?? null, principalRef: row?.principalRef ?? randomUUID(), ownerId,
      repositoryIds: Object.freeze([...repositoryIds]), expiresAt: now() + timeout });
    const abort = new AbortController(); let reason = 'AUTH_CANCELLED', candidate: HostGitHubCandidate | undefined;
    let replacementLease: Awaited<ReturnType<Lifecycle['lease']>> | undefined;
    const cancel = () => abort.abort();
    signal?.addEventListener('abort', cancel, { once: true }); if (signal?.aborted) cancel();
    const timer = setTimeout(() => { reason = 'AUTH_TIMEOUT'; abort.abort(); }, timeout);
    let rejectAbort!: () => void;
    const stopped = new Promise<never>((_, reject) => {
      rejectAbort = () => reject(new AccountStoreError(reason));
      abort.signal.addEventListener('abort', rejectAbort, { once: true }); if (abort.signal.aborted) rejectAbort();
    });
    void stopped.catch(() => {});
    function check() { if (abort.signal.aborted) fail(reason); if (now() >= context.expiresAt) fail('AUTH_TIMEOUT'); }
    try {
      check();
      const opening = host.begin(context, abort.signal).then(async value => {
        if (abort.signal.aborted) { await value.close().catch(() => {}); fail(reason); }
        candidate = value; return value;
      });
      candidate = await Promise.race([opening, stopped]);
      const value = await Promise.race([candidate.inspect(), stopped]);
      check();
      if (!exact(value, ['attemptRef', 'nonce', 'profile']) || value.attemptRef !== context.attemptRef || value.nonce !== context.nonce ||
        !validGitHubProfile(value.profile)) fail('AUTH_FAILED');
      const verified = structuredClone(value.profile);
      if (verified.lastCheckedAt > now() || verified.lastCheckedAt < context.expiresAt - timeout ||
        (verified.expiresAt !== null && verified.expiresAt <= now())) fail('AUTH_EXPIRED');
      if (verified.ownerId !== ownerId || verified.repositoryIds.length !== repositoryIds.length ||
        verified.repositoryIds.some(id => !repositoryIds.includes(id))) fail('SCOPE_MISMATCH');
      if (previous && verified.actorId !== previous.actorId) fail('PRINCIPAL_MISMATCH');
      const pinned = Object.freeze({ ...verified, repositoryIds: Object.freeze([...verified.repositoryIds]) });
      if (row) {
        replacementLease = await lifecycle.lease(row.accountRef);
        if (replacementLease.credentialGeneration !== row.credentialGeneration || replacementLease.sessionEpoch !== row.sessionEpoch)
          fail('CREDENTIAL_STALE');
      }
      async function validateDispatch() {
        check(); await authorized(operation, row?.accountRef ?? null); await admitted(); check();
        if (row) {
          const current = await account(row.accountRef);
          if (current.credentialGeneration !== row.credentialGeneration || current.sessionEpoch !== row.sessionEpoch || current.principalRef !== row.principalRef)
            fail('CREDENTIAL_STALE');
          const currentProfile = await profile(current);
          if (currentProfile.actorId !== pinned.actorId || currentProfile.ownerId !== pinned.ownerId ||
            pinned.repositoryIds.some(id => !currentProfile.repositoryIds.includes(id))) fail('SCOPE_MISMATCH');
        }
        if (pinned.expiresAt !== null && pinned.expiresAt <= now()) fail('AUTH_EXPIRED'); check();
      }
      await validateDispatch();
      let open = true, adapterError: unknown, work: Promise<unknown> | undefined, callback: Promise<void> | undefined;
      try {
        await candidate.activate(pinned, async () => {
          if (!open || callback) fail('REQUEST_CONFLICT');
          callback = (async () => {
            await validateDispatch();
            // L2 owns the durable commit point; finish reconciliation once
            // dispatched, even if a UI cancels after staging begins.
            clearTimeout(timer); signal?.removeEventListener('abort', cancel);
            work = replacementLease ? lifecycle.refresh(replacementLease) : lifecycle.enroll({ principalRef: context.principalRef, kind: 'github', label: displayLabel! });
            void work.catch(() => {}); await work;
          })();
          void callback.catch(() => {}); await callback;
        });
      } catch (error) { adapterError = error; }
      finally { open = false; }
      if (callback) await callback;
      if (!work) { if (adapterError) throw adapterError; fail('AUTH_FAILED'); }
      const result = await work;
      if (adapterError) fail('OUTCOME_UNKNOWN');
      return result;
    } finally {
      clearTimeout(timer); signal?.removeEventListener('abort', cancel);
      abort.signal.removeEventListener('abort', rejectAbort); abort.abort();
      if (replacementLease) lifecycle.releaseLease(replacementLease);
      await candidate?.close().catch(() => {});
    }
  }
  function selection(input: unknown, keys: string[]) {
    if (!exact(input, keys) || !gitHubId(input.ownerId) || !repositories(input.repositoryIds)) fail('REQUEST_INVALID');
    return { ownerId: input.ownerId, repositoryIds: [...input.repositoryIds] };
  }
  return {
    add(input: { label: string; ownerId: string; repositoryIds: string[] }, signal?: AbortSignal) { return bounded(async () => {
      const scope = selection(input, ['label', 'ownerId', 'repositoryIds']);
      if (!label(input.label)) fail('REQUEST_INVALID'); const displayLabel = input.label;
      await authorized('add', null); return enroll(null, displayLabel, scope.ownerId, scope.repositoryIds, signal);
    }); },
    replace(input: { accountRef: string; ownerId: string; repositoryIds: string[] }, signal?: AbortSignal) { return bounded(async () => {
      const scope = selection(input, ['accountRef', 'ownerId', 'repositoryIds']);
      if (!ref(input.accountRef)) fail('REQUEST_INVALID'); const accountRef = input.accountRef;
      await authorized('replace', accountRef); return enroll(await account(accountRef), null, scope.ownerId, scope.repositoryIds, signal);
    }); },
    rename(input: { accountRef: string; label: string }) { return bounded(async () => {
      if (!exact(input, ['accountRef', 'label']) || !ref(input.accountRef) || !label(input.label)) fail('REQUEST_INVALID');
      const request = structuredClone(input); await authorized('rename', request.accountRef); await account(request.accountRef);
      const row = await registry.rename(request.accountRef, request.label); return { accountRef: row.accountRef, label: row.label };
    }); },
    setDefault(input: { accountRef: string | null }) { return bounded(async () => {
      if (!exact(input, ['accountRef']) || !(input.accountRef === null || ref(input.accountRef))) fail('REQUEST_INVALID');
      const accountRef = input.accountRef; await authorized('default', accountRef);
      if (accountRef !== null) await account(accountRef); await registry.setDefault('github', accountRef); return { accountRef };
    }); },
    remove(input: { accountRef: string }) { return bounded(async () => {
      if (!exact(input, ['accountRef']) || !ref(input.accountRef)) fail('REQUEST_INVALID');
      const accountRef = input.accountRef; await authorized('forget', accountRef); await account(accountRef);
      const result = await lifecycle.invalidateAccount(accountRef, 'forget');
      return { ...result, providerRevocation: 'not-requested' as const, revokeUrl: 'https://github.com/settings/personal-access-tokens' };
    }); },
    list() { return bounded(async () => {
      await authorized('list', null); const snapshot = await registry.snapshot();
      return { accounts: snapshot.accounts.filter(row => row.kind === 'github' && row.status !== 'forgotten')
        .map(row => ({ accountRef: row.accountRef, label: row.label, status: row.status })), defaultAccountRef: snapshot.defaults.github };
    }); },
    status(input: { accountRef: string }) { return bounded(async () => {
      if (!exact(input, ['accountRef']) || !ref(input.accountRef)) fail('REQUEST_INVALID');
      const accountRef = input.accountRef; await authorized('status', accountRef);
      const row = await account(accountRef);
      await authorized('status', accountRef);
      const observed = row.status === 'active' ? await profile(row) : null;
      return { accountRef, status: row.status, credentialGeneration: row.credentialGeneration, profile: observed,
        expired: observed?.expiresAt === null || !observed ? null : observed.expiresAt <= now(),
        revokeUrl: 'https://github.com/settings/personal-access-tokens' };
    }); },
    pollReminders() { return bounded(async () => {
      await authorized('reminders', null);
      const snapshot = await registry.snapshot(), due: GitHubReminder[] = []; let nextAt: number | null = null;
      for (const row of snapshot.accounts.filter(item => item.kind === 'github' && item.status === 'active')) {
        // One unavailable connection must not discard already claimed alerts
        // or prevent the remaining authorized connections from being checked.
        try {
          await authorized('reminders', row.accountRef);
          const observed = await profile(row); if (observed.expiresAt === null) continue;
          const accountDue: GitHubReminder[] = []; let accountNext: number | null = null;
          for (const days of [14, 7, 1, 0] as const) {
            const at = observed.expiresAt - days * 86400000;
            if (at > now()) { accountNext = accountNext === null ? at : Math.min(accountNext, at); continue; }
            await authorized('reminders', row.accountRef);
            const lease = await lifecycle.lease(row.accountRef);
            try {
              if (lease.credentialGeneration !== row.credentialGeneration) fail('CREDENTIAL_STALE');
              if (await lifecycle.withLease(lease, () => registry.claimGitHubReminder(row.accountRef, row.credentialGeneration, days)))
                accountDue.push({ accountRef: row.accountRef, credentialGeneration: row.credentialGeneration, days, expiresAt: observed.expiresAt });
            } finally { lifecycle.releaseLease(lease); }
          }
          due.push(...accountDue);
          if (accountNext !== null) nextAt = nextAt === null ? accountNext : Math.min(nextAt, accountNext);
        } catch { /* No failed connection or provider details leave this poll. */ }
      }
      return { due, nextAt };
    }); },
  };
}

// Host-owned scheduler; no ambient process is started by constructing a manager.
// Re-poll at most every minute to observe enrollment/rotation and clock changes.
// Persistent claims make concurrent schedulers and restarts at-most-once. A
// notification failure after a claim does not replay a possibly delivered alert.
export function startGitHubReminderScheduler(manager: Pick<ReturnType<typeof createGitHubAccountManager>, 'pollReminders'>,
  notify: (reminder: GitHubReminder) => Promise<void>, clock: {
    now(): number; setTimer(callback: () => void, delay: number): unknown; clearTimer(timer: unknown): void;
  } = { now: Date.now, setTimer: (callback, delay) => { const timer = setTimeout(callback, delay); timer.unref(); return timer; },
    clearTimer: timer => clearTimeout(timer as NodeJS.Timeout) }) {
  let stopped = false, timer: unknown, running: Promise<void> | null = null;
  async function tick() {
    let delay = 60000;
    try {
      const result = await manager.pollReminders();
      for (const reminder of result.due) { if (stopped) break; await notify(reminder).catch(() => {}); }
      if (result.nextAt !== null) delay = Math.max(1, Math.min(60000, result.nextAt - clock.now()));
    } catch { /* No provider, token, native error or notification body is logged. */ }
    finally { if (!stopped) timer = clock.setTimer(run, delay); }
  }
  function run() { running = tick(); }
  run();
  return { async stop() { stopped = true; if (timer !== undefined) clock.clearTimer(timer); await running; } };
}
