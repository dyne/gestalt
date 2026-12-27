import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { applyGitIdentity } from '../src/cli/runtime/git-identity.mjs';

test('Gestalt reuses the Mobile identity and appends signing policy without changing user config', async t => {
  const HOME = await mkdtemp(join(tmpdir(), 'gestalt-git-'));
  t.after(() => rm(HOME, { recursive:true, force:true }));
  const base = { ...process.env, HOME, GIT_CONFIG_COUNT:'1', GIT_CONFIG_KEY_0:'demo.setting', GIT_CONFIG_VALUE_0:'existing' };
  const env = {...base};
  await applyGitIdentity(env);
  assert.deepEqual(env,base);
  const dir = join(HOME,'.codex-gestalt','gestalt-mobile');
  await mkdir(dir,{recursive:true});
  const save = data => writeFile(join(dir,'git.json'),JSON.stringify(data),{mode:0o600});
  const identity = {name:'Test User',email:'user@example.invalid',fingerprint:'A'.repeat(40)};
  await save(identity);
  await applyGitIdentity(env);
  const config = key => execFileSync('git',['config','--get',key],{cwd:HOME,env,encoding:'utf8'}).trim();
  assert.equal(config('demo.setting'),'existing');
  assert.equal(config('commit.gpgsign'),'true');
  assert.equal(config('user.signingkey'),identity.fingerprint);
  assert.equal(config('gpg.format'),'openpgp');
  assert.equal(env.GIT_AUTHOR_EMAIL,identity.email);
  assert.equal(env.GIT_COMMITTER_NAME,identity.name);
  await save({...identity,fingerprint:''});
  Object.assign(env,base);
  await applyGitIdentity(env);
  assert.equal(config('commit.gpgsign'),'false');
  await save({...identity,fingerprint:'bad'});
  await assert.rejects(applyGitIdentity({...base}), /Configuration → Git and GPG → Git commits\./);
});

test('absent or empty managed identity preserves independent author/committer and existing required-sign policy', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'gestalt-git-inherited-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const inherited = { HOME: directory, GIT_AUTHOR_NAME: 'Author', GIT_AUTHOR_EMAIL: 'author@example.invalid',
    GIT_COMMITTER_NAME: 'Committer', GIT_COMMITTER_EMAIL: 'committer@example.invalid',
    GIT_CONFIG_COUNT: '2', GIT_CONFIG_KEY_0: 'commit.gpgsign', GIT_CONFIG_VALUE_0: 'true',
    GIT_CONFIG_KEY_1: 'user.signingkey', GIT_CONFIG_VALUE_1: 'B'.repeat(40) };
  for (const empty of [false, true]) {
    if (empty) {
      const settings = join(directory, '.codex-gestalt', 'gestalt-mobile'); await mkdir(settings, { recursive: true });
      await writeFile(join(settings, 'git.json'), JSON.stringify({ name: '', email: '', fingerprint: '' }), { mode: 0o600 });
    }
    const environment = { ...inherited }; await applyGitIdentity(environment); assert.deepEqual(environment, inherited);
  }
});
