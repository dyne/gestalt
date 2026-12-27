import { randomUUID } from 'node:crypto';
import { AccountStoreError } from './registry.ts';
import type { AccountMetadata, openPrivateAccountRegistry } from './registry.ts';
import { createAccountLifecycle } from './lifecycle.ts';
import type { LifecycleVaultBackend } from './lifecycle.ts';

type Registry = Awaited<ReturnType<typeof openPrivateAccountRegistry>>;
type Lifecycle = ReturnType<typeof createAccountLifecycle>;
type Lease = Awaited<ReturnType<Lifecycle['lease']>>;
type Operation = 'add' | 'authenticate' | 'refresh' | 'rename' | 'default' | 'forget' | 'logout' | 'status' | 'list';
type Method = 'account/read' | 'account/rateLimits/read';
export type CodexLoginContext = Readonly<{
  attemptRef: string; nonce: string; accountRef: string | null; principalRef: string | null;
  mode: 'interactive' | 'refresh'; expiresAt: number;
  credentialGeneration: number | null; sessionEpoch: number | null;
}>;
// Host-only ports. The native adapter owns URLs, login IDs, OAuth state,
// credential bytes and provider identity verification. None cross this port.
export type HostCodexLogin = {
  complete(signal: AbortSignal): Promise<unknown>;
  // Bind L2 NativeAccountCredentials.create to THIS verified candidate while
  // operation runs. It must not import into an active slot or ambient home.
  activate<T>(principalRef: string, operation: () => Promise<T>): Promise<T>;
  close(): Promise<void>;
};
export type HostCodexReader = {
  supports(method: Method): Promise<boolean>;
  verifyPrincipal(): Promise<string>;
  request(method: Method, params: { refreshToken: false } | Record<string, never>): Promise<unknown>;
  close(): Promise<void>;
};
export type HostCodexProvider = {
  // Fresh native five-boundary admission, including enrollment helpers. Trusted
  // composition only; never construct this from a management request.
  assertAdmitted(): Promise<void>;
  begin(context: CodexLoginContext, signal: AbortSignal): Promise<HostCodexLogin>;
  // Enforce account/principal/generation/epoch at EVERY native dispatch against
  // the protected L2 floor. Manager lease checks cannot close that native race.
  open(account: Readonly<AccountMetadata>): Promise<HostCodexReader>;
};
type Window = { usedPercent: number | null; windowDurationMins: number | null; resetsAt: number | null };
export type CodexAccountStatus = {
  accountRef: string; status: AccountMetadata['status'];
  plan: string | null; primary: Window | null; secondary: Window | null;
  freshness: 'current' | 'partial' | 'unknown'; observedAt: number | null;
};
const ref = (value: unknown): value is string => typeof value === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(value);
const label = (value: unknown): value is string => typeof value === 'string' && value.trim().length > 0 &&
  [...value].length <= 128 && !/[\p{Cc}]/u.test(value);
const object = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value);
const exact = (value: unknown, keys: string[]): value is Record<string, unknown> => object(value) &&
  Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
function fail(code: string): never { throw new AccountStoreError(code); }
const codes = new Set(['REQUEST_INVALID', 'CALLER_DENIED', 'ACCOUNT_UNAVAILABLE', 'VAULT_UNAVAILABLE', 'BINDING_INVALID',
  'ISOLATION_UNPROVEN', 'PRINCIPAL_MISMATCH', 'PRINCIPAL_EXISTS', 'LABEL_EXISTS', 'REQUEST_CONFLICT',
  'CREDENTIAL_STALE', 'REVOKED', 'OUTCOME_UNKNOWN', 'STATE_EXHAUSTED', 'AUTH_FAILED', 'AUTH_CANCELLED',
  'AUTH_TIMEOUT', 'AUTH_EXPIRED', 'REGISTRY_BUSY', 'REGISTRY_CLOSED', 'REGISTRY_UNAVAILABLE']);
async function bounded<T>(operation: () => Promise<T>): Promise<T> {
  try { return await operation(); }
  catch (error) { return fail(error instanceof AccountStoreError && codes.has(error.code) ? error.code : 'AUTH_FAILED'); }
}
const plans = new Set(['free', 'go', 'plus', 'pro', 'team', 'business', 'enterprise', 'edu']);
function window(value: unknown): Window | null {
  if (!object(value)) return null;
  return {
    usedPercent: typeof value.usedPercent === 'number' && Number.isFinite(value.usedPercent) && value.usedPercent >= 0 && value.usedPercent <= 100
      ? value.usedPercent : null,
    windowDurationMins: Number.isSafeInteger(value.windowDurationMins) && Number(value.windowDurationMins) > 0
      ? Number(value.windowDurationMins) : null,
    resetsAt: Number.isSafeInteger(value.resetsAt) && Number(value.resetsAt) >= 0 && Number(value.resetsAt) <= 8640000000000
      ? Number(value.resetsAt) : null,
  };
}

