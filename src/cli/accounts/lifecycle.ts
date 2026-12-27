import { randomUUID } from 'node:crypto';
import { AccountStoreError } from './registry.ts';
import type { AccountMetadata, LifecycleMetadata, openPrivateAccountRegistry } from './registry.ts';
import { createAccountVaultReadiness } from './vault.ts';
import type { AccountVaultBackend } from './vault.ts';

type Registry = Awaited<ReturnType<typeof openPrivateAccountRegistry>>;
type Action = 'authenticate' | 'replace' | 'forget' | 'logout' | 'revoke' | 'credential-loss';
export type ProviderState = 'not-requested' | 'not-dispatched' | 'pending' | 'confirmed' | 'unknown';
export type ProtectedFloor = {
  revision: number; credentialGeneration: number; sessionEpoch: number; tombstoned: boolean;
  revocation: { operationRef: string; slots: string[] } | null;
};
export type ProtectedAccount = LifecycleMetadata & {
  installationRef: string; revision: number; namespaceRef: string; slotRef: string | null;
  operationRef: string; action: Action; provider: ProviderState;
  closePending: boolean; cleanup: string[];
};
export type StagedCredential = { slotRef: string; principalRef: string; namespaceRef: string };
export type SlotAuthority = { installationRef: string; accountRef: string; operationRef: string;
  credentialGeneration?: number; sessionEpoch?: number };
export type LifecycleVaultBackend = AccountVaultBackend & {
  // These are protected, durable authority, not registry backups. A native
  // adapter must atomically CAS control+floor, preserve tombstones/floors across
  // metadata restores, and never permit lower counters or reused account IDs.
  readControl(installationRef: string, accountRef: string): Promise<unknown>;
  readFloor(installationRef: string, accountRef: string): Promise<unknown>;
  isRetired(installationRef: string, accountRef: string): Promise<boolean>;
  // Atomically inspect contemporary authority under its protected lock. Verified
  // absence of either record retires the reference durably before returning;
  // errors/locks throw, and a concurrently completed reservation is preserved.
  inspectAuthority(installationRef: string, accountRef: string): Promise<
    { state: 'present'; record: unknown; minimum: unknown } | { state: 'retired' }>;
  listAccounts(installationRef: string): Promise<string[]>;
  compareAndSwap(record: ProtectedAccount, expectedRevision: number | null): Promise<boolean>;
  stage(input: { installationRef: string; accountRef: string; principalRef: string; operationRef: string }): Promise<string>;
  // The backend must enforce this context at credential dispatch, atomically
  // with its protected floor or staging-owner check, before any provider use.
  // A verified missing result must durably fence that active slot against blob
  // restoration before returning. Transient errors/locks must throw instead.
  verifySlot(slotRef: string, authority: SlotAuthority): Promise<StagedCredential | { state: 'missing' }>;
  abandonStage(installationRef: string, operationRef: string): Promise<void>;
  deleteSlot(installationRef: string, slotRef: string): Promise<boolean>;
  // Only items proven abandoned by the backend, excluding active/in-flight
  // staging operations. Slot naming or age alone cannot establish abandonment.
  listOrphans(installationRef: string): Promise<string[]>;
  revokeProvider(installationRef: string, operationRef: string, slotRef: string | null): Promise<'confirmed' | 'pending' | 'unknown' | 'not-dispatched'>;
  providerOutcome(installationRef: string, operationRef: string): Promise<'confirmed' | 'pending' | 'unknown' | 'not-dispatched'>;
};
type Sessions = { invalidate(accountRef: string): void; close(accountRef: string): Promise<void> };
type Lease = Readonly<{ leaseRef: string; accountRef: string; principalRef: string; credentialGeneration: number; sessionEpoch: number }>;
type Outcome = { accountRef: string; action: Action; local: ProtectedAccount['status']; provider: ProviderState; reconciliation: 'complete' | 'pending' };
const ref = (value: unknown): value is string => typeof value === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(value);
const positive = (value: unknown): value is number => Number.isSafeInteger(value) && Number(value) > 0;
const exact = (value: unknown, keys: string[]): value is Record<string, unknown> => value !== null &&
  typeof value === 'object' && !Array.isArray(value) && Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
