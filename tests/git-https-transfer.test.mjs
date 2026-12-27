import assert from 'node:assert/strict';
import test from 'node:test';
import { execFile } from 'node:child_process';
import { mkdtemp, mkdir, writeFile, readFile, readdir, rm, unlink, open } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { deflateSync } from 'node:zlib';
import { createHostGitHttpsTransfer } from '../src/cli/accounts/git-https-transfer.ts';
import { AccountStoreError } from '../src/cli/accounts/registry.ts';
import { applyGitIdentity } from '../src/cli/runtime/git-identity.mjs';

const marker = 'SYNTHETIC_GITHUB_PRIVATE_MARKER', zero = '0'.repeat(40);
const selected = { workspaceRef: 'workspace', repositoryRef: 'repository', accountRef: 'account',
  credentialGeneration: 1, sessionEpoch: 1, host: 'github.com', ownerId: '11', repositoryId: '101', source: 'explicit' };
const options = { timeout: 15000 }, code = expected => error => error.code === expected && error.message === expected && !error.stack.includes(marker);
function run(args, cwd, input, extra = {}) {
  return new Promise((resolve, reject) => {
    const child = execFile('/usr/bin/git', args, { cwd, env: { HOME: cwd, LANG: 'C', LC_ALL: 'C',
      GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_AUTHOR_NAME: 'Synthetic', GIT_AUTHOR_EMAIL: 'synthetic@example.invalid',
      GIT_COMMITTER_NAME: 'Synthetic', GIT_COMMITTER_EMAIL: 'synthetic@example.invalid', ...extra },
    encoding: 'buffer', maxBuffer: 8 * 1024 * 1024, timeout: 10000 }, (error, stdout) => error ? reject(error) : resolve(stdout));
    child.stdin.on('error', () => {}); child.stdin.end(input);
  });
}
async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'git-https-')), source = join(root, 'source'), remote = join(root, 'acme', 'project.git'), local = join(root, 'local');
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, 'acme')); await mkdir(source); await mkdir(local);
  await run(['init', '-q', '--initial-branch=main', source], root);
  await writeFile(join(source, 'file'), 'baseline\n');
  await run(['add', '.'], source); await run(['-c', 'commit.gpgsign=false', 'commit', '-qm', 'baseline'], source);
  const old = (await run(['rev-parse', 'HEAD'], source)).toString().trim();
  await run(['clone', '--bare', '--no-local', source, remote], root);
  await run(['init', '--bare', '--template=', local], root);
  await writeFile(join(source, 'file'), 'next\n');
  await run(['add', '.'], source); await run(['-c', 'commit.gpgsign=false', 'commit', '-qm', 'next'], source);
  const next = (await run(['rev-parse', 'HEAD'], source)).toString().trim();
  const f = { root, source, remote, local, old, next, token: marker, selected: structuredClone(selected), credentialUses: [], calls: [], buffers: [], phases: [], published: [], account: { accountRef: 'account', principalRef: 'principal',
    kind: 'github', label: 'Synthetic', credentialGeneration: 1, sessionEpoch: 1, status: 'active' }, revoked: new AbortController() };
  f.command = (operation = 'fetch') => ({ operation, ref: 'refs/heads/main', oid: operation === 'fetch' ? old : next, expectedOid: operation === 'fetch' ? zero : old });
  f.native = { async assertAdmitted() { if (f.denied) throw Error(marker); },
    async withCredential(account, operation) {
      if (f.revoked.signal.aborted || account.credentialGeneration !== f.account.credentialGeneration) throw new AccountStoreError('REVOKED');
      assert.equal(account.accountRef, f.account.accountRef); f.credentialUses.push(account.principalRef);
      const token = Uint8Array.from(Buffer.from(f.token)); f.buffers.push(token);
      try { return await operation(token); } finally { token.fill(0); }
    } };
  // Test-only admission and publication, not evidence of native isolation. Real
  // pack plumbing and git-http-backend execute; no external endpoint is used.
  f.isolation = { async assertAdmitted() { if (f.unadmitted) throw Error(marker); },
    async withRepository(selection, operation) {
      assert.deepEqual(selection, f.selected);
      return operation({ objectDirectory: join(source, '.git', 'objects'), scratchDirectory: root,
        async recordPush(command, phase) {
          if (phase === 'dispatching' && f.pending) throw new AccountStoreError('REQUEST_CONFLICT');
          f.phases.push(phase); f.pending = phase !== 'confirmed';
        },
        async publish(ref, oid, expectedOid, pack) {
          assert.equal(f.calls.at(-1).method, 'POST');
          await run(['--git-dir=' + local, 'index-pack', '--stdin', '--strict'], root, pack);
          await run(['--git-dir=' + local, 'update-ref', ref, oid, expectedOid], root);
          f.published.push({ ref, oid, expectedOid });
        } });
    } };
  f.request = async (url, input) => {
    const parsed = new URL(url);
    assert.ok(['https://api.github.com', 'https://github.com'].includes(parsed.origin));
    assert.equal(input.redirect, 'manual'); assert.equal(input.credentials, 'omit');
    assert.equal(input.cache, 'no-store'); assert.equal(input.referrerPolicy, 'no-referrer');
    assert.equal(input.headers.Authorization, parsed.hostname === 'api.github.com' ? 'Bearer ' + f.token :
      'Basic ' + Buffer.from('x-access-token:' + f.token).toString('base64'));
    assert.deepEqual(Object.keys(input.headers).sort(), ['Accept', 'Authorization', 'User-Agent', ...(input.body ? ['Content-Type'] : [])].sort());
    f.calls.push({ path: parsed.pathname, query: parsed.search, method: input.method });
    if (f.hook) { const result = await f.hook(parsed, input); if (result) return result; }
    if (parsed.hostname === 'api.github.com') return new Response(JSON.stringify({ id: 101, owner: { id: 11 } }), { headers: { 'Content-Type': 'application/json; charset=utf-8' } });
    assert.ok(['/acme/project.git/info/refs', '/acme/project.git/git-upload-pack', '/acme/project.git/git-receive-pack'].includes(parsed.pathname));
    if (input.method === 'POST' && parsed.pathname.endsWith('git-receive-pack')) assert.equal(f.phases.at(-1), 'dispatching');
    const raw = await run(['-c', 'http.receivepack=true', 'http-backend'], root, input.body && Buffer.from(input.body), {
      GIT_PROJECT_ROOT: root, GIT_HTTP_EXPORT_ALL: '1', PATH_INFO: parsed.pathname,
      QUERY_STRING: parsed.search.slice(1), REQUEST_METHOD: input.method,
      CONTENT_TYPE: input.headers['Content-Type'] ?? '', CONTENT_LENGTH: String(input.body?.byteLength ?? 0), REMOTE_USER: 'synthetic' });
    const end = raw.indexOf('\r\n\r\n'); assert.ok(end >= 0);
    const headers = new Headers(); let status = 200;
    for (const line of raw.subarray(0, end).toString().split('\r\n')) {
      const i = line.indexOf(':'); if (line.startsWith('Status:')) status = Number(line.slice(i + 1).trim().split(' ')[0]);
      else headers.set(line.slice(0, i), line.slice(i + 1).trim());
    }
    return new Response(raw.subarray(end + 4), { status, headers });
  };
  f.create = changes => createHostGitHttpsTransfer({ registry: { snapshot: async () => ({ accounts: [structuredClone(f.account)] }) }, native: f.native,
    isolation: f.isolation, resolver: { withSelection: async (selection, operation) => { assert.deepEqual(selection, { workspaceRef: 'workspace', repositoryRef: 'repository' }); return operation(f.selected, f.revoked.signal); } },
    selection: async () => ({ workspaceRef: 'workspace', repositoryRef: 'repository' }), authorize: async () => { if (f.authDenied) throw Error(marker); },
    locateRepository: async () => ({ owner: 'acme', repository: 'project' }), gitExecutable: '/usr/bin/git', request: (...args) => f.request(...args), ...changes });
  f.api = f.create(); return f;
}

