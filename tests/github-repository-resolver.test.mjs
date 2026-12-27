import assert from 'node:assert/strict';
import test from 'node:test';
import { AsyncLocalStorage } from 'node:async_hooks';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtemp, mkdir, rm, symlink, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { openPrivateAccountRegistry, AccountStoreError } from '../src/cli/accounts/registry.ts';
import { createGitHubAccountManager } from '../src/cli/accounts/github.ts';
import { createHostGitHubProvider } from '../src/cli/accounts/github-input.ts';
import { createGitHubRepositoryResolver, parseGitHubRemote } from '../src/cli/accounts/github-repositories.ts';
import { inspectGitHubReadOnly, parseGitHubPermissionRequirements } from '../src/cli/accounts/github-diagnostics.ts';
import { SyntheticLifecycleVault } from './fixtures/account-management/lifecycle-vault.mjs';

const linux = { skip: process.platform !== 'linux', timeout: 15000 }, marker = 'SYNTHETIC_GITHUB_PRIVATE_MARKER';
const command = promisify(execFile), now = Date.UTC(2026, 11, 26), selected = { workspaceRef: 'workspace', repositoryRef: 'project' };
const code = expected => error => error.code === expected && error.message === expected && !String(error.stack).includes(marker);
function deferred() { let resolve; const promise = new Promise(r => { resolve = r; }); return { promise, resolve }; }
const profile = { host: 'github.com', actorId: '1', ownerId: '11', repositoryIds: ['101', '102'], expiresAt: null, expirationSource: 'unknown', lastCheckedAt: now };

for (const remote of ['https://GitHub.com/Acme/Project.git', 'git@github.com:acme/project.git', 'ssh://git@github.com/acme/project'])
  test(`canonical GitHub remote ${remote}`, () => assert.deepEqual(parseGitHubRemote(remote), { host: 'github.com', owner: 'acme', repository: 'project' }));
