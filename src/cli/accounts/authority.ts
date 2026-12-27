import { randomUUID } from 'node:crypto';
import { AccountStoreError } from './registry.ts';
import { validProtectedAccount, validProtectedFloor } from './lifecycle.ts';
import type { LifecycleVaultBackend, ProtectedAccount, ProtectedFloor, SlotAuthority, StagedCredential } from './lifecycle.ts';
import type { AccountVaultBackend } from './vault.ts';

type Receipt = 'confirmed' | 'pending' | 'unknown' | 'not-dispatched';
type Identity = { principalRef: string; kind: 'codex' | 'github' };
type Stage = { accountRef: string; principalRef: string; operationRef: string; ownerRef: string;
  phase: 'creating' | 'staged' | 'active' | 'retired' | 'abandoned' | 'deleting';
  namespaceRef: string | null; verified: boolean; abandonRequested: boolean; deleteRef: string | null };
type Revocation = { accountRef: string; slots: string[]; phase: 'prepared' | 'dispatching' | Receipt; ownerRef: string | null; dispatchActive: boolean };
export type AccountAuthorityState = {
  version: 1; installationRef: string; controls: Record<string, ProtectedAccount>;
  floors: Record<string, ProtectedFloor>; identities: Record<string, Identity>;
  retired: Record<string, boolean>; lostSlots: Record<string, boolean>;
  staging: Record<string, Stage>; revocations: Record<string, Revocation>;
};
// Host adapters must provide linearizable, durable, rollback-protected atomic
// transactions. Callback failure aborts all writes. This is not a JSON-file
// fallback: no native adapter is admitted by this module or by default readiness.
export type AtomicProtectedAccountStorage = {
  atomic<T>(installationRef: string, operation: (state: AccountAuthorityState) => Promise<T> | T): Promise<T>;
};
export type NativeAccountCredentials = AccountVaultBackend & {
  assertAvailable(): Promise<void>;
  create(slotRef: string, input: { installationRef: string; accountRef: string; principalRef: string; operationRef: string }): Promise<void>;
  verify(slotRef: string): Promise<Omit<StagedCredential, 'slotRef'> | { state: 'missing' }>;
  erase(slotRef: string): Promise<void>;
  revoke(operationRef: string, slotRef: string): Promise<Receipt>;
  outcome(operationRef: string): Promise<Receipt>;
};
// Broker-owned liveness attestations, independent of request fields. A closed
// owner proves its operations have stopped; unknown is never abandonment.
export type AccountStagingOwner = { ref: string; status(ref: string): Promise<'live' | 'closed' | 'unknown'> };
const ref = (value: unknown): value is string => typeof value === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(value);
const map = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);
const unresolved = (value: string) => value === 'pending' || value === 'unknown';
const terminal = (value: string) => value === 'confirmed' || value === 'not-dispatched';
function unavailable(): never { throw new AccountStoreError('VAULT_UNAVAILABLE'); }
export function newAccountAuthorityState(installationRef: string): AccountAuthorityState {
  if (!ref(installationRef)) unavailable();
  return { version: 1, installationRef, controls: {}, floors: {}, identities: {}, retired: {}, lostSlots: {}, staging: {}, revocations: {} };
}
function valid(state: AccountAuthorityState, installationRef: string) {
  if (!state || state.version !== 1 || state.installationRef !== installationRef ||
      !['controls', 'floors', 'identities', 'retired', 'lostSlots', 'staging', 'revocations'].every(key => map(state[key as keyof AccountAuthorityState]))) unavailable();
  if (Object.values(state.controls).some(row => !validProtectedAccount(row) || row.installationRef !== installationRef) ||
      Object.values(state.floors).some(row => row !== null && !validProtectedFloor(row)) ||
      Object.values(state.identities).some(row => !map(row) || !ref(row.principalRef) || !['codex', 'github'].includes(row.kind)) ||
      Object.values(state.retired).some(value => value !== true) || Object.values(state.lostSlots).some(value => value !== true) ||
      Object.values(state.staging).some(row => !map(row) || !ref(row.accountRef) || !ref(row.principalRef) || !ref(row.operationRef) || !ref(row.ownerRef) ||
        !['creating', 'staged', 'active', 'retired', 'abandoned', 'deleting'].includes(row.phase) || typeof row.verified !== 'boolean' ||
        typeof row.abandonRequested !== 'boolean' || !(row.namespaceRef === null || ref(row.namespaceRef)) || !(row.deleteRef === null || ref(row.deleteRef))) ||
      Object.values(state.revocations).some(row => !map(row) || !ref(row.accountRef) || !Array.isArray(row.slots) || !row.slots.every(ref) ||
        !['prepared', 'dispatching', 'confirmed', 'pending', 'unknown', 'not-dispatched'].includes(row.phase) ||
        !(row.ownerRef === null || ref(row.ownerRef)) || typeof row.dispatchActive !== 'boolean' || (row.dispatchActive && row.ownerRef === null))) unavailable();
}