test('smart HTTPS fetch validates and publishes only the pinned commit and ref', options, async t => {
  const f = await fixture(t); assert.deepEqual(await f.api.transfer(f.command()), { outcome: 'confirmed', oid: f.old });
  assert.equal((await run(['--git-dir=' + f.local, 'rev-parse', 'refs/heads/main'], f.root)).toString().trim(), f.old);
  assert.deepEqual((await run(['--git-dir=' + f.local, 'for-each-ref', '--format=%(refname)'], f.root)).toString().trim().split('\n'), ['refs/heads/main']);
  assert.equal((await run(['--git-dir=' + f.local, 'show', f.old + ':file'], f.root)).toString(), 'baseline\n');
  assert.equal(f.published.length, 1); assert.ok(f.buffers.every(bytes => bytes.every(byte => byte === 0)));
  assert.equal((await readdir(f.root)).some(name => name.startsWith('git-transfer-')), false);
});

test('smart HTTPS push uses exact old/new/ref, real pack objects and durable dispatch before POST', options, async t => {
  const f = await fixture(t); assert.deepEqual(await f.api.transfer(f.command('push')), { outcome: 'confirmed', oid: f.next });
  assert.equal((await run(['--git-dir=' + f.remote, 'rev-parse', 'refs/heads/main'], f.root)).toString().trim(), f.next);
  assert.deepEqual(f.phases, ['dispatching', 'confirmed']);
  assert.equal((await run(['--git-dir=' + f.remote, 'show', f.next + ':file'], f.root)).toString(), 'next\n');
  await assert.rejects(f.api.transfer(f.command('push')), code('BRANCH_CHANGED'));
});