test('remote parser rejects secrets, helper transports, ports, escapes and other hosts without echoing input', () => {
  for (const remote of ['https://'+marker+'@github.com/acme/project', 'https://github.com/acme/project?token='+marker,
    'https://github.com.evil.invalid/acme/project', 'https://github.com:443/acme/project', 'ext::'+marker,
    'file:///tmp/project', 'https://github.com/acme/%2fproject', 'https://github.com/../project',
    'https://github.com/acme/project\n', 'https://github.com/acme/project '])
    assert.throws(() => parseGitHubRemote(remote), code('MAPPING_INVALID'));
});
test('permission requirements retain AND/OR structure and never imply token grants', () => {
  assert.deepEqual(parseGitHubPermissionRequirements('pull_requests=read,contents=read; issues=write,contents=read'), [
    [{ permission: 'pull_requests', level: 'read' }, { permission: 'contents', level: 'read' }],
    [{ permission: 'issues', level: 'write' }, { permission: 'contents', level: 'read' }],
  ]);
  for (const header of [null, '', marker+'=write', 'contents='+marker, 'contents=read,contents=write', 'contents=read;'])
    assert.equal(parseGitHubPermissionRequirements(header), null);
});
for (const [status, headers, reason, remediation] of [
  [401, {}, 'authentication-required', 'replace-credential'],
  [403, {}, 'permission-or-policy', 'check-owner-repositories-approval-and-policy'],
  [404, {}, 'not-found-or-hidden', 'check-owner-repositories-approval-and-policy'],
  [429, { 'retry-after': '120' }, 'throttled', 'wait-before-retry'],
  [403, { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': String(now / 1000 + 300) }, 'throttled', 'wait-before-retry'],
  [302, { location: 'https://evil.invalid/'+marker }, 'redirect', 'rebind-repository'],
]) test(`read-only diagnostics classify ${status} with safe remediation and unknown write rights`, async () => {
  const calls = [];
  const diagnostic = await inspectGitHubReadOnly({ host: 'github.com', owner: 'acme', repository: 'project' }, profile, async path => {
    calls.push(path); return path === '/user' ? new Response('{"id":1}') : new Response(JSON.stringify({ message: marker }), { status, headers });
  }, new AbortController().signal, () => now);
  assert.equal(diagnostic.identity, 'verified'); assert.equal(diagnostic.repositoryRead, 'unknown'); assert.equal(diagnostic.writes, 'untested');
  assert.equal(diagnostic.reason, reason); assert.equal(diagnostic.remediation, remediation); assert.equal(JSON.stringify(diagnostic).includes(marker), false);
  assert.deepEqual(calls, ['/user', '/repos/acme/project']);
  if (status === 429) assert.equal(diagnostic.retryAt, now + 120000);
});
test('offline, expired and mismatched identity remain unverified and never retry with another credential', async () => {
  let calls = 0;
  const get = async () => { calls++; throw Error(marker); };
  assert.equal((await inspectGitHubReadOnly({ host: 'github.com', owner: 'acme', repository: 'project' }, profile, get, new AbortController().signal, () => now)).reason, 'offline');
  assert.equal(calls, 1);
  assert.equal((await inspectGitHubReadOnly({ host: 'github.com', owner: 'acme', repository: 'project' }, { ...profile, expiresAt: now }, get, new AbortController().signal, () => now)).reason, 'expired');
  assert.equal(calls, 1, 'known expiry prevents dispatch');
  const mismatch = await inspectGitHubReadOnly({ host: 'github.com', owner: 'acme', repository: 'project' }, profile,
    async () => new Response('{"id":2}'), new AbortController().signal, () => now);
  assert.equal(mismatch.reason, 'identity-mismatch'); assert.equal(mismatch.identity, 'mismatch');
});

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'github-repository-')), workspace = join(root, 'workspace'), repository = join(workspace, 'project');
  await mkdir(workspace); const git = (args, cwd = workspace) => command('/usr/bin/git', args, { cwd, env: { ...process.env,
    GIT_AUTHOR_NAME: 'Synthetic', GIT_AUTHOR_EMAIL: 'synthetic@example.invalid', GIT_COMMITTER_NAME: 'Synthetic', GIT_COMMITTER_EMAIL: 'synthetic@example.invalid' } });
  await git(['init', '-q', repository]); await git(['-c', 'commit.gpgsign=false', 'commit', '--allow-empty', '-qm', 'synthetic baseline'], repository);
  await git(['remote', 'add', 'origin', 'https://github.com/acme/project.git'], repository);
  const registry = await openPrivateAccountRegistry({ directory: join(root, 'registry'), workspaceRoots: [workspace], sharedHomes: [] });
  const installationRef = (await registry.snapshot()).installationRef;
  const vault = await new SyntheticLifecycleVault(join(root, 'vault', 'state.json')).initialize(installationRef), pending = new AsyncLocalStorage();
  const f = { root, workspace, repository, registry, vault, git, clock: now, calls: [], dispatches: [], actor: 1,
    workspaces: [{ workspaceRef: 'workspace', root: workspace, repositories: [{ repositoryRef: 'project', root: repository, remoteName: 'origin' }] }],
    repoResponses: { '/repos/acme/project': { id: 101, owner: { id: 11 } }, '/repos/acme/second': { id: 102, owner: { id: 11 } } } };
  const realStage = vault.stage.bind(vault);
  vault.stage = async input => {
    const active = pending.getStore(); assert.equal(active.principalRef, input.principalRef);
    const slot = await realStage(input); await vault.locked(async () => { const state = await vault.read(); state.slots[slot].profile = active.profile; await vault.write(state); }); return slot;
  };
  const native = {
    async assertAdmitted() { if (f.denied) throw Error(marker); },
    withCandidate: (principalRef, profile, _token, operation) => pending.run({ principalRef, profile }, operation),
    async profile(account) { const state = await vault.read(), current = state.controls[account.accountRef];
      return { accountRef: account.accountRef, principalRef: account.principalRef, credentialGeneration: current.credentialGeneration,
        sessionEpoch: current.sessionEpoch, profile: state.slots[current.slotRef]?.profile }; },
    async withCredential(account, operation) {
      const state = await vault.read(), current = state.controls[account.accountRef];
      if (current.status !== 'active' || current.credentialGeneration !== account.credentialGeneration || current.sessionEpoch !== account.sessionEpoch) throw new AccountStoreError('REVOKED');
      f.dispatches.push(account.accountRef); const token = Uint8Array.from(Buffer.from(marker));
      try { return await operation(token); } finally { token.fill(0); }
    },
  };
  const provider = createHostGitHubProvider({ native, now: () => f.clock, readSecret: async () => Uint8Array.from(Buffer.from(marker)),
    locateRepository: async id => ({ owner: 'acme', repository: id === '101' ? 'project' : 'second' }),
    request: async (url, input) => {
      f.lastSignal = input.signal;
      const path = new URL(url).pathname; f.calls.push({ path, method: input.method, redirect: input.redirect });
      if (f.hook) await f.hook(path);
      if (f.offline) throw Error(marker);
      const override = f.overrides?.[path];
      return new Response(JSON.stringify(override?.body ?? (path === '/user' ? { id: f.actor, token: marker } : f.repoResponses[path] ?? { message: marker })),
        { status: override?.status ?? (path === '/user' || f.repoResponses[path] ? 200 : 404),
          headers: { ...(f.expiration ? { 'GitHub-Authentication-Token-Expiration': new Date(f.expiration).toISOString() } : {}), ...override?.headers } });
    },
  });
  const shared = { registry, vault, brokerRef: 'broker-test', provider, now: () => f.clock, sessions: { invalidate() {}, async close() {} } };
  f.manager = createGitHubAccountManager({ ...shared, authorize: async () => {} });
  f.add = label => f.manager.add({ label: label ?? 'Connection', ownerId: '11', repositoryIds: ['101', '102'] });
  f.newResolver = changes => createGitHubRepositoryResolver({ ...shared, gitExecutable: '/usr/bin/git',
    workspaces: async () => { if (f.inventoryHook) await f.inventoryHook(); return f.workspaces; },
    authorize: async (operation, selection, accountRef) => { if (f.authorize) await f.authorize(operation, selection, accountRef); }, ...changes });
  f.resolver = f.newResolver();
  f.remote = url => git(['remote', 'set-url', 'origin', url], repository);
  f.use = () => f.resolver.withSelection(selected, async selection => selection);
  t.after(async () => { await registry.close(); await rm(root, { recursive: true, force: true }); }); return f;
}

