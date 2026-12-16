// Real packaged Unix manager, Agents borrower and Mobile storage adapters.
// Only the legacy Mobile v1 input needs a fixture. All cleanup is scoped to the test's own workspace.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { access, mkdir, mkdtemp, readFile, realpath, rm, rmdir, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { scratchContext } from '../src/cli/runtime/scratch-owner.mjs';
import { sessionScratch } from './session-scratch-fixture.mjs';
import {
  borrowSessionScratch,
  resolveSessionScratch,
} from '../../gestalt-agents/plugins/context-mode/scripts/session-scratch.mjs';
import { FilesystemScratchCleanup } from '../../gestalt-mobile/dist/server/server/platform/scratch/filesystem-scratch-cleanup.js';
import { FilesystemSessionScratch } from '../../gestalt-mobile/dist/server/server/platform/scratch/filesystem-session-scratch.js';
import { FilesystemWorkspaceForget } from '../../gestalt-mobile/dist/server/server/platform/scratch/filesystem-workspace-forget.js';
import { migrate } from '../../gestalt-mobile/dist/server/server/platform/persistence/migrate.js';

const backend = process.env.GESTALT_TEST_NPM_PACKAGE === '1' ? 'npm/lib' : 'cli';
const launcher = await readFile(new URL('../dist/' + backend + '/legacy/gestalt', import.meta.url), 'utf8');
const program = launcher.match(
  /^\/\/ BEGIN SESSION SCRATCH RUNTIME\n([\s\S]*?)^\/\/ END SESSION SCRATCH RUNTIME/m,
)[1];
const manager = new Function(
  'require',
  program + '\nreturn {scratchAllocate, scratchRelease, scratchBorrow};',
)(createRequire(import.meta.url));

async function workspace(t) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'gestalt scratch contracts ')));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

function rememberRuntime(t, context) {
  if (context.runtime) {
    // Only the specific directory allocated by our producer in this fixture.
    const { directory } = context.runtime;
    t.after(() => rm(directory, { recursive: true, force: true }));
  }
}
const absent = (file) => assert.rejects(access(file), { code: 'ENOENT' });

test('manager owner waits for the Agents borrower and Mobile retires both roots after release', async (t) => {
  const root = await workspace(t);
  const owner = manager.scratchAllocate(root, 'cli-session', 'integration');
  const { context } = owner;
  rememberRuntime(t, context);
  const env = { GESTALT_SESSION_TMP_CONTEXT: JSON.stringify(context) };
  assert.deepEqual(resolveSessionScratch(env), context);
  assert.deepEqual(scratchContext(env), context);
  const lease = borrowSessionScratch(env);
  assert.equal(manager.scratchRelease(owner), false);
  const cleanup = () => new FilesystemScratchCleanup().cleanWorkspace(root, () => []);
  assert.equal((await cleanup()).removed, 0);
  await access(context.markerPath);
  lease.release();
  assert.equal(manager.scratchRelease(owner), true);
  assert.throws(() => borrowSessionScratch(env));
  assert.equal((await cleanup()).removed, 1);
  await absent(context.directory);
  if (context.runtime) await absent(context.runtime.directory);
});

for (const version of [1, 2]) {
  test('Mobile v' + version + ' restart and Forget preserve both borrowers until release', async (t) => {
    const workspacePath = await workspace(t);
    const session = { id: 'relay-fixture', workspacePath };
    if (version === 1) await sessionScratch(workspacePath, session.id);
    const allocate = () => new FilesystemSessionScratch().allocate(session);
    const current = await allocate();
    const context = scratchContext(current.environment);
    rememberRuntime(t, context);
    assert.equal(context.schemaVersion, version);
    assert.deepEqual(resolveSessionScratch(current.environment), context);
    const first = manager.scratchBorrow(context, 'test-cli');
    const second = borrowSessionScratch(current.environment);
    const sentinel = join(context.directory, 'work');
    await writeFile(sentinel, 'pending');
    const restarted = await allocate();
    assert.deepEqual(scratchContext(restarted.environment), context);
    const db = new DatabaseSync(':memory:');
    t.after(() => db.close());
    migrate(db);
    const id = randomUUID();
    db.prepare(
      'INSERT INTO workspace_forget_locks(workspace_path,session_id,operation_id) VALUES(?,?,?)',
    ).run(workspacePath, session.id, id);
    const forget = () =>
      new FilesystemWorkspaceForget(db).clean(
        session,
        id,
        () => true,
        () => [session],
      );
    await assert.rejects(forget());
    assert.equal(manager.scratchRelease(first), true);
    await assert.rejects(forget());
    assert.equal(await readFile(sentinel, 'utf8'), 'pending');
    second.release();
    const result = await forget();
    await result.release();
    await absent(join(workspacePath, 'tmp'));
    if (context.runtime) await absent(context.runtime.directory);
  });
}

test('interrupted owner publication cannot be borrowed or mistaken for a released session', async (t) => {
  const root = await workspace(t);
  const { context, environment } = await sessionScratch(root);
  const fence = join(root, '.gestalt-scratch-lock');
  await mkdir(fence, { mode: 0o700 });
  assert.throws(() => borrowSessionScratch(environment));
  await assert.rejects(new FilesystemSessionScratch().allocate({ workspacePath: root, id: 'relay-fixture' }));
  await access(context.markerPath);
  await rmdir(fence);
  await writeFile(context.markerPath, '{');
  assert.throws(() => resolveSessionScratch(environment));
  assert.throws(() => scratchContext(environment));
  const result = await new FilesystemScratchCleanup().cleanWorkspace(root, () => []);
  assert.equal(result.removed, 0);
  await access(context.markerPath);
});