test('REST accepts documented JSON media types with Bearer authentication while Git retains its exact media type', options, async t => {
  const f = await fixture(t);
  for (const type of ['application/json; charset=utf-8', 'application/vnd.github+json']) {
    f.hook = async url => url.hostname === 'api.github.com' ? new Response(JSON.stringify({ id: 101, owner: { id: 11 } }),
      { headers: { 'Content-Type': type } }) : undefined;
    assert.equal((await f.api.transfer(f.command('push'))).outcome, 'confirmed');
    // Reset only the synthetic remote between the two independent requests.
    await run(['--git-dir=' + f.remote, 'update-ref', 'refs/heads/main', f.old], f.root);
  }
  for (const host of ['api.github.com', 'github.com']) {
    f.hook = async url => url.hostname === host ? new Response('{}', { headers: { 'Content-Type': host === 'github.com' ? 'application/json' : 'text/json' } }) : undefined;
    await assert.rejects(f.api.transfer(f.command()), code('RESPONSE_INVALID'));
  }
});

test('immutable GitHub IDs must be positive safe numbers rather than coercible JSON values', options, async t => {
  const f = await fixture(t);
  for (const [field, values] of [['id', [[101], '101', 0, -101, 101.5, 9007199254740992, null, {}, true]],
    ['ownerId', [[11], '11', 0, -11, 11.5, 9007199254740992, null, {}, true]]]) {
    for (const value of values) {
      f.hook = async url => url.hostname === 'api.github.com' ? new Response(JSON.stringify({ id: field === 'id' ? value : 101,
        owner: { id: field === 'ownerId' ? value : 11 } }), { headers: { 'Content-Type': 'application/json' } }) : undefined;
      await assert.rejects(f.api.transfer(f.command()), code('SCOPE_MISMATCH'));
    }
  }
  assert.equal(f.calls.some(item => item.path.startsWith('/acme/')), false); assert.deepEqual(f.phases, []);
});

test('mutating a locator result cannot move REST checks away from the actual Git destination', options, async t => {
  const f = await fixture(t), location = { owner: 'acme', repository: 'project' };
  let locates = 0;
  f.hook = async url => {
    location.owner = 'other'; location.repository = 'changed';
    if (url.hostname === 'api.github.com') assert.equal(url.pathname, '/repos/acme/project');
    else assert.ok(url.pathname.startsWith('/acme/project.git/'));
  };
  const api = f.create({ locateRepository: async () => { locates++; return location; } });
  assert.equal((await api.transfer(f.command('push'))).outcome, 'confirmed'); assert.equal(locates, 1);
  assert.equal(f.calls.filter(item => item.path === '/repos/acme/project').length, 2);
});

test('misfiled local object bytes are refused in quarantine before any receive-pack POST', options, async t => {
  const f = await fixture(t), blob = (await run(['rev-parse', f.next + ':file'], f.source)).toString().trim();
  const payload = Buffer.from('UNRELATED_LOCAL_BYTES_MUST_NOT_LEAVE\n');
  const objectPath = join(f.source, '.git', 'objects', blob.slice(0, 2), blob.slice(2));
  await unlink(objectPath);
  await writeFile(objectPath,
    deflateSync(Buffer.concat([Buffer.from('blob ' + payload.length + '\0'), payload])));
  // Git's source lookup trusts this filename; the fresh index must not.
  assert.deepEqual(await run(['cat-file', 'blob', blob], f.source), payload);
  const actual = (await run(['hash-object', '--stdin'], f.source, payload)).toString().trim(); assert.notEqual(actual, blob);
  await assert.rejects(f.api.transfer(f.command('push')), code('OBJECTS_INVALID'));
  assert.equal(f.calls.some(item => item.method === 'POST'), false); assert.deepEqual(f.phases, []);
  assert.equal((await run(['--git-dir=' + f.remote, 'rev-parse', 'refs/heads/main'], f.root)).toString().trim(), f.old);
});