// One manager authority per installation/process. Sharing this coordinator also
// serializes two adapters in that authority. A native multi-process provider must
// additionally serialize its refresh/import transaction in protected storage.
const principalQueues = new Map<string, Promise<void>>();
async function serialize<T>(key: string, operation: () => Promise<T>): Promise<T> {
  const previous = principalQueues.get(key) ?? Promise.resolve();
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const tail = previous.then(() => gate); principalQueues.set(key, tail);
  await previous;
  try { return await operation(); }
  finally { release(); if (principalQueues.get(key) === tail) principalQueues.delete(key); }
}

// Host management composition. No RPC, model tool, CLI launch or enabled native
// provider is introduced here. authorize derives operator authority from the
// trusted caller channel, never a request boolean or opaque reference alone.
export function createCodexAccountManager(options: {
  registry: Registry; vault: LifecycleVaultBackend; brokerRef: string;
  lifecycle?: Lifecycle;
  sessions: Parameters<typeof createAccountLifecycle>[3];
  authorize(operation: Operation, accountRef: string | null): Promise<void>;
  provider?: HostCodexProvider; loginTimeoutMs?: number;
}) {
  const { registry, provider } = options;
  const lifecycle = options.lifecycle ?? createAccountLifecycle(registry, options.vault, options.brokerRef, options.sessions);
  const timeoutMs = options.loginTimeoutMs ?? 300000;
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 600000) fail('REQUEST_INVALID');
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
    const row = snapshot.accounts.find(item => item.accountRef === accountRef && item.kind === 'codex' && item.status !== 'forgotten');
    if (!row) fail('ACCOUNT_UNAVAILABLE');
    return { row, installationRef: snapshot.installationRef };
  }
  async function authenticate(row: AccountMetadata | null, displayLabel: string | null, mode: 'interactive' | 'refresh', signal?: AbortSignal, refreshLease?: Lease) {
    const host = await admitted();
    const context: CodexLoginContext = Object.freeze({ attemptRef: randomUUID(), nonce: randomUUID(),
      accountRef: row?.accountRef ?? null, principalRef: row?.principalRef ?? null, mode, expiresAt: Date.now() + timeoutMs,
      credentialGeneration: row?.credentialGeneration ?? null, sessionEpoch: row?.sessionEpoch ?? null });
    const abort = new AbortController();
    let reason = 'AUTH_CANCELLED', login: HostCodexLogin | undefined;
    const cancel = () => abort.abort();
    signal?.addEventListener('abort', cancel, { once: true });
    if (signal?.aborted) cancel();
    const timer = setTimeout(() => { reason = 'AUTH_TIMEOUT'; abort.abort(); }, timeoutMs);
    let rejectAbort!: () => void;
    const stopped = new Promise<never>((_, reject) => {
      rejectAbort = () => reject(new AccountStoreError(reason));
      abort.signal.addEventListener('abort', rejectAbort, { once: true });
      if (abort.signal.aborted) rejectAbort();
    });
    // A pre-aborted request can exit before either race attaches its handler.
    void stopped.catch(() => {});
    let candidateExpiresAt = context.expiresAt;
    function checkPending() {
      if (abort.signal.aborted || signal?.aborted) fail(reason);
      if (Date.now() >= context.expiresAt) fail('AUTH_TIMEOUT');
      if (Date.now() >= candidateExpiresAt) fail('AUTH_EXPIRED');
    }
    try {
      checkPending();
      // Late begin resolution gets its own cleanup. It can never activate.
      const start = async () => {
        checkPending();
        const value = await host.begin(context, abort.signal);
        if (abort.signal.aborted) { await value.close().catch(() => {}); fail(reason); }
        login = value;
        return value;
      };
      const opening = refreshLease ? lifecycle.withLease(refreshLease, async leaseSignal => {
        const revoked = () => { reason = 'REVOKED'; abort.abort(); };
        leaseSignal.addEventListener('abort', revoked, { once: true });
        try { return await start(); }
        finally { leaseSignal.removeEventListener('abort', revoked); }
      }) : start();
      login = await Promise.race([opening, stopped]);
      const result = await Promise.race([login.complete(abort.signal), stopped]);
      if (abort.signal.aborted) fail(reason);
      if (!exact(result, ['attemptRef', 'nonce', 'accountRef', 'principalRef', 'expiresAt']) ||
          result.attemptRef !== context.attemptRef || result.nonce !== context.nonce || result.accountRef !== context.accountRef ||
          !ref(result.principalRef) || !Number.isSafeInteger(result.expiresAt)) fail('AUTH_FAILED');
      if (Date.now() >= context.expiresAt || Number(result.expiresAt) <= Date.now()) fail('AUTH_EXPIRED');
      candidateExpiresAt = Math.min(context.expiresAt, Number(result.expiresAt));
      if (row && result.principalRef !== row.principalRef) fail('PRINCIPAL_MISMATCH');
      const principalRef = result.principalRef;
      const installationRef = (await registry.snapshot()).installationRef;
      return await Promise.race([serialize(installationRef + ':' + principalRef, async () => {
        async function validateDispatch() {
          checkPending();
          await authorized(mode === 'refresh' ? 'refresh' : row ? 'authenticate' : 'add', row?.accountRef ?? null);
          checkPending();
          await admitted();
          checkPending();
          if (row) {
            const current = (await account(row.accountRef)).row;
            if (current.principalRef !== row.principalRef || current.credentialGeneration !== row.credentialGeneration ||
                current.sessionEpoch !== row.sessionEpoch) fail('CREDENTIAL_STALE');
          }
          if (refreshLease) await lifecycle.withLease(refreshLease, async () => {});
          checkPending();
        }
        await validateDispatch();
        // Activation has a durable L2 commit point. Once dispatched, finish its
        // reconciliation; a late UI cancellation cannot promise rollback.
        let open = true, activationError: unknown;
        let callback: Promise<void> | undefined;
        let work: Promise<Awaited<ReturnType<Lifecycle['enroll']>>> | undefined;
        try {
          await login!.activate(principalRef, async () => {
            if (!open || callback) fail('REQUEST_CONFLICT');
            callback = (async () => {
              await validateDispatch();
              // Only the actual L2 dispatch closes the pending-login deadline.
              checkPending();
              clearTimeout(timer); signal?.removeEventListener('abort', cancel);
              work = refreshLease ? lifecycle.refresh(refreshLease) : row ? lifecycle.replace(row.accountRef) :
                lifecycle.enroll({ principalRef, kind: 'codex', label: displayLabel! });
              // Even a broken adapter which does not await its callback cannot
              // leave an unobserved, still-running lifecycle transaction.
              void work.catch(() => {});
              await work;
              return undefined;
            })();
            void callback.catch(() => {});
            return callback;
          });
        } catch (error) { activationError = error; }
        finally { open = false; }
        if (callback) await callback;
        if (!work) { if (activationError) throw activationError; fail('AUTH_FAILED'); }
        const outcome = await work;
        if (activationError) fail('OUTCOME_UNKNOWN');
        return outcome;
      }), stopped]);
    } finally {
      clearTimeout(timer); signal?.removeEventListener('abort', cancel);
      abort.signal.removeEventListener('abort', rejectAbort);
      abort.abort();
      await login?.close().catch(() => {});
    }
  }
  return {
    add(input: { label: string }, signal?: AbortSignal) { return bounded(async () => {
      if (!exact(input, ['label']) || !label(input.label)) fail('REQUEST_INVALID');
      const displayLabel = input.label;
      await authorized('add', null);
      return authenticate(null, displayLabel, 'interactive', signal);
    }); },
    authenticate(input: { accountRef: string }, signal?: AbortSignal) { return bounded(async () => {
      if (!exact(input, ['accountRef']) || !ref(input.accountRef)) fail('REQUEST_INVALID');
      const accountRef = input.accountRef;
      await authorized('authenticate', accountRef);
      return authenticate((await account(accountRef)).row, null, 'interactive', signal);
    }); },
    refresh(input: { accountRef: string }, signal?: AbortSignal) { return bounded(async () => {
      if (!exact(input, ['accountRef']) || !ref(input.accountRef)) fail('REQUEST_INVALID');
      const accountRef = input.accountRef;
      await authorized('refresh', accountRef);
      const { row, installationRef } = await account(accountRef);
      // Refresh must begin inside the principal queue, including provider work.
      return serialize(installationRef + ':refresh:' + row.principalRef, async () => {
        await authorized('refresh', accountRef);
        if (signal?.aborted) fail('AUTH_CANCELLED');
        const lease = await lifecycle.lease(accountRef);
        try {
          const current = (await account(row.accountRef)).row;
          if (current.credentialGeneration !== lease.credentialGeneration || current.sessionEpoch !== lease.sessionEpoch)
            fail('CREDENTIAL_STALE');
          return await authenticate(current, null, 'refresh', signal, lease);
        } finally { lifecycle.releaseLease(lease); }
      });
    }); },
    rename(input: { accountRef: string; label: string }) { return bounded(async () => {
      if (!exact(input, ['accountRef', 'label']) || !ref(input.accountRef) || !label(input.label)) fail('REQUEST_INVALID');
      const request = { ...input };
      await authorized('rename', request.accountRef); await account(request.accountRef);
      const row = await registry.rename(request.accountRef, request.label);
      return { accountRef: row.accountRef, label: row.label };
    }); },
    setDefault(input: { accountRef: string | null }) { return bounded(async () => {
      if (!exact(input, ['accountRef']) || !(input.accountRef === null || ref(input.accountRef))) fail('REQUEST_INVALID');
      const accountRef = input.accountRef;
      await authorized('default', accountRef);
      if (accountRef !== null) await account(accountRef);
      await registry.setDefault('codex', accountRef);
      return { accountRef };
    }); },
    remove(input: { accountRef: string }) { return bounded(async () => {
      if (!exact(input, ['accountRef']) || !ref(input.accountRef)) fail('REQUEST_INVALID');
      const accountRef = input.accountRef;
      await authorized('forget', accountRef); await account(accountRef);
      return lifecycle.invalidateAccount(accountRef, 'forget');
    }); },
    logout(input: { accountRef: string }) { return bounded(async () => {
      if (!exact(input, ['accountRef']) || !ref(input.accountRef)) fail('REQUEST_INVALID');
      const accountRef = input.accountRef;
      await authorized('logout', accountRef); await account(accountRef);
      return lifecycle.invalidateAccount(accountRef, 'logout');
    }); },
    list() { return bounded(async () => {
      await authorized('list', null);
      const snapshot = await registry.snapshot();
      return { accounts: snapshot.accounts.filter(row => row.kind === 'codex' && row.status !== 'forgotten')
        .map(row => ({ accountRef: row.accountRef, label: row.label, status: row.status })), defaultAccountRef: snapshot.defaults.codex };
    }); },
    status(input: { accountRef: string }): Promise<CodexAccountStatus> { return bounded(async () => {
      if (!exact(input, ['accountRef']) || !ref(input.accountRef)) fail('REQUEST_INVALID');
      const accountRef = input.accountRef;
      await authorized('status', accountRef);
      const { row } = await account(accountRef);
      const result: CodexAccountStatus = { accountRef, status: row.status, plan: null, primary: null,
        secondary: null, freshness: 'unknown', observedAt: null };
      if (row.status !== 'active') { await authorized('status', accountRef); return result; }
      const host = await admitted(), lease = await lifecycle.lease(accountRef);
      try {
      if (row.principalRef !== lease.principalRef || row.credentialGeneration !== lease.credentialGeneration ||
          row.sessionEpoch !== lease.sessionEpoch) fail('CREDENTIAL_STALE');
      const observed = await lifecycle.withLease(lease, async () => {
        const reader = await host.open(Object.freeze({ ...row }));
        try {
          if (await reader.verifyPrincipal() !== row.principalRef) fail('PRINCIPAL_MISMATCH');
          let known = 0;
          if (await reader.supports('account/read')) {
            const value = await reader.request('account/read', { refreshToken: false });
            if (object(value) && object(value.account) && value.account.type === 'chatgpt') {
              const plan = value.account.planType;
              result.plan = typeof plan === 'string' && plans.has(plan) ? plan : null; known++;
            }
          }
          if (await reader.supports('account/rateLimits/read')) {
            const value = await reader.request('account/rateLimits/read', {});
            if (object(value) && object(value.rateLimits)) {
              result.primary = window(value.rateLimits.primary); result.secondary = window(value.rateLimits.secondary); known++;
            }
          }
          if (await reader.verifyPrincipal() !== row.principalRef) fail('PRINCIPAL_MISMATCH');
          await admitted();
          result.freshness = known === 2 ? 'current' : known === 1 ? 'partial' : 'unknown';
          result.observedAt = known > 0 ? Date.now() : null;
          return result;
        } finally { await reader.close().catch(() => {}); }
      });
      await authorized('status', accountRef);
      return await lifecycle.withLease(lease, async () => observed);
      } finally { lifecycle.releaseLease(lease); }
    }); },
  };
}