test('eligible default resolves exact canonical workspace and repository via current read-only probes', linux, async t => {
  const f = await fixture(t), { accountRef } = await f.add(); await f.manager.setDefault({ accountRef });
  const result = await f.use(); assert.equal(result.accountRef, accountRef); assert.equal(result.repositoryId, '101'); assert.equal(result.source, 'default');
  assert.equal(result.ownerId, '11'); assert.ok(f.calls.every(item => item.method === 'GET'));
  const diagnostic = await f.resolver.diagnose(selected); assert.equal(diagnostic.reason, 'ok'); assert.equal(diagnostic.writes, 'untested');
});
test('explicit canonical binding persists and wins over later defaults; forgotten binding never falls back', linux, async t => {
  const f = await fixture(t), first = await f.add(), second = await f.add('Second');
  await f.resolver.bind({ ...selected, accountRef: first.accountRef }); await f.manager.setDefault({ accountRef: second.accountRef });
  const binding = (await f.registry.gitHubBindings()).bindings[0]; assert.equal(binding.repositoryRoot, f.repository); assert.equal(binding.commonDirectory, join(f.repository, '.git'));
  assert.equal((await f.use()).accountRef, first.accountRef);
  await f.manager.remove({ accountRef: first.accountRef }); await assert.rejects(f.use(), code('ACCOUNT_UNAVAILABLE'));
});
test('omitted default requires selection; invalid explicit selection cannot become default', linux, async t => {
  const f = await fixture(t), row = await f.add(); await assert.rejects(f.use(), code('SELECTION_REQUIRED'));
  await f.manager.setDefault({ accountRef: row.accountRef });
  for (const accountRef of [null, '', 'missing']) await assert.rejects(f.resolver.diagnose({ ...selected, accountRef }), code(accountRef === 'missing' ? 'ACCOUNT_UNAVAILABLE' : 'REQUEST_INVALID'));
});
test('worktrees retain separate canonical roots while sharing the common directory', linux, async t => {
  const f = await fixture(t), row = await f.add(), worktree = join(f.workspace, 'worktree');
  await f.git(['worktree', 'add', '-q', '-b', 'test-worktree', worktree], f.repository);
  f.workspaces[0].repositories.push({ repositoryRef: 'worktree', root: worktree, remoteName: 'origin' });
  await f.resolver.bind({ ...selected, accountRef: row.accountRef });
  await f.resolver.bind({ workspaceRef: 'workspace', repositoryRef: 'worktree', accountRef: row.accountRef });
  const bindings = (await f.registry.gitHubBindings()).bindings; assert.equal(bindings.length, 2);
  assert.equal(bindings[0].commonDirectory, bindings[1].commonDirectory); assert.notEqual(bindings[0].repositoryRoot, bindings[1].repositoryRoot);
});
test('aliases of one canonical repository and overlapping workspace registrations are rejected as ambiguous', linux, async t => {
  const f = await fixture(t), row = await f.add(); await f.manager.setDefault({ accountRef: row.accountRef });
  const alias = join(f.workspace, 'alias'); await symlink(f.repository, alias);
  f.workspaces[0].repositories.push({ repositoryRef: 'alias', root: alias, remoteName: 'origin' });
  await assert.rejects(f.use(), code('MAPPING_AMBIGUOUS')); f.workspaces[0].repositories.pop();
  f.workspaces.push({ workspaceRef: 'nested', root: f.repository, repositories: [] });
  await assert.rejects(f.use(), code('MAPPING_AMBIGUOUS'));
});
test('multiple fetch remotes are ambiguous and raw credential remotes never reach provider dispatch', linux, async t => {
  const f = await fixture(t), row = await f.add(); await f.manager.setDefault({ accountRef: row.accountRef }); f.calls.length = 0;
  await f.git(['config', '--add', 'remote.origin.url', 'https://github.com/acme/second.git'], f.repository);
  await assert.rejects(f.use(), code('MAPPING_AMBIGUOUS'));
  await f.git(['config', '--unset-all', 'remote.origin.url'], f.repository);
  await f.git(['config', 'remote.origin.url', 'https://'+marker+'@github.com/acme/project.git'], f.repository);
  await assert.rejects(f.use(), code('MAPPING_INVALID')); assert.equal(f.calls.length, 0);
});
test('renamed path is accepted only with the same pinned IDs; fork to another allowed repository requires rebind', linux, async t => {
  const f = await fixture(t), row = await f.add(); await f.resolver.bind({ ...selected, accountRef: row.accountRef });
  f.repoResponses['/repos/acme/renamed'] = { id: 101, owner: { id: 11 } }; await f.remote('https://github.com/acme/renamed.git');
  assert.equal((await f.use()).repositoryId, '101');
  await f.remote('https://github.com/acme/second.git'); await assert.rejects(f.use(), code('SCOPE_MISMATCH'));
  const diagnostic = await f.resolver.diagnose(selected); assert.equal(diagnostic.reason, 'repository-mismatch'); assert.equal(diagnostic.repositoryRead, 'unknown');
  await f.resolver.bind({ ...selected, accountRef: row.accountRef }); assert.equal((await f.use()).repositoryId, '102');
});
test('foreign owner and changed authenticated actor deny use with explicit safe diagnostics', linux, async t => {
  const f = await fixture(t), row = await f.add(); await f.manager.setDefault({ accountRef: row.accountRef });
  f.repoResponses['/repos/acme/project'] = { id: 101, owner: { id: 22 } };
  assert.equal((await f.resolver.diagnose(selected)).reason, 'repository-mismatch'); await assert.rejects(f.use(), code('ACCESS_UNVERIFIED'));
  f.actor = 2; assert.equal((await f.resolver.diagnose(selected)).reason, 'identity-mismatch'); await assert.rejects(f.use(), code('ACCESS_UNVERIFIED'));
});
test('pending approval, hidden 404, throttling and offline remain unknown; required permissions never verify writes', linux, async t => {
  const f = await fixture(t), row = await f.add(); await f.manager.setDefault({ accountRef: row.accountRef });
  for (const [status, headers, reason] of [[403, {}, 'permission-or-policy'], [404, {}, 'not-found-or-hidden'], [429, { 'retry-after': '10' }, 'throttled']]) {
    f.overrides = { '/repos/acme/project': { status, headers, body: { message: marker, approval: 'pending' } } };
    const diagnostic = await f.resolver.diagnose(selected); assert.equal(diagnostic.reason, reason); assert.equal(diagnostic.repositoryRead, 'unknown');
    await assert.rejects(f.use(), code('ACCESS_UNVERIFIED'));
  }
  f.overrides = { '/repos/acme/project': { status: 200, headers: { 'X-Accepted-GitHub-Permissions': 'contents=write,actions=write' }, body: { id: 101, owner: { id: 11 }, permissions: { admin: true }, token: marker } } };
  const read = await f.resolver.diagnose(selected); assert.equal(read.repositoryRead, 'verified'); assert.equal(read.writes, 'untested'); assert.equal(read.requiredPermissions[0][0].level, 'write');
  assert.equal(JSON.stringify(read).includes(marker), false); f.offline = true; assert.equal((await f.resolver.diagnose(selected)).reason, 'offline');
});
for (const event of ['forget', 'remote-change', 'default-change']) test(`held provider read after ${event} cannot admit downstream use and every gate settles`, linux, async t => {
  const f = await fixture(t), row = await f.add(), second = await f.add('Second'); await f.manager.setDefault({ accountRef: row.accountRef });
  const entered = deferred(), release = deferred(); let invoked = false, held = false;
  f.hook = async path => { if (path === '/repos/acme/project' && !held) { held = true; entered.resolve(); await release.promise; } };
  const pending = f.resolver.withSelection(selected, async () => { invoked = true; }); void pending.catch(() => {});
  try {
    await entered.promise; assert.equal(held, true);
    if (event === 'forget') await f.manager.remove({ accountRef: row.accountRef });
    if (event === 'remote-change') await f.remote('https://github.com/acme/second.git');
    if (event === 'default-change') await f.manager.setDefault({ accountRef: second.accountRef });
  } finally { release.resolve(); await assert.rejects(pending); }
  assert.equal(invoked, false);
});
test('missing configured binding state fails closed instead of silently selecting default', linux, async t => {
  const f = await fixture(t), row = await f.add(); await f.resolver.bind({ ...selected, accountRef: row.accountRef });
  await f.manager.setDefault({ accountRef: row.accountRef }); await unlink(join(f.root, 'registry', 'github-bindings.json'));
  await assert.rejects(f.use(), code('REGISTRY_UNAVAILABLE'));
});
test('binding compare-and-swap permits one concurrent update and rejects stale revisions', linux, async t => {
  const f = await fixture(t), row = await f.add(); await f.resolver.bind({ ...selected, accountRef: row.accountRef });
  const state = await f.registry.gitHubBindings(), binding = state.bindings[0];
  const results = await Promise.allSettled([f.registry.setGitHubBinding(binding, state.revision), f.registry.setGitHubBinding(binding, state.revision)]);
  assert.equal(results.filter(item => item.status === 'fulfilled').length, 1);
  const rejected = results.find(item => item.status === 'rejected'); assert.equal(rejected.reason.code, 'REQUEST_CONFLICT');
  assert.equal((await f.registry.gitHubBindings()).revision, state.revision + 1);
});
test('caller authority is rechecked after provider reads before dispatching downstream work', linux, async t => {
  const f = await fixture(t), row = await f.add(); await f.manager.setDefault({ accountRef: row.accountRef }); let invoked = false;
  f.hook = async path => { if (path.startsWith('/repos/')) f.authorize = async () => { throw Error(marker); }; };
  await assert.rejects(f.resolver.withSelection(selected, async () => { invoked = true; }), code('CALLER_DENIED'));
  assert.equal(invoked, false);
});