test('annotated tags cannot substitute for literal commits in push or fetch', options, async t => {
  const f = await fixture(t);
  await run(['-c', 'tag.gpgsign=false', 'tag', '-a', '-m', 'annotated', 'annotated', f.next], f.source);
  const tag = (await run(['rev-parse', 'refs/tags/annotated'], f.source)).toString().trim();
  assert.equal((await run(['cat-file', '-t', tag], f.source)).toString(), 'tag\n');
  await assert.rejects(f.api.transfer({ ...f.command('push'), oid: tag }), code('OBJECTS_INVALID'));
  assert.equal(f.calls.some(item => item.method === 'POST'), false); assert.deepEqual(f.phases, []);
  const pack = await run(['pack-objects', '--stdout', '--revs'], f.source, Buffer.from(tag + '\n'));
  const pkt = text => Buffer.from((Buffer.byteLength(text) + 4).toString(16).padStart(4, '0') + text);
  f.hook = async (url, input) => {
    if (url.pathname.endsWith('/info/refs')) return new Response(Buffer.concat([pkt('# service=git-upload-pack\n'), Buffer.from('0000'),
      pkt(tag + ' refs/heads/main\0object-format=sha1\n'), Buffer.from('0000')]), { headers: { 'Content-Type': 'application/x-git-upload-pack-advertisement' } });
    if (input.method === 'POST') return new Response(Buffer.concat([Buffer.from('0008NAK\n'), pack]),
      { headers: { 'Content-Type': 'application/x-git-upload-pack-result' } });
  };
  await assert.rejects(f.api.transfer({ ...f.command(), oid: tag }), code('OBJECTS_INVALID'));
  assert.equal(f.published.length, 0);
});

test('only the selected commit closure is pushed; unrelated local refs and objects stay local', options, async t => {
  const f = await fixture(t);
  await run(['checkout', '--orphan', 'unrelated'], f.source);
  await writeFile(join(f.source, 'file'), 'UNRELATED_PRIVATE_OBJECT\n');
  await run(['add', '.'], f.source); await run(['-c', 'commit.gpgsign=false', 'commit', '-qm', 'unrelated'], f.source);
  const hidden = (await run(['rev-parse', 'HEAD'], f.source)).toString().trim();
  assert.equal((await f.api.transfer(f.command('push'))).outcome, 'confirmed');
  await assert.rejects(run(['--git-dir=' + f.remote, 'cat-file', '-e', hidden], f.root));
  assert.equal((await run(['--git-dir=' + f.remote, 'for-each-ref', '--format=%(refname)'], f.root)).toString().trim(), 'refs/heads/main');
});

test('non-fast-forward updates cannot silently become force pushes', options, async t => {
  const f = await fixture(t);
  await run(['checkout', '--orphan', 'divergent'], f.source);
  await run(['-c', 'commit.gpgsign=false', 'commit', '-qm', 'divergent'], f.source);
  const oid = (await run(['rev-parse', 'HEAD'], f.source)).toString().trim();
  await assert.rejects(f.api.transfer({ ...f.command('push'), oid }), code('OBJECTS_INVALID'));
  assert.equal(f.calls.some(item => item.method === 'POST'), false); assert.deepEqual(f.phases, []);
});

test('fetch discards provider pack objects outside the selected commit closure', options, async t => {
  const f = await fixture(t), selectedOid = f.old;
  const pack = await run(['pack-objects', '--stdout', '--revs'], f.source, Buffer.from(f.next + '\n'));
  f.hook = async (url, input) => input.method === 'POST' ? new Response(Buffer.concat([Buffer.from('0008NAK\n'), pack]),
    { headers: { 'Content-Type': 'application/x-git-upload-pack-result' } }) : undefined;
  assert.equal((await f.api.transfer(f.command())).outcome, 'confirmed');
  assert.equal((await run(['--git-dir=' + f.local, 'rev-parse', 'refs/heads/main'], f.root)).toString().trim(), selectedOid);
  await assert.rejects(run(['--git-dir=' + f.local, 'cat-file', '-e', f.next], f.root));
});

test('missing native capabilities and denied caller refuse before credentials or network', options, async t => {
  const f = await fixture(t);
  for (const changes of [{ isolation: undefined }, { native: { assertAdmitted: async () => {} } }])
    await assert.rejects(f.create(changes).transfer(f.command()), code('ISOLATION_UNPROVEN'));
  for (const flag of ['denied', 'unadmitted', 'authDenied']) {
    f[flag] = true; await assert.rejects(f.api.transfer(f.command()), code(flag === 'authDenied' ? 'CALLER_DENIED' : 'ISOLATION_UNPROVEN')); f[flag] = false;
  }
  assert.equal(f.calls.length, 0); assert.equal(f.buffers.length, 0);
});

