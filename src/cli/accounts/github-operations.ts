import { createHash } from 'node:crypto';
import { AccountStoreError } from './registry.ts';
import type { GitHubResolvedSelection, createGitHubRepositoryResolver } from './github-repositories.ts';
import { gitHubOperationMatrix, parseGitHubOperationRequest, enforceGitHubOperationAuthorization, gitHubOperationId, gitHubCommitSha } from './github-operation-matrix.ts';
import type { GitHubOperationRequest, GitHubOperationAuthorization, GitHubGrant } from './github-operation-matrix.ts';
export type { GitHubOperation, GitHubOperationRequest } from './github-operation-matrix.ts';

// Derived solely from the authenticated private host channel. Never accept
// these fields, an adapter, a URL or an authorization proof in model input.
export type GitHubOperationCaller = Readonly<{
  callerRef: string; sessionRef: string; epoch: number; workspaceRef: string; repositoryRef: string;
}>;
export type GitHubOperationReceipt = Readonly<{
  outcome: 'confirmed' | 'not-dispatched' | 'unknown'; targetId: string; state: 'open' | 'closed' | 'queued' | 'in_progress' | 'completed' | null;
  resourceId?: string; log?: Readonly<{ text: string; truncated: boolean }>;
}>;
export type GitHubOperationRecord = {
  fingerprint: string; request: Readonly<Pick<GitHubOperationRequest, 'requestRef' | 'operation' | 'target'>>; selection: GitHubResolvedSelection;
  phase: 'claimed' | 'dispatching' | 'settled'; receipt: Omit<GitHubOperationReceipt, 'log'> | null;
};
export type GitHubOperationJournalState = {
  version: 1; requests: Record<string, GitHubOperationRecord>; pendingTargets: Record<string, string>;
};
// Native host storage must be linearizable, durable and rollback protected.
// Persist dispatching BEFORE network I/O; no in-memory/file fallback is admitted.
// Transactions abort on callback failure; records never contain provider bytes.
export type HostGitHubOperationJournal = {
  assertAdmitted(): Promise<void>;
  atomic<T>(operation: (state: GitHubOperationJournalState) => T): Promise<T>;
};
export type HostGitHubOperationApi = {
  assertAdmitted(): Promise<void>;
  execute(selection: Readonly<GitHubResolvedSelection>, request: GitHubOperationRequest, controls: {
    signal: AbortSignal; guard(): Promise<void>; dispatch(): Promise<void>;
  }): Promise<GitHubOperationReceipt>;
  // Read only. Confirm an observed postcondition or retain unknown; never replay.
  reconcile(selection: Readonly<GitHubResolvedSelection>, request: GitHubOperationRequest,
    controls: { signal: AbortSignal; guard(): Promise<void> }): Promise<GitHubOperationReceipt>;
};
const ref = (value: unknown): value is string => typeof value === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(value);
const object = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value);
const exact = (value: unknown, keys: string[]): value is Record<string, unknown> => object(value) &&
  Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