for (const changed of ['repository-ref', 'workspace-ref']) test(`changing ${changed} cannot bypass a canonical binding; explicit rebind repairs it once`, linux, async t => {
  const f = await fixture(t), first = await f.add(), second = await f.add('Second');
  await f.resolver.bind({ ...selected, accountRef: first.accountRef }); await f.manager.setDefault({ accountRef: second.accountRef });
  const registered = { ...selected };
  if (changed === 'repository-ref') { registered.repositoryRef = 'renamed-repository-ref'; f.workspaces[0].repositories[0].repositoryRef = registered.repositoryRef; }
  else { registered.workspaceRef = 'renamed-workspace-ref'; f.workspaces[0].workspaceRef = registered.workspaceRef; }
  await assert.rejects(f.resolver.withSelection(registered, async () => { throw Error('unexpected default admission'); }), code('BINDING_INVALID'));
  await f.resolver.bind({ ...registered, accountRef: first.accountRef });
  const state = await f.registry.gitHubBindings(); assert.equal(state.bindings.length, 1);
  assert.equal(state.bindings[0].workspaceRef, registered.workspaceRef); assert.equal(state.bindings[0].repositoryRef, registered.repositoryRef);
  assert.equal((await f.resolver.withSelection(registered, async value => value)).accountRef, first.accountRef);
});