test('URLs, ports, helpers, flags, submodule and LFS requests never become transport arguments', options, async t => {
  const f = await fixture(t);
  for (const patch of [{ url: 'https://github.com:8443/acme/project' }, { operation: 'submodule' }, { operation: 'lfs' },
    { operation: 'ext::' + marker }, { ref: '--upload-pack=' + marker }, { ref: 'refs/heads/../evil' },
    { ref: 'refs/heads/a.lock/x' }, { ref: 'refs/tags/tag' }, { oid: '--all' }, { expectedOid: marker }, { env: { GIT_TRACE: marker } }])
    await assert.rejects(f.api.transfer({ ...f.command(), ...patch }), code('REQUEST_INVALID'));
  for (const repository of ['project:8443', '../project', 'project%2Fother', 'project?secret=' + marker])
    await assert.rejects(f.create({ locateRepository: async () => ({ owner: 'acme', repository }) }).transfer(f.command()), code('SCOPE_MISMATCH'));
  assert.equal(f.calls.length, 0);
});

test('repository and inherited config, hooks, helpers, rewrites, headers and traces cannot affect transport', options, async t => {
  const f = await fixture(t), trap = join(f.root, 'EXECUTED');
  const script = '#!/bin/sh\ntouch "' + trap + '"\nexit 1\n';
  const helper = join(f.root, 'helper'); await writeFile(helper, script, { mode: 0o700 });
  for (const hook of ['pre-push', 'post-update', 'reference-transaction']) await writeFile(join(f.source, '.git', 'hooks', hook), script, { mode: 0o700 });
  await writeFile(join(f.source, '.git', 'config'), '[core]\nrepositoryformatversion = 0\nbare = false\nhooksPath = ' + join(f.source, '.git', 'hooks') + '\n' +
    '[credential]\nhelper = !' + helper + '\n[http]\nextraHeader = X-Leak: ' + marker + '\nfollowRedirects = true\n' +
    '[url "ext::' + helper + '"]\ninsteadOf = https://github.com/\n[remote "origin"]\nurl = https://evil.invalid/' + marker + '\n');
  const keys = ['GIT_CONFIG_COUNT', 'GIT_CONFIG_KEY_0', 'GIT_CONFIG_VALUE_0', 'GIT_TRACE', 'GIT_TRACE_CURL', 'GIT_TRACE_PACKET', 'GIT_ASKPASS', 'GIT_SSH_COMMAND', 'GIT_PROXY_COMMAND', 'GH_TOKEN', 'GITHUB_TOKEN'];
  const before = keys.map(key => process.env[key]);
  try {
    keys.forEach(key => { process.env[key] = helper; }); process.env.GIT_CONFIG_COUNT = '1'; process.env.GIT_CONFIG_KEY_0 = 'credential.helper';
    assert.equal((await f.api.transfer(f.command())).outcome, 'confirmed');
    assert.equal((await f.api.transfer(f.command('push'))).outcome, 'confirmed');
  } finally { keys.forEach((key, i) => { if (before[i] === undefined) delete process.env[key]; else process.env[key] = before[i]; }); }
  await assert.rejects(readFile(trap), { code: 'ENOENT' });
  assert.ok(f.buffers.every(bytes => bytes.every(byte => byte === 0)));
});

test('redirects and changed immutable scope are denied before pack transfer', options, async t => {
  const f = await fixture(t);
  for (const mode of ['redirect', 'owner', 'repository', 'ref']) {
    f.hook = async url => mode === 'redirect' ? new Response(marker, { status: 302, headers: { Location: 'https://evil.invalid/' + marker } }) :
      url.hostname === 'api.github.com' && mode !== 'ref' ? new Response(JSON.stringify({ id: mode === 'repository' ? 102 : 101, owner: { id: 12 } }), { headers: { 'Content-Type': 'application/vnd.github+json' } }) : undefined;
    await assert.rejects(f.api.transfer({ ...f.command(), ...(mode === 'ref' ? { oid: f.next } : {}) }), code(mode === 'redirect' ? 'REDIRECT_DENIED' : mode === 'ref' ? 'BRANCH_CHANGED' : 'SCOPE_MISMATCH'));
  }
  assert.equal(f.published.length, 0); assert.equal(f.calls.some(item => item.method === 'POST'), false);
});

