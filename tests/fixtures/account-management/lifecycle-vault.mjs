import { open, readFile, rename, mkdir } from 'node:fs/promises';
import { dirname } from 'node:path';
import { randomUUID } from 'node:crypto';
import { createProtectedAccountVault, newAccountAuthorityState } from '../../../src/cli/accounts/authority.ts';

const locks = new Map();
const keys = ['version', 'installationRef', 'controls', 'floors', 'identities', 'retired', 'lostSlots', 'staging', 'revocations'];
// Synthetic storage/native primitives only. All account authority rules execute
// in the production manager module. This file is not a protected OS vault.
export class SyntheticLifecycleVault {
  kind = 'secret-service'; fault = null; state = 'ready'; providerState = 'confirmed';
  principalMismatch = false; stageGate = null; inspectGate = null; revokeGate = null; revokeReceiptGate = null; authorityGate = null;
  calls = []; ownerRef = randomUUID();
  constructor(file) { this.file = file; }
  async read() { return JSON.parse(await readFile(this.file, 'utf8')); }
  async write(value) {
    const pending = this.file + '.pending-' + randomUUID();
    const handle = await open(pending, 'wx', 0o600);
    try { await handle.writeFile(JSON.stringify(value)); await handle.sync(); } finally { await handle.close(); }
    await rename(pending, this.file);
    const parent = await open(dirname(this.file), 'r');
    try { await parent.sync(); } finally { await parent.close(); }
  }
  async locked(operation) {
    const previous = locks.get(this.file) ?? Promise.resolve();
    let release; const gate = new Promise(resolve => { release = resolve; });
    const current = previous.then(() => gate); locks.set(this.file, current); await previous;
    try { return await operation(); } finally { release(); if (locks.get(this.file) === current) locks.delete(this.file); }
  }
  trip(name) { if (this.fault === name) throw Error('SYNTHETIC_SECRET_MARKER ' + name); }
  async initialize(installationRef) {
    await mkdir(dirname(this.file), { recursive: true, mode: 0o700 });
    await this.locked(async () => {
      let state;
      try { state = await this.read(); } catch (error) {
        if (error.code !== 'ENOENT') throw error;
        state = { ...newAccountAuthorityState(installationRef), slots: {}, provider: {}, owners: {} };
      }
      state.owners[this.ownerRef] = 'live'; await this.write(state);
    });
    const storage = { atomic: async (installation, operation) => this.locked(async () => {
      const state = await this.read(), protectedState = Object.fromEntries(keys.map(key => [key, state[key]]));
      const before = JSON.stringify(protectedState), result = await operation(protectedState);
      if (JSON.stringify(protectedState) !== before) await this.write({ ...state, ...protectedState });
      return result;
    }) };
    const native = {
      kind: this.kind,
      assertAvailable: async () => { if (this.state !== 'ready') throw Error('synthetic service unavailable'); },
      inspect: async principalRef => {
        this.calls.push('inspect');
        if (this.inspectGate) { const gate = this.inspectGate; this.inspectGate = null; await gate(); }
        const snapshot = await this.read();
        return { state: snapshot.retired && snapshot.lostSlots ? this.state : 'failed', brokerRef: 'broker-test',
          principalRef, slotRef: 'namespace-' + principalRef, brokerOnly: true, principalIsolated: true };
      },
      create: async (slotRef, input) => {
        this.calls.push('stage'); this.trip('stage-before');
        await this.locked(async () => { const state = await this.read();
          state.slots[slotRef] = { ...input, slotRef, namespaceRef: 'namespace-' + input.principalRef, secret: 'SYNTHETIC_SECRET_MARKER' }; await this.write(state); });
        this.trip('stage-after'); if (this.stageGate) await this.stageGate(input);
      },
      verify: async slotRef => {
        this.calls.push('verify'); this.trip('verify');
        const slot = (await this.read()).slots[slotRef];
        return slot ? { principalRef: this.principalMismatch ? 'principal-foreign' : slot.principalRef, namespaceRef: slot.namespaceRef } : { state: 'missing' };
      },
      erase: async slotRef => {
        this.calls.push('delete'); this.trip('delete');
        await this.locked(async () => { const state = await this.read(); delete state.slots[slotRef]; await this.write(state); });
      },
      revoke: async operationRef => {
        this.calls.push('provider-revoke'); if (this.revokeGate) await this.revokeGate();
        await this.locked(async () => { const state = await this.read(); state.provider[operationRef] = this.providerState; await this.write(state); });
        if (this.revokeReceiptGate) await this.revokeReceiptGate();
        this.trip('provider-revoke'); return this.providerState;
      },
      outcome: async operationRef => { this.calls.push('provider-read'); this.trip('provider-read'); return (await this.read()).provider[operationRef] ?? 'unknown'; },
    };
    const owner = { ref: this.ownerRef, status: async ref => (await this.read()).owners[ref] ?? 'unknown' };
    this.authority = createProtectedAccountVault(storage, native, owner);
    return this;
  }
  // Test driver supplies positive owner-stop evidence, never PID/age guesses.
  async confirmStoppedOwner(ownerRef) { await this.locked(async () => { const state = await this.read(); state.owners[ownerRef] = 'closed'; await this.write(state); }); }
  inspect(...args) { return this.authority.inspect(...args); }
  readControl(...args) { this.trip('read-control'); return this.authority.readControl(...args); }
  readFloor(...args) { this.trip('read-floor'); return this.authority.readFloor(...args); }
  isRetired(...args) { return this.authority.isRetired(...args); }
  async inspectAuthority(...args) {
    this.trip('read-control'); this.trip('read-floor'); this.trip('read-authority');
    if (this.authorityGate) { const gate = this.authorityGate; this.authorityGate = null; await gate(); }
    return this.authority.inspectAuthority(...args);
  }
  listAccounts(...args) { return this.authority.listAccounts(...args); }
  async compareAndSwap(...args) {
    this.calls.push('commit'); this.trip('commit-before');
    const result = await this.authority.compareAndSwap(...args);
    if (result && this.fault === 'commit-uncertain') { this.fault = 'read-control'; throw Error('lost acknowledgement'); }
    if (result) this.trip('commit-after'); return result;
  }
  stage(...args) { return this.authority.stage(...args); }
  verifySlot(...args) { return this.authority.verifySlot(...args); }
  abandonStage(...args) { return this.authority.abandonStage(...args); }
  deleteSlot(...args) { return this.authority.deleteSlot(...args); }
  listOrphans(...args) { return this.authority.listOrphans(...args); }
  revokeProvider(...args) { return this.authority.revokeProvider(...args); }
  providerOutcome(...args) { return this.authority.providerOutcome(...args); }
}