function fail(code: string): never { throw new AccountStoreError(code); }
function parseCaller(input: unknown): GitHubOperationCaller {
  if (!exact(input, ['callerRef', 'sessionRef', 'epoch', 'workspaceRef', 'repositoryRef']) ||
    !ref(input.callerRef) || !ref(input.sessionRef) || !ref(input.workspaceRef) || !ref(input.repositoryRef) ||
    !Number.isSafeInteger(input.epoch) || Number(input.epoch) < 1) fail('CALLER_DENIED');
  return Object.freeze(structuredClone(input)) as GitHubOperationCaller;
}
function receipt(input: unknown, targetId: string, allowLog = false): GitHubOperationReceipt {
  if (!object(input) || !exact(input, ['outcome', 'targetId', 'state', ...('resourceId' in input ? ['resourceId'] : []), ...('log' in input ? ['log'] : [])]) || input.targetId !== targetId ||
    typeof input.outcome !== 'string' || !['confirmed', 'not-dispatched', 'unknown'].includes(input.outcome) ||
    !(input.state === null || (typeof input.state === 'string' && ['open', 'closed', 'queued', 'in_progress', 'completed'].includes(input.state))) ||
    ('resourceId' in input && !gitHubOperationId(input.resourceId) && !gitHubCommitSha(input.resourceId)) ||
    ('log' in input && (!allowLog || !exact(input.log, ['text', 'truncated']) || typeof input.log.text !== 'string' || Buffer.byteLength(input.log.text) > 65536 ||
      typeof input.log.truncated !== 'boolean' || /[\p{Cc}]/u.test(input.log.text.replace(/[\n\r\t]/g, ''))))) fail('RESPONSE_INVALID');
  return Object.freeze(structuredClone(input)) as GitHubOperationReceipt;
}
const same = (left: unknown, right: unknown) => JSON.stringify(left) === JSON.stringify(right);
const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const safeCodes = new Set(['REQUEST_INVALID', 'CALLER_DENIED', 'REQUEST_CONFLICT', 'ISOLATION_UNPROVEN', 'CANCELLED',
  'BINDING_INVALID', 'MAPPING_CHANGED', 'MAPPING_INVALID', 'MAPPING_AMBIGUOUS', 'SELECTION_REQUIRED', 'SCOPE_MISMATCH',
  'CREDENTIAL_STALE', 'REVOKED', 'ACCOUNT_UNAVAILABLE', 'ACCESS_UNVERIFIED', 'TARGET_MISMATCH', 'REMOTE_DENIED',
  'REDIRECT_DENIED', 'RESPONSE_INVALID', 'JOURNAL_UNAVAILABLE', 'PERMISSION_REQUIRED', 'ELEVATION_REQUIRED', 'ARTIFACT_REQUIRED',
  'OIDC_REQUIRED', 'APP_REQUIRED', 'LOGS_UNAVAILABLE', 'BRANCH_CHANGED']);