test('malformed advertisements, unsupported object formats and corrupt packs are rejected without publication', options, async t => {
  const f = await fixture(t), pkt = text => Buffer.from((Buffer.byteLength(text) + 4).toString(16).padStart(4, '0') + text);
  for (const mode of ['frame', 'format', 'pack', 'type']) {
    f.hook = async (url, input) => {
      if (url.pathname.endsWith('/info/refs')) {
        if (mode === 'frame') return new Response('ffffshort', { headers: { 'Content-Type': 'application/x-git-upload-pack-advertisement' } });
        if (mode === 'format') return new Response(Buffer.concat([pkt('# service=git-upload-pack\n'), Buffer.from('0000'),
          pkt(f.old + ' refs/heads/main\0object-format=sha256\n'), Buffer.from('0000')]), { headers: { 'Content-Type': 'application/x-git-upload-pack-advertisement' } });
        if (mode === 'type') return new Response(marker, { headers: { 'Content-Type': 'text/html' } });
      }
      if (mode === 'pack' && input.method === 'POST') return new Response('0008NAK\nPACKbroken', { headers: { 'Content-Type': 'application/x-git-upload-pack-result' } });
    };
    await assert.rejects(f.api.transfer(f.command()), code(mode === 'format' ? 'TRANSPORT_UNSUPPORTED' : mode === 'pack' ? 'OBJECTS_INVALID' : 'RESPONSE_INVALID'));
  }
  assert.equal(f.published.length, 0); assert.equal((await readdir(f.root)).some(name => name.startsWith('git-transfer-')), false);
});

test('a provider rejection after push dispatch stays unknown and is fenced', options, async t => {
  const f = await fixture(t);
  await writeFile(join(f.remote, 'hooks', 'pre-receive'), '#!/bin/sh\nexit 1\n', { mode: 0o700 });
  assert.deepEqual(await f.api.transfer(f.command('push')), { outcome: 'unknown', oid: f.next });
  assert.equal((await run(['--git-dir=' + f.remote, 'rev-parse', 'refs/heads/main'], f.root)).toString().trim(), f.old);
  assert.deepEqual(f.phases, ['dispatching', 'unknown']);
});

test('alternates and revoked credentials fail safely without source or global config edits', options, async t => {
  const f = await fixture(t), config = await readFile(join(f.source, '.git', 'config'));
  await writeFile(join(f.source, '.git', 'objects', 'info', 'alternates'), '/unrelated/objects\n');
  await assert.rejects(f.api.transfer(f.command()), code('TRANSPORT_UNSUPPORTED'));
  assert.equal(f.calls.length, 0); f.account.credentialGeneration++;
  await assert.rejects(f.api.transfer(f.command()), code('CREDENTIAL_STALE'));
  assert.deepEqual(await readFile(join(f.source, '.git', 'config')), config);
});

test('uncertain push retains its durable fence and never silently replays', options, async t => {
  const f = await fixture(t); f.hook = async (url, input) => {
    if (input.method === 'POST') throw Error(marker);
  };
  assert.deepEqual(await f.api.transfer(f.command('push')), { outcome: 'unknown', oid: f.next });
  assert.deepEqual(f.phases, ['dispatching', 'unknown']);
  const posts = f.calls.filter(item => item.method === 'POST').length;
  await assert.rejects(f.api.transfer(f.command('push')), code('REQUEST_CONFLICT'));
  assert.equal(f.calls.filter(item => item.method === 'POST').length, posts);
  assert.ok(f.buffers.every(bytes => bytes.every(byte => byte === 0)));
});

test('submodule gitlinks and LFS pointers are ordinary objects; no secondary transport or checkout runs', options, async t => {
  const f = await fixture(t);
  await writeFile(join(f.source, '.gitmodules'), '[submodule "nested"]\npath = nested\nurl = ext::' + marker + '\n');
  await writeFile(join(f.source, '.gitattributes'), '*.bin filter=lfs\n');
  await writeFile(join(f.source, 'blob.bin'), 'version https://git-lfs.github.com/spec/v1\noid sha256:' + 'a'.repeat(64) + '\nsize 100\n');
  await run(['-c', 'filter.lfs.clean=cat', 'add', '.'], f.source);
  await run(['update-index', '--add', '--cacheinfo', '160000,' + f.old + ',nested'], f.source);
  await run(['-c', 'commit.gpgsign=false', 'commit', '-qm', 'opaque nested pointers'], f.source);
  const oid = (await run(['rev-parse', 'HEAD'], f.source)).toString().trim();
  assert.equal((await f.api.transfer({ ...f.command('push'), oid })).outcome, 'confirmed');
  assert.ok(f.calls.every(item => !item.path.includes('lfs') && !item.path.includes('nested')));
  assert.equal((await run(['--git-dir=' + f.remote, 'show', oid + ':.gitmodules'], f.root)).toString().includes(marker), true);
});

