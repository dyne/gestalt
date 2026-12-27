import { AccountStoreError } from './registry.ts';

type BackendKind = 'secret-service' | 'keychain' | 'credential-manager' | 'unsupported';
type ServiceState = 'ready' | 'locked' | 'missing' | 'failed' | 'unproven';
export type VaultObservation = {
  state: ServiceState;
  brokerRef: string | null;
  principalRef: string | null;
  slotRef: string | null;
  brokerOnly: boolean;
  principalIsolated: boolean;
};
// Only trusted host composition can provide an adapter. Its implementation must
// derive observations from the native service and enforced broker identity,
// never from RPC params, repository config or caller-supplied isolation proofs.
export type AccountVaultBackend = {
  kind: BackendKind;
  inspect(principalRef: string): Promise<VaultObservation>;
};
type VaultRequest = { principalRef: string };
type Readiness = {
  backend: BackendKind; available: boolean; state: ServiceState;
  code: 'VAULT_UNAVAILABLE' | 'ISOLATION_UNPROVEN' | 'PRINCIPAL_MISMATCH' | null;
};
const reference = (value: unknown): value is string => typeof value === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(value);
function exact(value: unknown, keys: string[]): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value) &&
    Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
}
const nativeKind = (): BackendKind => ({ linux: 'secret-service', darwin: 'keychain', win32: 'credential-manager' } as
  Record<string, BackendKind>)[process.platform] ?? 'unsupported';
const unavailableNativeBackend: AccountVaultBackend = {
  kind: nativeKind(),
  async inspect() {
    return { state: 'unproven', brokerRef: null, principalRef: null, slotRef: null,
      brokerOnly: false, principalIsolated: false };
  },
};

// Readiness is intentionally separate from credential retrieval/lifecycle. Every
// call makes a fresh observation; a formerly unlocked store is never cached.
export function createAccountVaultReadiness(
  backend: AccountVaultBackend = unavailableNativeBackend,
  expectedBrokerRef: string = 'unadmitted-native-broker',
) {
  if (!reference(expectedBrokerRef) ||
      !['secret-service', 'keychain', 'credential-manager', 'unsupported'].includes(backend.kind))
    throw new AccountStoreError('REQUEST_INVALID');
  const backendKind = backend.kind;
  const inspect = backend.inspect.bind(backend);
  const slots = new Map<string, string>();

  async function observe(request: VaultRequest): Promise<{ status: Readiness; slotRef: string | null; principalRef: string }> {
    if (!exact(request, ['principalRef']) || !reference(request.principalRef))
      throw new AccountStoreError('REQUEST_INVALID');
    const principalRef = request.principalRef;
    const denied = (state: ServiceState, code: NonNullable<Readiness['code']>) =>
      ({ status: { backend: backendKind, available: false, state, code }, slotRef: null, principalRef });
    let value: unknown;
    try { value = await inspect(principalRef); }
    catch { return denied('failed', 'VAULT_UNAVAILABLE'); }
    if (!exact(value, ['state', 'brokerRef', 'principalRef', 'slotRef', 'brokerOnly', 'principalIsolated']) ||
        typeof value.state !== 'string' || !['ready', 'locked', 'missing', 'failed', 'unproven'].includes(value.state) ||
        typeof value.brokerOnly !== 'boolean' || typeof value.principalIsolated !== 'boolean')
      return denied('failed', 'VAULT_UNAVAILABLE');
    const state = value.state as ServiceState;
    if (state === 'locked' || state === 'missing' || state === 'failed') return denied(state, 'VAULT_UNAVAILABLE');
    if (state !== 'ready' || backendKind === 'unsupported' || value.brokerRef !== expectedBrokerRef ||
        value.brokerOnly !== true || value.principalIsolated !== true || !reference(value.slotRef))
      return denied('unproven', 'ISOLATION_UNPROVEN');
    if (value.principalRef !== principalRef) return denied('unproven', 'PRINCIPAL_MISMATCH');
    const previous = slots.get(value.slotRef);
    if (previous !== undefined && previous !== principalRef) {
      slots.set(value.slotRef, ''); // Fence both principals after contradictory evidence.
      return denied('unproven', 'ISOLATION_UNPROVEN');
    }
    // Distinct names alone are insufficient, but a reused observed slot is an
    // immediate contradiction of the backend's principal isolation assertion.
    slots.set(value.slotRef, principalRef);
    return { status: { backend: backendKind, available: true, state: 'ready', code: null }, slotRef: value.slotRef, principalRef };
  }

  return {
    async status(request: VaultRequest): Promise<Readiness> { return (await observe(request)).status; },
    async requireReady(request: VaultRequest) {
      const { status, slotRef, principalRef } = await observe(request);
      if (!status.available) throw new AccountStoreError(status.code!);
      // Host-only metadata, never a credential or reusable runtime authority.
      return { principalRef, slotRef: slotRef! };
    },
  };
}