function fail(code: string): never { throw new AccountStoreError(code); }
function advance(...values: number[]) {
  if (!values.every(positive)) fail('VAULT_UNAVAILABLE');
  const maximum = Math.max(...values);
  if (maximum === Number.MAX_SAFE_INTEGER) fail('STATE_EXHAUSTED');
  return maximum + 1;
}
function floor(value: unknown): value is ProtectedFloor {
  return exact(value, ['revision', 'credentialGeneration', 'sessionEpoch', 'tombstoned', 'revocation']) &&
    positive(value.revision) && positive(value.credentialGeneration) && positive(value.sessionEpoch) && typeof value.tombstoned === 'boolean' &&
    (value.revocation === null || (exact(value.revocation, ['operationRef', 'slots']) && ref(value.revocation.operationRef) &&
      Array.isArray(value.revocation.slots) && value.revocation.slots.length <= 64 && value.revocation.slots.every(ref) &&
      new Set(value.revocation.slots).size === value.revocation.slots.length));
}
function control(value: unknown): value is ProtectedAccount {
  return exact(value, ['accountRef', 'principalRef', 'kind', 'credentialGeneration', 'sessionEpoch', 'status',
    'installationRef', 'revision', 'namespaceRef', 'slotRef', 'operationRef', 'action', 'provider', 'closePending', 'cleanup']) &&
    ['accountRef', 'principalRef', 'installationRef', 'namespaceRef', 'operationRef'].every(key => ref(value[key])) &&
    (value.kind === 'codex' || value.kind === 'github') && positive(value.revision) &&
    positive(value.credentialGeneration) && positive(value.sessionEpoch) &&
    typeof value.status === 'string' && ['active', 'signed-out', 'forgotten', 'reauthentication-required'].includes(value.status) &&
    (value.status === 'active' ? ref(value.slotRef) : value.slotRef === null) &&
    typeof value.action === 'string' && ['authenticate', 'replace', 'forget', 'logout', 'revoke', 'credential-loss'].includes(value.action) &&
    typeof value.provider === 'string' && ['not-requested', 'not-dispatched', 'pending', 'confirmed', 'unknown'].includes(value.provider) &&
    typeof value.closePending === 'boolean' && Array.isArray(value.cleanup) && value.cleanup.length <= 64 &&
    value.cleanup.every(ref) && new Set(value.cleanup).size === value.cleanup.length &&
    (value.slotRef === null || (ref(value.slotRef) && !value.cleanup.includes(value.slotRef)));
}
const mirror = (value: LifecycleMetadata): LifecycleMetadata => ({ accountRef: value.accountRef,
  principalRef: value.principalRef, kind: value.kind, credentialGeneration: value.credentialGeneration,
  sessionEpoch: value.sessionEpoch, status: value.status });
const unresolved = (provider: ProviderState) => provider === 'pending' || provider === 'unknown';
export { floor as validProtectedFloor, control as validProtectedAccount };