function execute(executable, args, cwd, env, input) {
  return new Promise((resolve, reject) => {
    const child = execFile(executable, args, { cwd, env, encoding: 'buffer', maxBuffer: 8 * 1024 * 1024, timeout: 20000 },
      (error, stdout) => error ? reject(error) : resolve(stdout));
    child.stdin.on('error', () => {}); child.stdin.end(input);
  });
}
async function signingFixture(t) {
  const directory = await mkdtemp(join(tmpdir(), 'git-signing-'));
  await writeFile(join(directory, 'gpg-agent.conf'), 'pinentry-program /bin/false\n');
  const handle = await open(directory);
  // Keep the entire keyring in the assigned task directory while giving
  // GnuPG a short socket pathname. No /tmp symlink or user keyring is used.
  const home = '/proc/' + process.pid + '/fd/' + handle.fd;
  const env = { HOME: directory, GNUPGHOME: home, PATH: '/usr/bin:/bin', LANG: 'C', LC_ALL: 'C',
    GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: join(directory, 'global.gitconfig') };
  const gpg = args => execute('/usr/bin/gpg', ['--homedir', home, '--batch', '--no-tty', ...args], directory, env);
  const killAgent = () => execute('/usr/bin/gpgconf', ['--homedir', home, '--kill', 'all'], directory, env);
  t.after(async () => { try { await killAgent(); } finally { await handle.close(); await rm(directory, { recursive: true, force: true }); } });
  const keys = [];
  for (const [label, passphrase] of [['Alpha', ''], ['Beta', ''], ['Locked', 'SYNTHETIC_LOCKED_KEY_PASSPHRASE']]) {
    await gpg(['--pinentry-mode', 'loopback', '--passphrase', passphrase, '--quick-generate-key',
      'Synthetic ' + label + ' <' + label.toLowerCase() + '@example.invalid>', 'ed25519', 'sign', '0']);
    const listing = (await gpg(['--with-colons', '--list-secret-keys', label.toLowerCase() + '@example.invalid'])).toString();
    const fingerprint = listing.split('\n').find(line => line.startsWith('fpr:')).split(':')[9];
    assert.match(fingerprint, /^[A-F0-9]{40}$/); keys.push(fingerprint);
  }
  const program = join(directory, 'gpg-batch');
  await writeFile(program, '#!/bin/sh\nexec /usr/bin/gpg --batch --no-tty "$@"\n', { mode: 0o700 });
  await writeFile(env.GIT_CONFIG_GLOBAL, '[user]\nname = Ambient\nemail = ambient@example.invalid\n' +
    '[commit]\ngpgsign = true\n[gpg]\nprogram = ' + program + '\n');
  const settings = join(directory, '.codex-gestalt', 'gestalt-mobile'); await mkdir(settings, { recursive: true });
  async function identity(index, signed = true) {
    const value = { name: index === 0 ? 'Author Alpha' : 'Author Beta', email: index === 0 ? 'author-alpha@example.invalid' : 'author-beta@example.invalid',
      fingerprint: signed ? keys[index] : '' };
    await writeFile(join(settings, 'git.json'), JSON.stringify(value), { mode: 0o600 });
    const inherited = { ...env, GIT_AUTHOR_NAME: 'Inherited author', GIT_AUTHOR_EMAIL: 'inherited-author@example.invalid',
      GIT_COMMITTER_NAME: 'Inherited committer', GIT_COMMITTER_EMAIL: 'inherited-committer@example.invalid',
      GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'demo.setting', GIT_CONFIG_VALUE_0: 'preserved' };
    await applyGitIdentity(inherited); return { env: inherited, value };
  }
  return { directory, env, gpg, keys, identity, killAgent,
    git: (args, cwd, environment = env) => execute('/usr/bin/git', args, cwd, environment) };
}

