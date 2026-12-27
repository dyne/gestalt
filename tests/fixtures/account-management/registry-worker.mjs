import fs from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';

if (process.env.REGISTRY_TEST_INTERRUPT === '1') {
  fs.rename = async () => {
    // Keep an actual event-loop resource alive until the parent kills us.
    setInterval(() => {}, 1000);
    process.send({ event: 'before-rename' });
    await new Promise(() => {});
  };
  syncBuiltinESMExports();
}
const { openPrivateAccountRegistry } = await import('../../../src/cli/accounts/registry.ts');
const registry = await openPrivateAccountRegistry(JSON.parse(process.env.REGISTRY_TEST_OPTIONS));
process.send({ event: 'ready' });
process.once('message', async ({ prefix, count }) => {
  process.send({ event: 'attempting' });
  try {
    for (let index = 0; index < count; index++) {
      await registry.registerMetadata({ principalRef: prefix + index, kind: 'codex', label: prefix + index });
    }
    await registry.close();
    process.disconnect();
  } catch (error) {
    process.send({ event: 'failed', code: error.code });
    await registry.close(); process.exitCode = 1; process.disconnect();
  }
});
