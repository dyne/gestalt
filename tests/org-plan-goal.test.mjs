import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { buildCli } from '../scripts/build-cli.mjs';

test('prints one pasteable goal for the selected file in the existing session', async t => {
  const temp = await mkdtemp(join(tmpdir(), 'gestalt goal '));
  t.after(() => rm(temp, { recursive: true, force: true }));
  const file = join(temp, 'milestone $&.org');
  await writeFile(file, '#+TITLE: private plan contents');
  const bundle = await buildCli(resolve('.'), join(temp, 'gestalt.mjs'));
  const commands = [[process.execPath, bundle]];
  if (process.platform !== 'win32') commands.push(['bash', resolve('public/gestalt')]);
  const outputs = new Set();
  for (const [command, entry] of commands) {
    for (const prefix of [[], ['cli']]) {
      const args = [entry, ...prefix, '/org-plan-goal'];
      const result = spawnSync(command, [...args, file], { encoding: 'utf8' });
      assert.equal(result.status, 0, result.stderr);
      assert.match(result.stdout, /^\/goal .*terminal whole-plan acceptance\.\r?\n$/);
      assert.ok(result.stdout.includes(JSON.stringify(await realpath(file))));
      assert.ok(!result.stdout.includes('private plan contents'));
      outputs.add(result.stdout);
      for (const invalid of [[], [temp], [file, file], [join(temp, 'missing.org')]]) {
        const denied = spawnSync(command, [...args, ...invalid], { encoding: 'utf8' });
        assert.notEqual(denied.status, 0);
        assert.equal(denied.stdout, '');
      }
    }
  }
  assert.equal(outputs.size, 1);
});