for (const framing of ['empty-second-url', 'trailing-space', 'trailing-newline']) test(`exact Git record framing rejects ${framing} before any credential probe`, linux, async t => {
  const f = await fixture(t), row = await f.add(); await f.manager.setDefault({ accountRef: row.accountRef }); f.calls.length = 0;
  if (framing === 'empty-second-url') await f.git(['config', '--add', 'remote.origin.url', ''], f.repository);
  else await f.git(['config', 'remote.origin.url', 'https://github.com/acme/project.git' + (framing === 'trailing-space' ? ' ' : '\n')], f.repository);
  await assert.rejects(f.use(), code(framing === 'empty-second-url' ? 'MAPPING_AMBIGUOUS' : 'MAPPING_INVALID'));
  assert.equal(f.calls.length, 0);
});

for (const event of ['expiry', 'cancellation']) test(`final held inventory ${event} prevents the actual downstream callback`, linux, async t => {
  const f = await fixture(t); f.expiration = now + 10000;
  const row = await f.add(); await f.manager.setDefault({ accountRef: row.accountRef });
  const resolver = f.newResolver({ probeTimeoutMs: 1000 }), entered = deferred(), release = deferred();
  let reads = 0, invoked = false;
  f.inventoryHook = async () => { if (++reads === 3) { entered.resolve(); await release.promise; } };
  const pending = resolver.withSelection(selected, async () => { invoked = true; }); void pending.catch(() => {});
  try {
    await Promise.race([entered.promise, pending.then(() => { throw Error('callback finished before final gate'); }, error => { throw error; })]);
    assert.equal(reads, 3); assert.equal(f.lastSignal.aborted, false, 'final gate entered before timeout');
    if (event === 'expiry') f.clock = f.expiration;
    else await new Promise(resolve => f.lastSignal.aborted ? resolve() : f.lastSignal.addEventListener('abort', resolve, { once: true }));
  } finally { release.resolve(); await assert.rejects(pending, code('ACCESS_UNVERIFIED')); }
  assert.equal(invoked, false);
});

for (const boundary of ['inventory', 'commit']) test(`binding expiry at held ${boundary} boundary cannot persist a selection`, linux, async t => {
  const f = await fixture(t); f.expiration = now + 10000; const row = await f.add();
  const entered = deferred(), release = deferred(); let reads = 0;
  if (boundary === 'inventory') f.inventoryHook = async () => { if (++reads === 2) { entered.resolve(); await release.promise; } };
  else {
    const original = f.registry.setGitHubBinding.bind(f.registry);
    f.registry.setGitHubBinding = async (...args) => { entered.resolve(); await release.promise; return original(...args); };
  }
  const pending = f.resolver.bind({ ...selected, accountRef: row.accountRef }); void pending.catch(() => {});
  try {
    await Promise.race([entered.promise, pending.then(() => { throw Error('binding finished before gate'); }, error => { throw error; })]);
    f.clock = f.expiration;
  } finally { release.resolve(); await assert.rejects(pending, code('ACCESS_UNVERIFIED')); }
  assert.equal((await f.registry.gitHubBindings()).bindings.length, 0);
});