// Construct only in host composition. Merely importing this module or possessing
// a token/opaque ID provides no callable runtime authority or default adapter.
export function createGitHubOperationBroker(options: {
  resolver: Pick<ReturnType<typeof createGitHubRepositoryResolver>, 'withSelection'>;
  api?: HostGitHubOperationApi; journal?: HostGitHubOperationJournal;
  caller(): Promise<unknown>;
  authorize(caller: GitHubOperationCaller, selection: Readonly<GitHubResolvedSelection>, request: GitHubOperationRequest,
    requirements: readonly GitHubGrant[]): Promise<GitHubOperationAuthorization>;
}) {
  async function admitted() {
    if (!options.api || !options.journal) fail('ISOLATION_UNPROVEN');
    try { await options.api.assertAdmitted(); await options.journal.assertAdmitted(); }
    catch { fail('ISOLATION_UNPROVEN'); }
    return { api: options.api, journal: options.journal };
  }
  return {
    async execute(input: GitHubOperationRequest, signal?: AbortSignal): Promise<GitHubOperationReceipt> {
      try {
        const request = parseGitHubOperationRequest(input), caller = parseCaller(await options.caller());
        const spec = gitHubOperationMatrix[request.operation];
        const { api, journal } = await admitted();
        const key = digest([caller.callerRef, caller.sessionRef, caller.epoch, request.requestRef]);
        return await options.resolver.withSelection({ workspaceRef: caller.workspaceRef, repositoryRef: caller.repositoryRef }, async (selected, revoked) => {
          const selection = Object.freeze(structuredClone(selected));
          const activeSignal = signal ? AbortSignal.any([signal, revoked]) : revoked;
          async function guard(allowCallerCancellation = false) {
            const cancelled = () => activeSignal.aborted && !(allowCallerCancellation && signal?.aborted && !revoked.aborted);
            if (cancelled()) fail('CANCELLED');
            const current = parseCaller(await options.caller());
            if (!same(current, caller)) fail('CALLER_DENIED');
            let authorization: unknown;
            try { authorization = await options.authorize(caller, selection, request, spec.grants); } catch { fail('CALLER_DENIED'); }
            enforceGitHubOperationAuthorization(authorization, request.operation);
            await admitted();
            if (!same(parseCaller(await options.caller()), caller)) fail('CALLER_DENIED');
            if (cancelled()) fail('CANCELLED');
          }
          async function deliver(value: GitHubOperationReceipt) {
            // Provider reads, durable storage and reconciliation may all await
            // while this caller loses authority. Receipts confer no exemption.
            // A caller cancellation cannot erase an already uncertain write.
            // Admission, caller, epoch and authorization still must hold.
            await guard(value.outcome === 'unknown'); return value;
          }
          await guard();
          const fingerprint = digest({ caller, selection, request });
          // Persist only bounded identifiers. Parameters, titles, bodies,
          // workflow content/messages and log text remain transient.
          const requestMetadata = Object.freeze({ requestRef: request.requestRef, operation: request.operation, target: request.target });
          const mutating = spec.write;
          // A new request ID, session, credential or operation must not bypass
          // an unresolved write to the same immutable resource.
          const targetKey = digest([selection.host, spec.target, request.target.id]);
          // Neither a claimed nor a dispatching record proves the original
          // writer has retired. Orphans need protected operator recovery;
          // ordinary duplicates may reconcile only settled unknown outcomes.
          const claimed = await journal.atomic(state => {
            if (state.version !== 1) fail('JOURNAL_UNAVAILABLE');
            const existing = state.requests[key];
            if (existing) {
              if (existing.fingerprint !== fingerprint) fail('REQUEST_CONFLICT');
              // Scrub parameters left by an older host implementation on use.
              existing.request = requestMetadata;
              return { fresh: false, record: structuredClone(existing) };
            }
            if (mutating && state.pendingTargets[targetKey]) fail('REQUEST_CONFLICT');
            if (Object.keys(state.requests).length >= 10000) fail('JOURNAL_UNAVAILABLE');
            const record: GitHubOperationRecord = { fingerprint, request: requestMetadata, selection, phase: 'claimed', receipt: null };
            state.requests[key] = record;
            if (mutating) state.pendingTargets[targetKey] = key;
            return { fresh: true, record };
          });
          const unknown: GitHubOperationReceipt = Object.freeze({ outcome: 'unknown', targetId: request.target.id, state: null });
          async function settle(value: GitHubOperationReceipt) {
            await journal.atomic(state => {
              const current = state.requests[key];
              if (!current || current.fingerprint !== fingerprint) fail('JOURNAL_UNAVAILABLE');
              // Concurrent read-only reconciliation must not erase a confirmed result.
              if (current.receipt?.outcome === 'confirmed') return;
              // Log content is transient, never part of a durable operation receipt.
              const { log: _log, ...stored } = value;
              state.requests[key] = { ...current, phase: 'settled', receipt: stored };
              if (value.outcome !== 'unknown' && state.pendingTargets[targetKey] === key) delete state.pendingTargets[targetKey];
            });
            return value;
          }
          if (!claimed.fresh) {
            if (claimed.record.phase !== 'settled') fail('REQUEST_CONFLICT');
            if (claimed.record.receipt && claimed.record.receipt.outcome !== 'unknown') return deliver(receipt(claimed.record.receipt, request.target.id));
            try {
              await guard();
              const observed = receipt(await api.reconcile(selection, request, { signal: activeSignal, guard }), request.target.id);
              await guard();
              return await deliver(await settle(observed.outcome === 'confirmed' ? observed : unknown));
            } catch { return deliver(unknown); }
          }
          let dispatching = false;
          try {
            const result = await api.execute(selection, request, { signal: activeSignal, guard, async dispatch() {
              if (dispatching) fail('REQUEST_CONFLICT');
              await guard();
              await journal.atomic(state => {
                const current = state.requests[key];
                if (!current || current.fingerprint !== fingerprint || current.phase !== 'claimed') fail('REQUEST_CONFLICT');
                state.requests[key] = { ...current, phase: 'dispatching' };
              });
              dispatching = true;
              await guard();
            } });
            const projected = receipt(result, request.target.id, request.operation === 'actions.run.logs');
            if (activeSignal.aborted) return await deliver(await settle(dispatching ? unknown : { ...unknown, outcome: 'not-dispatched' }));
            return await deliver(await settle(projected));
          } catch (error) {
            if (dispatching) { await settle(unknown).catch(() => {}); return deliver(unknown); }
            await settle({ ...unknown, outcome: 'not-dispatched' }); throw error;
          }
        });
      } catch (error) {
        fail(error instanceof AccountStoreError && safeCodes.has(error.code) ? error.code : 'ACCESS_UNVERIFIED');
      }
    },
  };
}