// The manager owns authority semantics. Injected operations supply only trusted
// storage/credential primitives; callers cannot supply floors or assurance.
export function createProtectedAccountVault(storage: AtomicProtectedAccountStorage, native: NativeAccountCredentials,
  owner: AccountStagingOwner): LifecycleVaultBackend {
  if (!ref(owner.ref)) unavailable();
  async function atomic<T>(installationRef: string, operation: (state: AccountAuthorityState) => Promise<T> | T): Promise<T> {
    if (!ref(installationRef)) unavailable();
    await native.assertAvailable();
    return storage.atomic(installationRef, async state => { valid(state, installationRef); return operation(state); });
  }
  function retireMissing(state: AccountAuthorityState, accountRef: string) {
    if (!state.controls[accountRef] || !state.floors[accountRef]) state.retired[accountRef] = true;
    return state.retired[accountRef] === true;
  }
  function coherent(state: AccountAuthorityState, accountRef: string) {
    const row = state.controls[accountRef], floor = state.floors[accountRef];
    return row && floor && !state.retired[accountRef] && row.revision === floor.revision &&
      row.credentialGeneration === floor.credentialGeneration && row.sessionEpoch === floor.sessionEpoch &&
      (!floor.tombstoned || row.status === 'forgotten') && (!floor.revocation ||
        (row.action === 'revoke' && row.operationRef === floor.revocation.operationRef && unresolved(row.provider)));
  }
  async function pinned(state: AccountAuthorityState, slotRef: string) {
    for (const request of Object.values(state.revocations)) if (request.slots.includes(slotRef) && request.dispatchActive &&
      await owner.status(request.ownerRef!) !== 'closed') return true;
    return Object.values(state.floors).some(row => row?.revocation?.slots.includes(slotRef) && !terminal(state.revocations[row.revocation.operationRef]?.phase ?? 'unknown')) ||
      Object.values(state.revocations).some(row => !terminal(row.phase) && row.slots.includes(slotRef));
  }
  async function collectible(state: AccountAuthorityState, slotRef: string) {
    const stage = state.staging[slotRef];
    if (!stage || await pinned(state, slotRef)) return false;
    if (Object.values(state.controls).some(row => !state.retired[row.accountRef] && row.slotRef === slotRef)) return false;
    if (stage.phase === 'active') return !!state.retired[stage.accountRef];
    if (stage.phase === 'creating' || stage.phase === 'staged') return await owner.status(stage.ownerRef) === 'closed';
    return true;
  }
  async function verifyContext(state: AccountAuthorityState, slotRef: string, context: SlotAuthority) {
    if (retireMissing(state, context.accountRef)) return false;
    const stage = state.staging[slotRef], row = state.controls[context.accountRef], minimum = state.floors[context.accountRef];
    if (!stage || stage.accountRef !== context.accountRef || stage.operationRef !== context.operationRef) return false;
    if (context.credentialGeneration === undefined) return stage.phase === 'staged' && stage.ownerRef === owner.ref &&
      !stage.abandonRequested && await owner.status(owner.ref) === 'live';
    return !!row && !!minimum && !!coherent(state, context.accountRef) && stage.phase === 'active' && row.status === 'active' && !row.closePending &&
      row.slotRef === slotRef && row.operationRef === context.operationRef && row.credentialGeneration === context.credentialGeneration &&
      row.sessionEpoch === context.sessionEpoch && !minimum.tombstoned && !minimum.revocation;
  }
  return {
    kind: native.kind,
    inspect: principalRef => native.inspect(principalRef),
    readControl: (installationRef, accountRef) => atomic(installationRef, state => structuredClone(state.controls[accountRef] ?? null)),
    readFloor: (installationRef, accountRef) => atomic(installationRef, state => structuredClone(state.floors[accountRef] ?? null)),
    isRetired: (installationRef, accountRef) => atomic(installationRef, state => state.retired[accountRef] === true),
    inspectAuthority: (installationRef, accountRef) => atomic(installationRef, state => retireMissing(state, accountRef)
      ? { state: 'retired' as const } : { state: 'present' as const, record: structuredClone(state.controls[accountRef]), minimum: structuredClone(state.floors[accountRef]) }),
    listAccounts: installationRef => atomic(installationRef, state => [...new Set([...Object.keys(state.identities), ...Object.keys(state.controls), ...Object.keys(state.floors), ...Object.keys(state.retired)])]),
    compareAndSwap: (record, expectedRevision) => atomic(record.installationRef, async state => {
      if (!validProtectedAccount(record) || state.retired[record.accountRef]) return false;
      const floor = state.floors[record.accountRef], identity = state.identities[record.accountRef];
      if (identity && retireMissing(state, record.accountRef)) return false;
      if ((floor?.revision ?? null) !== expectedRevision) return false;
      if (identity && (identity.kind !== record.kind || identity.principalRef !== record.principalRef)) return false;
      if (expectedRevision === null && (identity || state.controls[record.accountRef] || record.revision !== 1 ||
          record.status !== 'signed-out' || record.action !== 'authenticate' || record.slotRef !== null || record.credentialGeneration !== 1 ||
          record.sessionEpoch !== 1 || record.provider !== 'not-requested' || record.cleanup.length !== 0 || record.closePending)) return false;
      if (!identity && expectedRevision !== null) return false;
      if (Object.entries(state.identities).some(([id, other]) => id !== record.accountRef && !state.retired[id] &&
          !state.floors[id]?.tombstoned && other.kind === record.kind && other.principalRef === record.principalRef)) return false;
      if (floor && floor.revocation?.operationRef !== record.operationRef && state.controls[record.accountRef]?.operationRef !== record.operationRef &&
          (record.credentialGeneration <= floor.credentialGeneration || record.sessionEpoch <= floor.sessionEpoch)) return false;
      if (floor && (record.revision !== floor.revision + 1 || record.credentialGeneration < floor.credentialGeneration ||
          record.sessionEpoch < floor.sessionEpoch || (floor.tombstoned && record.status !== 'forgotten'))) return false;
      const receipt = state.revocations[record.operationRef];
      if (floor?.revocation && (record.action !== 'revoke' || record.operationRef !== floor.revocation.operationRef ||
          (terminal(record.provider) ? receipt?.phase !== record.provider :
            !unresolved(record.provider) || floor.revocation.slots.some(slot => !record.cleanup.includes(slot))))) return false;
      if (record.action === 'revoke' && record.provider === 'confirmed' && receipt?.phase !== 'confirmed') return false;
      if (record.slotRef) {
        const stage = state.staging[record.slotRef], old = state.controls[record.accountRef];
        if (!stage || stage.accountRef !== record.accountRef || stage.principalRef !== record.principalRef || state.lostSlots[record.slotRef]) return false;
        if (stage.phase !== 'active' || old?.slotRef !== record.slotRef) {
          if (stage.phase !== 'staged' || !stage.verified || stage.abandonRequested || stage.ownerRef !== owner.ref ||
              stage.operationRef !== record.operationRef || stage.namespaceRef !== record.namespaceRef || await owner.status(owner.ref) !== 'live') return false;
          const observed = await native.verify(record.slotRef);
          if ('state' in observed || observed.principalRef !== record.principalRef || observed.namespaceRef !== record.namespaceRef) return false;
        } else if (old.operationRef !== record.operationRef || old.credentialGeneration !== record.credentialGeneration || old.sessionEpoch !== record.sessionEpoch) return false;
      }
      for (const [slotRef, stage] of Object.entries(state.staging)) if (stage.accountRef === record.accountRef && stage.phase === 'active' && slotRef !== record.slotRef) stage.phase = 'retired';
      if (record.slotRef) state.staging[record.slotRef]!.phase = 'active';
      if (record.action === 'revoke' && unresolved(record.provider) && !receipt) state.revocations[record.operationRef] =
        { accountRef: record.accountRef, slots: [...record.cleanup], phase: 'prepared', ownerRef: null, dispatchActive: false };
      state.identities[record.accountRef] = { principalRef: record.principalRef, kind: record.kind };
      state.controls[record.accountRef] = structuredClone(record);
      state.floors[record.accountRef] = { revision: record.revision, credentialGeneration: record.credentialGeneration,
        sessionEpoch: record.sessionEpoch, tombstoned: floor?.tombstoned === true || record.status === 'forgotten',
        revocation: record.action === 'revoke' && unresolved(record.provider)
          ? floor?.revocation ?? { operationRef: record.operationRef, slots: [...record.cleanup] } : null };
      return true;
    }),
    async stage(input) {
      const slotRef = randomUUID();
      await atomic(input.installationRef, async state => {
        if (retireMissing(state, input.accountRef) || state.identities[input.accountRef]?.principalRef !== input.principalRef || await owner.status(owner.ref) !== 'live') unavailable();
        state.staging[slotRef] = { accountRef: input.accountRef, principalRef: input.principalRef, operationRef: input.operationRef,
          ownerRef: owner.ref, phase: 'creating', namespaceRef: null, verified: false, abandonRequested: false, deleteRef: null };
      });
      try {
        await native.create(slotRef, input);
        await atomic(input.installationRef, state => { const stage = state.staging[slotRef];
          if (!stage || stage.phase !== 'creating') unavailable(); stage.phase = stage.abandonRequested ? 'abandoned' : 'staged'; });
        return slotRef;
      } catch (error) {
        await atomic(input.installationRef, state => { const stage = state.staging[slotRef]; if (stage?.phase === 'creating') stage.phase = 'abandoned'; }).catch(() => {});
        throw error;
      }
    },
    async verifySlot(slotRef, context) {
      const result = await atomic(context.installationRef, async state => {
      if (!await verifyContext(state, slotRef, context)) return null;
      if (state.lostSlots[slotRef]) return { state: 'missing' as const };
      const observed = await native.verify(slotRef);
      if ('state' in observed) { if (context.credentialGeneration !== undefined) state.lostSlots[slotRef] = true; return { state: 'missing' as const }; }
      const stage = state.staging[slotRef]!;
      if (observed.principalRef === stage.principalRef) { stage.verified = true; stage.namespaceRef = observed.namespaceRef; }
      return { slotRef, ...observed };
      });
      if (!result) unavailable();
      return result;
    },
    abandonStage: (installationRef, operationRef) => atomic(installationRef, state => {
      for (const stage of Object.values(state.staging)) if (stage.ownerRef === owner.ref && stage.operationRef === operationRef) {
        if (stage.phase === 'creating') stage.abandonRequested = true;
        if (stage.phase === 'staged') stage.phase = 'abandoned';
      }
    }),
    async deleteSlot(installationRef, slotRef) {
      const deleteRef = randomUUID();
      const claimed = await atomic(installationRef, async state => {
        if (!state.staging[slotRef]) return 'absent' as const;
        if (!await collectible(state, slotRef)) return false;
        Object.assign(state.staging[slotRef], { phase: 'deleting', deleteRef }); return true;
      });
      if (!claimed) return false;
      if (claimed === 'absent') return true;
      // The durable deleting claim prohibits activation while native erase is
      // outside the storage transaction. Retries are idempotent and fenced.
      await native.erase(slotRef);
      return atomic(installationRef, state => {
        if (!state.staging[slotRef]) return true;
        if (state.staging[slotRef].deleteRef !== deleteRef) return false;
        delete state.staging[slotRef]; return true;
      });
    },
    listOrphans: installationRef => atomic(installationRef, async state => {
      const result = []; for (const slotRef of Object.keys(state.staging)) if (await collectible(state, slotRef)) result.push(slotRef); return result;
    }),
    async revokeProvider(installationRef, operationRef, slotRef) {
      const claimed = await atomic(installationRef, state => {
        const request = state.revocations[operationRef];
        if (!request || !slotRef || !request.slots.includes(slotRef)) return false;
        if (request.phase !== 'prepared') return false;
        request.phase = 'dispatching'; request.ownerRef = owner.ref; request.dispatchActive = true; return true;
      });
      if (!claimed) return atomic(installationRef, state => {
        const phase = state.revocations[operationRef]?.phase; return terminal(phase ?? '') ? phase as Receipt : 'unknown';
      });
      let result: Receipt = 'unknown';
      try { result = await native.revoke(operationRef, slotRef!); } catch { /* Dispatched outcome remains unknown. */ }
      if (!['confirmed', 'pending', 'unknown', 'not-dispatched'].includes(result)) result = 'unknown';
      return atomic(installationRef, state => { const request = state.revocations[operationRef];
        if (!request || !request.dispatchActive || request.ownerRef !== owner.ref) unavailable();
        if (!terminal(request.phase)) request.phase = result;
        request.dispatchActive = false; return request.phase as Receipt; });
    },
    async providerOutcome(installationRef, operationRef) {
      const phase = await atomic(installationRef, state => {
        const request = state.revocations[operationRef];
        if (!request) return 'not-dispatched' as const;
        // This atomic cancellation wins against dispatch admission. A caller
        // cannot later send a canceled prepared operation.
        if (request.phase === 'prepared') request.phase = 'not-dispatched';
        return request.phase;
      });
      if (terminal(phase)) return phase as Receipt;
      let result: Receipt = 'unknown'; try { result = await native.outcome(operationRef); } catch { /* read only */ }
      if (!['confirmed', 'pending', 'unknown', 'not-dispatched'].includes(result)) result = 'unknown';
      // No-send evidence cannot cancel an admitted live sender. A positive
      // broker stop proof removes that future dispatch possibility.
      return atomic(installationRef, async state => { const request = state.revocations[operationRef]; if (!request) unavailable();
        if (terminal(request.phase)) return request.phase as Receipt;
        if (result === 'not-dispatched' && request.dispatchActive && await owner.status(request.ownerRef!) !== 'closed') result = 'unknown';
        request.phase = result;
        return result;
      });
    },
  };
}