// Host composition only: no endpoint, enrollment secret input, provider-body
// forwarding or protocol grant. Native managed launch admission remains separate.
export function createAccountLifecycle(registry: Registry, vault: LifecycleVaultBackend, brokerRef: string, sessions: Sessions) {
  const readiness = createAccountVaultReadiness(vault, brokerRef);
  const leases = new Map<string, { lease: Lease; signals: Set<AbortController> }>();

  async function safe<T>(operation: () => Promise<T>): Promise<T> {
    try { return await operation(); } catch { return fail('VAULT_UNAVAILABLE'); }
  }
  async function row(accountRef: string) {
    if (!ref(accountRef)) fail('REQUEST_INVALID');
    const snapshot = await registry.snapshot();
    const account = snapshot.accounts.find(item => item.accountRef === accountRef);
    if (!account) fail('ACCOUNT_UNAVAILABLE');
    return { account, installationRef: snapshot.installationRef };
  }
  function invalidate(accountRef: string) {
    for (const [key, entry] of leases) if (entry.lease.accountRef === accountRef) {
      entry.signals.forEach(signal => signal.abort()); leases.delete(key);
    }
  }
  async function pauseLocal(accountRef: string) {
    invalidate(accountRef);
    let complete = true;
    try { sessions.invalidate(accountRef); } catch { complete = false; }
    try { await sessions.close(accountRef); } catch { complete = false; }
    return complete;
  }
  async function authority(installationRef: string, accountRef: string, permitStale = false) {
    const observed: unknown = await safe(() => vault.inspectAuthority(installationRef, accountRef));
    if (exact(observed, ['state']) && observed.state === 'retired') {
      await pauseLocal(accountRef);
      try {
        const snapshot = await registry.snapshot(), account = snapshot.accounts.find(item => item.accountRef === accountRef);
        if (snapshot.installationRef === installationRef && account && account.status !== 'forgotten')
          await registry.mirrorLifecycle({ ...mirror(account), status: 'forgotten' });
      } catch { /* The protected retirement fence remains authoritative. */ }
      fail('REVOKED');
    }
    if (!exact(observed, ['state', 'record', 'minimum']) || observed.state !== 'present') fail('VAULT_UNAVAILABLE');
    const { record, minimum } = observed;
    if (!control(record) || !floor(minimum) || record.installationRef !== installationRef || record.accountRef !== accountRef)
      fail('VAULT_UNAVAILABLE');
    if (!permitStale && (record.revision !== minimum.revision || record.credentialGeneration !== minimum.credentialGeneration ||
        record.sessionEpoch !== minimum.sessionEpoch || (minimum.tombstoned && record.status !== 'forgotten') ||
        (minimum.revocation && (record.action !== 'revoke' || record.operationRef !== minimum.revocation.operationRef ||
          record.status === 'active' || !unresolved(record.provider) ||
          minimum.revocation.slots.some(slot => !record.cleanup.includes(slot))))))
      fail('CREDENTIAL_STALE');
    return { record, minimum };
  }
  async function available(account: Pick<AccountMetadata, 'principalRef'>) {
    return readiness.requireReady({ principalRef: account.principalRef });
  }
  async function commit(record: ProtectedAccount, expectedRevision: number | null) {
    if (!control(record)) fail('REQUEST_INVALID');
    try {
      if (!await vault.compareAndSwap(record, expectedRevision)) fail('REQUEST_CONFLICT');
    } catch (error) {
      if (error instanceof AccountStoreError && error.code === 'REQUEST_CONFLICT') throw error;
      // A lost acknowledgement is not proof of rollback. Read the protected
      // operation identity before deciding whether the activation occurred.
      let found: unknown, minimum: unknown, unreserved = false;
      try {
        if (expectedRevision === null) {
          [found, minimum] = await Promise.all([
            vault.readControl(record.installationRef, record.accountRef), vault.readFloor(record.installationRef, record.accountRef),
          ]);
          // A never-published fresh UUID with no reservation grants nothing.
          if (found === null && minimum === null) unreserved = true;
        }
        if (!unreserved) {
          const observed = await vault.inspectAuthority(record.installationRef, record.accountRef);
          if (observed.state === 'retired') fail('OUTCOME_UNKNOWN');
          found = observed.record; minimum = observed.minimum;
        }
      }
      catch { return fail('OUTCOME_UNKNOWN'); }
      if (unreserved) fail('VAULT_UNAVAILABLE');
      if (!control(found) || !floor(minimum) || found.revision !== minimum.revision ||
          found.credentialGeneration !== minimum.credentialGeneration || found.sessionEpoch !== minimum.sessionEpoch ||
          (minimum.tombstoned && found.status !== 'forgotten')) fail('OUTCOME_UNKNOWN');
      if (!control(found) || found.operationRef !== record.operationRef || found.revision !== record.revision)
        return fail(control(found) && found.revision === expectedRevision ? 'VAULT_UNAVAILABLE' : 'OUTCOME_UNKNOWN');
    }
  }
  async function settle(installationRef: string, accountRef: string,
    options: { mirror?: boolean; cleanup?: boolean; provider?: boolean; closeResult?: boolean } = {}): Promise<boolean> {
    let { record } = await authority(installationRef, accountRef);
    let complete = true;
    invalidate(accountRef);
    if (options.mirror !== false) {
      try { await registry.mirrorLifecycle(mirror(record)); } catch { complete = false; }
    }
    const next = structuredClone(record);
    if (record.closePending) {
      if (options.closeResult ?? await pauseLocal(accountRef)) next.closePending = false;
      else complete = false;
    }
    // At most three cleanup attempts per reconciliation, never an unbounded
    // retry loop. Failed items remain in protected durable state for restart.
    if (options.provider !== false && record.action === 'revoke' && unresolved(record.provider)) {
      try {
        const observed = await vault.providerOutcome(installationRef, record.operationRef);
        next.provider = ['confirmed', 'pending', 'unknown', 'not-dispatched'].includes(observed) ? observed : 'unknown';
      }
      catch { next.provider = 'unknown'; }
      if (unresolved(next.provider)) complete = false;
    }
    // Keep provider-dependent material until its outcome is reconciled; a
    // concurrent recovery cannot delete a token while revocation is in flight.
    if (options.cleanup !== false && (record.action !== 'revoke' || !unresolved(next.provider))) {
      for (const slotRef of record.cleanup.slice(0, 3)) {
        try {
          if (await vault.deleteSlot(installationRef, slotRef)) next.cleanup = next.cleanup.filter(item => item !== slotRef);
          else complete = false;
        }
        catch { complete = false; }
      }
    }
    if (JSON.stringify(next) !== JSON.stringify(record)) {
      next.revision = advance(record.revision);
      try { await commit(next, record.revision); record = next; } catch { complete = false; }
    }
    return complete && !record.closePending && record.cleanup.length === 0;
  }
  async function outcome(record: ProtectedAccount): Promise<Outcome> {
    let complete = false;
    try { complete = await settle(record.installationRef, record.accountRef); } catch { /* Durable decision remains committed. */ }
    let current = record;
    try { current = (await authority(record.installationRef, record.accountRef)).record; } catch { complete = false; }
    return { accountRef: record.accountRef, action: record.action, local: current.status,
      provider: current.provider, reconciliation: complete ? 'complete' : 'pending' };
  }
  async function verifyCurrent(record: ProtectedAccount) {
    if ((await available(record)).slotRef !== record.namespaceRef || !record.slotRef) fail('ISOLATION_UNPROVEN');
    const current = (await authority(record.installationRef, record.accountRef)).record;
    if (current.status !== 'active' || current.closePending || current.credentialGeneration !== record.credentialGeneration ||
        current.sessionEpoch !== record.sessionEpoch || current.slotRef !== record.slotRef) fail('REVOKED');
    const verified: unknown = await safe(() => vault.verifySlot(record.slotRef!, {
      installationRef: record.installationRef, accountRef: record.accountRef, operationRef: record.operationRef,
      credentialGeneration: record.credentialGeneration, sessionEpoch: record.sessionEpoch,
    }));
    if (exact(verified, ['state']) && verified.state === 'missing') {
      await fenceCredentialLoss(record);
      fail('CREDENTIAL_STALE');
    }
    if (!exact(verified, ['slotRef', 'principalRef', 'namespaceRef']) || verified.slotRef !== record.slotRef ||
        verified.principalRef !== record.principalRef || verified.namespaceRef !== record.namespaceRef) fail('PRINCIPAL_MISMATCH');
  }
  async function fenceCredentialLoss(observed: ProtectedAccount) {
    const { account } = await row(observed.accountRef);
    const { record, minimum } = await authority(observed.installationRef, observed.accountRef);
    if (record.status !== 'active' || record.slotRef !== observed.slotRef ||
        record.credentialGeneration !== observed.credentialGeneration || record.sessionEpoch !== observed.sessionEpoch) fail('REVOKED');
    const next: ProtectedAccount = { ...record, operationRef: randomUUID(), action: 'credential-loss',
      status: 'reauthentication-required', slotRef: null, provider: 'not-requested', closePending: true,
      credentialGeneration: advance(account.credentialGeneration, record.credentialGeneration, minimum.credentialGeneration),
      sessionEpoch: advance(account.sessionEpoch, record.sessionEpoch, minimum.sessionEpoch), revision: advance(minimum.revision),
      cleanup: [...new Set([...record.cleanup, ...(record.slotRef ? [record.slotRef] : [])])] };
    try { await commit(next, minimum.revision); }
    catch (error) { await pauseLocal(record.accountRef); throw error; }
    await pauseLocal(record.accountRef);
    await settle(record.installationRef, record.accountRef);
  }
  async function staged(account: AccountMetadata, installationRef: string, operationRef: string) {
    const namespace = await available(account);
    const slotRef = await safe(() => vault.stage({ installationRef, accountRef: account.accountRef, principalRef: account.principalRef, operationRef }));
    if (!ref(slotRef)) fail('VAULT_UNAVAILABLE');
    try {
      const verified: unknown = await safe(() => vault.verifySlot(slotRef, { installationRef, accountRef: account.accountRef, operationRef }));
      if (!exact(verified, ['slotRef', 'principalRef', 'namespaceRef']) || verified.slotRef !== slotRef ||
          verified.principalRef !== account.principalRef || verified.namespaceRef !== namespace.slotRef) fail('PRINCIPAL_MISMATCH');
      // Recheck service/isolation after staging and before protected activation.
      if ((await available(account)).slotRef !== namespace.slotRef) fail('ISOLATION_UNPROVEN');
      return { slotRef, namespaceRef: namespace.slotRef };
    } catch (error) {
      await vault.abandonStage(installationRef, operationRef).catch(() => {});
      await vault.deleteSlot(installationRef, slotRef).catch(() => {});
      throw error;
    }
  }
  async function activate(accountRef: string, action: 'authenticate' | 'replace', refreshLease?: Lease): Promise<Outcome> {
    const { account, installationRef } = await row(accountRef);
    const { record, minimum } = await authority(installationRef, accountRef, true);
    if (refreshLease && (leases.get(refreshLease.leaseRef)?.lease !== refreshLease ||
        account.status !== 'active' || record.status !== 'active' || record.closePending ||
        record.principalRef !== refreshLease.principalRef ||
        record.credentialGeneration !== refreshLease.credentialGeneration || record.sessionEpoch !== refreshLease.sessionEpoch ||
        record.revision !== minimum.revision || record.credentialGeneration !== minimum.credentialGeneration ||
        record.sessionEpoch !== minimum.sessionEpoch)) fail('REVOKED');
    if (account.status === 'forgotten' || record.status === 'forgotten' || minimum.tombstoned) fail('REVOKED');
    if (minimum.revocation || (record.action === 'revoke' && unresolved(record.provider))) fail('REQUEST_CONFLICT');
    if (record.principalRef !== account.principalRef || record.kind !== account.kind) fail('PRINCIPAL_MISMATCH');
    const currentControl = record.revision === minimum.revision && record.credentialGeneration === minimum.credentialGeneration &&
      record.sessionEpoch === minimum.sessionEpoch;
    if (currentControl && (account.credentialGeneration !== record.credentialGeneration || account.sessionEpoch !== record.sessionEpoch))
      fail('CREDENTIAL_STALE'); // Reconcile an earlier durable decision before another replacement.
    if (record.cleanup.length >= 63) fail('VAULT_UNAVAILABLE');
    const generation = advance(account.credentialGeneration, record.credentialGeneration, minimum.credentialGeneration);
    const epoch = advance(account.sessionEpoch, record.sessionEpoch, minimum.sessionEpoch);
    const revision = advance(minimum.revision);
    const operationRef = randomUUID();
    let credential: { slotRef: string; namespaceRef: string };
    try { credential = await staged(account, installationRef, operationRef); }
    catch (error) { await vault.abandonStage(installationRef, operationRef).catch(() => {}); throw error; }
    const next: ProtectedAccount = { ...record, ...credential, status: 'active', action, operationRef,
      credentialGeneration: generation, sessionEpoch: epoch,
      revision, provider: 'not-requested', closePending: true,
      cleanup: [...new Set([...record.cleanup, ...(record.slotRef ? [record.slotRef] : [])])] };
    try { await commit(next, minimum.revision); }
    catch (error) {
      await vault.abandonStage(installationRef, operationRef).catch(() => {});
      if (error instanceof AccountStoreError && ['REQUEST_CONFLICT', 'VAULT_UNAVAILABLE'].includes(error.code))
        await vault.deleteSlot(installationRef, credential.slotRef).catch(() => {});
      else await pauseLocal(accountRef);
      await vault.abandonStage(installationRef, operationRef).catch(() => {});
      // Ambiguous commits retain staging for protected reconciliation; never
      // delete a slot that might have become the active credential.
      throw error;
    }
    invalidate(accountRef);
    return outcome(next);
  }
  return {
    async enroll(input: { principalRef: string; kind: 'codex' | 'github'; label: string }): Promise<Outcome> {
      // Enrollment authenticates through a trusted host adapter, not raw RPC
      // credentials. Fresh references are mandatory after complete vault loss.
      if (!exact(input, ['principalRef', 'kind', 'label']) || !ref(input.principalRef) ||
          !['codex', 'github'].includes(input.kind) || typeof input.label !== 'string' ||
          input.label.trim().length === 0 || [...input.label].length > 128 || /[\p{Cc}]/u.test(input.label)) fail('REQUEST_INVALID');
      const request = structuredClone(input);
      await available(request);
      const snapshot = await registry.snapshot(), installationRef = snapshot.installationRef;
      const existing = snapshot.accounts.find(item => item.kind === request.kind &&
        item.principalRef === request.principalRef && item.status !== 'forgotten');
      const initial = (record: ProtectedAccount) => record.status === 'signed-out' && record.action === 'authenticate' &&
        record.credentialGeneration === 1 && record.sessionEpoch === 1 && record.slotRef === null;
      if (existing) {
        let current: ProtectedAccount | undefined;
        try { current = (await authority(installationRef, existing.accountRef)).record; }
        catch (error) {
          if (!(error instanceof AccountStoreError && error.code === 'REVOKED' &&
              await safe(() => vault.isRetired(installationRef, existing.accountRef)))) throw error;
        }
        if (current) {
          if (!initial(current)) fail('PRINCIPAL_EXISTS');
          if (existing.label !== request.label) await registry.rename(existing.accountRef, request.label);
          return activate(existing.accountRef, 'authenticate');
        }
      }
      // Reuse a positively identified protected initial reservation after a
      // crash/lost acknowledgement before metadata publication. Never infer it
      // from metadata alone, and never reuse a previously active identity.
      const ids = await safe(() => vault.listAccounts(installationRef));
      if (!Array.isArray(ids) || ids.length > 1024 || !ids.every(ref)) fail('VAULT_UNAVAILABLE');
      let reservation: ProtectedAccount | undefined;
      for (const id of ids) {
        let current: ProtectedAccount;
        try { current = (await authority(installationRef, id)).record; }
        catch (error) {
          if (error instanceof AccountStoreError && error.code === 'REVOKED' && await safe(() => vault.isRetired(installationRef, id))) continue;
          throw error;
        }
        if (current.kind === request.kind && current.principalRef === request.principalRef && current.status !== 'forgotten') {
          if (!initial(current)) fail('PRINCIPAL_EXISTS');
          if (reservation) fail('REQUEST_CONFLICT');
          reservation = current;
        }
      }
      let account: AccountMetadata;
      if (reservation) {
        account = { ...mirror(reservation), label: request.label, status: 'reauthentication-required' };
      } else {
        account = await registry.prepareMetadata(request);
        const namespace = await available(account);
        const record: ProtectedAccount = { ...mirror(account), installationRef, namespaceRef: namespace.slotRef, slotRef: null,
          operationRef: randomUUID(), revision: 1, status: 'signed-out', action: 'authenticate',
          provider: 'not-requested', closePending: false, cleanup: [] };
        await commit(record, null);
      }
      await registry.publishMetadata(account);
      return activate(account.accountRef, 'authenticate');
    },
    async replace(accountRef: string) { return activate(accountRef, 'replace'); },
    // Refresh cannot authenticate a signed-out principal. Pin the protected
    // revision before staging; a concurrent logout wins or makes this CAS fail.
    async refresh(lease: Lease) {
      if (leases.get(lease?.leaseRef)?.lease !== lease) fail('BINDING_INVALID');
      return activate(lease.accountRef, 'replace', lease);
    },
    async invalidateAccount(accountRef: string, action: 'forget' | 'logout' | 'revoke'): Promise<Outcome> {
      if (!['forget', 'logout', 'revoke'].includes(action)) fail('REQUEST_INVALID');
      const { account, installationRef } = await row(accountRef);
      await available(account);
      const { record, minimum } = await authority(installationRef, accountRef, true);
      if (minimum.revocation || (record.action === 'revoke' && unresolved(record.provider))) fail('REQUEST_CONFLICT');
      if (record.principalRef !== account.principalRef || record.kind !== account.kind) fail('PRINCIPAL_MISMATCH');
      const operationRef = randomUUID();
      const canRevoke = record.status === 'active' && record.slotRef !== null && record.revision === minimum.revision &&
        record.credentialGeneration === minimum.credentialGeneration && record.sessionEpoch === minimum.sessionEpoch && !minimum.tombstoned;
      const next: ProtectedAccount = { ...record, slotRef: null, operationRef, action,
        status: action === 'forget' || account.status === 'forgotten' || record.status === 'forgotten' || minimum.tombstoned ? 'forgotten' : 'signed-out',
        credentialGeneration: advance(account.credentialGeneration, record.credentialGeneration, minimum.credentialGeneration),
        sessionEpoch: advance(account.sessionEpoch, record.sessionEpoch, minimum.sessionEpoch), revision: advance(minimum.revision),
        closePending: true, provider: action === 'revoke' ? (canRevoke ? 'pending' : 'not-dispatched') : 'not-requested',
        cleanup: [...new Set([...record.cleanup, ...(record.slotRef ? [record.slotRef] : [])])] };
      try { await commit(next, minimum.revision); }
      catch (error) {
        if (error instanceof AccountStoreError && error.code === 'OUTCOME_UNKNOWN') await pauseLocal(accountRef);
        throw error;
      }
      const closed = await pauseLocal(accountRef);
      // Local fencing/closure must not wait on a remote provider. Do not retire
      // the token yet: revocation may still need it and must not be replayed.
      try { await settle(installationRef, accountRef, { cleanup: false, provider: false, closeResult: closed }); }
      catch { await pauseLocal(accountRef); }
      if (action === 'revoke' && canRevoke) {
        let current: ProtectedAccount;
        try { current = (await authority(installationRef, accountRef)).record; }
        catch { return outcome(next); }
        if (current.operationRef !== operationRef) return outcome(current);
        // Local revocation is already durable. Without room to record the
        // provider outcome, leave reconciliation pending and do not dispatch it.
        if (current.revision === Number.MAX_SAFE_INTEGER) return outcome(current);
        try {
          const observed = await vault.revokeProvider(installationRef, operationRef, record.slotRef);
          next.provider = ['confirmed', 'pending', 'unknown', 'not-dispatched'].includes(observed) ? observed : 'unknown';
        }
        catch { next.provider = 'unknown'; }
        // Persist outcome before cleanup; failures leave a pending record which
        // restart reconciles by read, never by blindly repeating revocation.
        const result = { ...current, provider: next.provider, revision: advance(current.revision) };
        try { await commit(result, current.revision); Object.assign(next, result); } catch { /* pending */ }
      }
      return outcome(next);
    },
    async recover() {
      const snapshot = await registry.snapshot();
      const ids = await safe(() => vault.listAccounts(snapshot.installationRef));
      if (!Array.isArray(ids) || ids.length > 1024 || !ids.every(ref) || new Set(ids).size !== ids.length) fail('VAULT_UNAVAILABLE');
      const pending: string[] = [];
      for (const accountRef of new Set([...snapshot.accounts.map(item => item.accountRef), ...ids])) {
        try {
          const current = snapshot.accounts.find(item => item.accountRef === accountRef);
          const { record } = await authority(snapshot.installationRef, accountRef);
          await available(record);
          if (current && (current.principalRef !== record.principalRef || current.kind !== record.kind)) fail('PRINCIPAL_MISMATCH');
          const complete = await settle(snapshot.installationRef, accountRef, { mirror: false });
          const recovered = (await authority(snapshot.installationRef, accountRef)).record;
          if (recovered.status === 'active') await verifyCurrent(recovered);
          // An active mirror is published only after current slot verification.
          await registry.mirrorLifecycle(mirror(recovered));
          if (!complete || recovered.status === 'reauthentication-required') pending.push(accountRef);
        } catch (error) {
          invalidate(accountRef); pending.push(accountRef);
          const current = snapshot.accounts.find(item => item.accountRef === accountRef);
          if (current && current.status !== 'forgotten') {
            try {
              if (await vault.isRetired(snapshot.installationRef, accountRef))
                await registry.mirrorLifecycle({ ...mirror(current), status: 'forgotten' });
            } catch { /* Missing retirement evidence cannot enable access. */ }
          }
          await pauseLocal(accountRef);
        }
      }
      let orphanFailures = 0;
      const orphans = await safe(() => vault.listOrphans(snapshot.installationRef));
      if (!Array.isArray(orphans) || orphans.length > 1024 || !orphans.every(ref)) fail('VAULT_UNAVAILABLE');
      for (const slotRef of [...new Set(orphans)].slice(0, 3)) {
        try { await vault.deleteSlot(snapshot.installationRef, slotRef); } catch { orphanFailures++; }
      }
      return { pending, orphanFailures, remainingOrphans: Math.max(0, orphans.length - 3) + orphanFailures };
    },
    async lease(accountRef: string): Promise<Lease> {
      const { account, installationRef } = await row(accountRef);
      const { record } = await authority(installationRef, accountRef);
      if (record.status !== 'active' || account.status !== 'active' || record.closePending) fail('REVOKED');
      if (record.principalRef !== account.principalRef || record.kind !== account.kind) fail('PRINCIPAL_MISMATCH');
      if (record.credentialGeneration !== account.credentialGeneration || record.sessionEpoch !== account.sessionEpoch) fail('CREDENTIAL_STALE');
      if ((await available(account)).slotRef !== record.namespaceRef) fail('ISOLATION_UNPROVEN');
      await verifyCurrent(record);
      const again = await authority(installationRef, accountRef);
      if (again.record.revision !== record.revision) fail('CREDENTIAL_STALE');
      const lease = Object.freeze({ leaseRef: randomUUID(), accountRef, principalRef: account.principalRef,
        credentialGeneration: record.credentialGeneration, sessionEpoch: record.sessionEpoch });
      leases.set(lease.leaseRef, { lease, signals: new Set() });
      return lease;
    },
    releaseLease(lease: Lease) {
      const entry = leases.get(lease?.leaseRef);
      if (!entry || entry.lease !== lease) return;
      entry.signals.forEach(signal => signal.abort());
      leases.delete(lease.leaseRef);
    },
    async withLease<T>(lease: Lease, operation: (signal: AbortSignal) => Promise<T>): Promise<T> {
      const entry = leases.get(lease?.leaseRef);
      if (!entry || entry.lease !== lease) fail('BINDING_INVALID');
      async function validate() {
        if (leases.get(lease.leaseRef) !== entry) fail('REVOKED');
        const { account, installationRef } = await row(lease.accountRef);
        const { record } = await authority(installationRef, lease.accountRef);
        if (record.status !== 'active' || record.closePending || account.status !== 'active' ||
            record.principalRef !== lease.principalRef || record.credentialGeneration !== lease.credentialGeneration ||
            record.sessionEpoch !== lease.sessionEpoch || account.principalRef !== record.principalRef || account.kind !== record.kind ||
            account.credentialGeneration !== record.credentialGeneration || account.sessionEpoch !== record.sessionEpoch) fail('REVOKED');
        await verifyCurrent(record);
        const latest = (await authority(installationRef, lease.accountRef)).record;
        if (leases.get(lease.leaseRef) !== entry || latest.credentialGeneration !== lease.credentialGeneration ||
            latest.sessionEpoch !== lease.sessionEpoch || latest.status !== 'active' || latest.closePending) fail('REVOKED');
      }
      const abort = new AbortController(); entry.signals.add(abort);
      try {
        await validate();
        const result = await operation(abort.signal);
        await validate(); // Discard late reads/results after invalidation.
        return result;
      } finally { entry.signals.delete(abort); }
    },
  };
}
