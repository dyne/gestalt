import { join } from 'node:path';
import { openPrivateAccountRegistry } from '../../../src/cli/accounts/registry.ts';
import { createAccountLifecycle } from '../../../src/cli/accounts/lifecycle.ts';
import { SyntheticLifecycleVault } from './lifecycle-vault.mjs';

const root = process.env.REGISTRY_TEST_ROOT;
const registry = await openPrivateAccountRegistry({ directory: join(root, 'registry'),
  workspaceRoots: [join(root, 'workspace')], sharedHomes: [] });
const proxy = new Proxy(registry, { get(target, key) {
  if (process.env.REGISTRY_TEST_MODE === 'reservation' && key === 'publishMetadata') return async () => {
    setInterval(() => {}, 1000);
    process.send({ event: 'initial-reserved' });
    await new Promise(() => {});
  };
  if (process.env.REGISTRY_TEST_MODE !== 'provider' && key === 'mirrorLifecycle') return async () => {
    setInterval(() => {}, 1000);
    process.send({ event: 'protected-committed' });
    await new Promise(() => {});
  };
  const value = Reflect.get(target, key); return typeof value === 'function' ? value.bind(target) : value;
} });
const vault = await new SyntheticLifecycleVault(join(root, 'vault', 'state.json')).initialize((await registry.snapshot()).installationRef);
if (process.env.REGISTRY_TEST_PROVIDER_STATE) vault.providerState = process.env.REGISTRY_TEST_PROVIDER_STATE;
if (process.env.REGISTRY_TEST_MODE === 'provider') vault.revokeReceiptGate = async () => {
  setInterval(() => {}, 1000);
  process.send({ event: 'provider-receipt', ownerRef: vault.ownerRef });
  await new Promise(() => {});
};
const lifecycle = createAccountLifecycle(proxy, vault, 'broker-test', { invalidate() {}, async close() {} });
if (process.env.REGISTRY_TEST_MODE === 'reservation') await lifecycle.enroll(JSON.parse(process.env.REGISTRY_TEST_INPUT));
else if (process.env.REGISTRY_TEST_MODE === 'provider') await lifecycle.invalidateAccount(process.env.REGISTRY_TEST_ACCOUNT, 'revoke');
else await lifecycle.replace(process.env.REGISTRY_TEST_ACCOUNT);