test('two synthetic transport actors cross two real Git identities with signed and unsigned commit preservation', { skip: process.platform !== 'linux', timeout: 60000 }, async t => {
  const signing = await signingFixture(t), f = await fixture(t);
  const globalBefore = await readFile(signing.env.GIT_CONFIG_GLOBAL);
  const sourceBefore = await readFile(join(f.source, '.git', 'config'));
  let cases = 0;
  for (const actor of ['actor-one', 'actor-two']) for (const identity of [0, 1]) for (const signed of [true, false]) {
    f.account.accountRef = 'account-' + actor; f.account.principalRef = actor; f.selected.accountRef = f.account.accountRef;
    f.token = marker + '_' + actor;
    const configured = await signing.identity(identity, signed);
    const before = structuredClone(configured.env);
    assert.equal((await signing.git(['config', '--get', 'demo.setting'], f.source, configured.env)).toString().trim(), 'preserved');
    assert.equal((await signing.git(['config', '--get', 'commit.gpgsign'], f.source, configured.env)).toString().trim(), String(signed));
    await signing.git(['commit', '--allow-empty', '-qm', actor + '/' + identity + '/' + signed], f.source, configured.env);
    const oid = (await signing.git(['rev-parse', 'HEAD'], f.source, configured.env)).toString().trim();
    const expected = (await run(['--git-dir=' + f.remote, 'rev-parse', 'refs/heads/main'], f.root)).toString().trim();
    const object = await signing.git(['cat-file', 'commit', oid], f.source, configured.env);
    const fields = (await signing.git(['show', '-s', '--format=%an%n%ae%n%cn%n%ce', oid], f.source, configured.env)).toString().trim().split('\n');
    assert.deepEqual(fields, [configured.value.name, configured.value.email, configured.value.name, configured.value.email]);
    assert.equal(object.toString().includes('\ngpgsig '), signed);
    if (signed) {
      const signature = await signing.git(['verify-commit', '--raw', oid], f.source, configured.env);
      assert.equal(signature.length, 0);
      const status = (await signing.git(['show', '-s', '--format=%G?%n%GF', oid], f.source, configured.env)).toString().trim().split('\n');
      assert.equal(status[0], 'G'); assert.equal(status[1], configured.value.fingerprint);
    } else await assert.rejects(signing.git(['verify-commit', oid], f.source, configured.env));
    assert.equal((await f.api.transfer({ operation: 'push', ref: 'refs/heads/main', oid, expectedOid: expected })).outcome, 'confirmed');
    const remoteObject = await signing.git(['--git-dir=' + f.remote, 'cat-file', 'commit', oid], f.root, configured.env);
    assert.deepEqual(remoteObject, object, 'transport preserves exact author, committer and signature bytes');
    if (signed) await signing.git(['--git-dir=' + f.remote, 'verify-commit', oid], f.root, configured.env);
    assert.deepEqual(configured.env, before, 'transport cannot alter caller identity/signing configuration');
    assert.equal(f.credentialUses.at(-1), actor); cases++;
  }
  assert.equal(cases, 8);
  assert.deepEqual(await readFile(signing.env.GIT_CONFIG_GLOBAL), globalBefore);
  assert.deepEqual(await readFile(join(f.source, '.git', 'config')), sourceBefore);
});

test('missing and locked signing keys fail required signing without unsigned commits or transport dispatch', { skip: process.platform !== 'linux', timeout: 60000 }, async t => {
  const signing = await signingFixture(t), f = await fixture(t);
  for (const fingerprint of ['A'.repeat(40), signing.keys[2]]) {
    const configured = await signing.identity(0);
    const keyIndex = Number(configured.env.GIT_CONFIG_COUNT) - 1;
    configured.env['GIT_CONFIG_VALUE_' + keyIndex] = fingerprint;
    await signing.killAgent();
    const old = (await run(['rev-parse', 'HEAD'], f.source)).toString().trim();
    await assert.rejects(signing.git(['commit', '--allow-empty', '-qm', 'required signing must fail'], f.source, configured.env));
    assert.equal((await run(['rev-parse', 'HEAD'], f.source)).toString().trim(), old);
    assert.equal((await signing.git(['config', '--get', 'commit.gpgsign'], f.source, configured.env)).toString().trim(), 'true');
    assert.equal((await signing.git(['config', '--get', 'user.signingkey'], f.source, configured.env)).toString().trim(), fingerprint);
  }
  assert.equal(f.calls.length, 0); assert.deepEqual(f.phases, []);
});

test('rejected push preserves a signed local commit and required signing policy', { skip: process.platform !== 'linux', timeout: 60000 }, async t => {
  const signing = await signingFixture(t), f = await fixture(t), configured = await signing.identity(1);
  await signing.git(['commit', '--allow-empty', '-qm', 'signed but rejected'], f.source, configured.env);
  const oid = (await signing.git(['rev-parse', 'HEAD'], f.source, configured.env)).toString().trim();
  const bytes = await signing.git(['cat-file', 'commit', oid], f.source, configured.env);
  await writeFile(join(f.remote, 'hooks', 'pre-receive'), '#!/bin/sh\nexit 1\n', { mode: 0o700 });
  assert.equal((await f.api.transfer({ ...f.command('push'), oid })).outcome, 'unknown');
  assert.deepEqual(await signing.git(['cat-file', 'commit', oid], f.source, configured.env), bytes);
  await signing.git(['verify-commit', oid], f.source, configured.env);
  assert.equal((await signing.git(['config', '--get', 'commit.gpgsign'], f.source, configured.env)).toString().trim(), 'true');
  assert.equal((await run(['--git-dir=' + f.remote, 'rev-parse', 'refs/heads/main'], f.root)).toString().trim(), f.old);
});
