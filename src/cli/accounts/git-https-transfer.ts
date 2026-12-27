import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, rm, lstat, realpath } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import { devNull } from 'node:os';
import { AccountStoreError } from './registry.ts';
import type { AccountMetadata, openPrivateAccountRegistry } from './registry.ts';
import type { GitHubNativeCredentials } from './github-input.ts';
import type { GitHubResolvedSelection, createGitHubRepositoryResolver } from './github-repositories.ts';
import { gitHubPathPart } from './github-diagnostics.ts';

export type GitHttpsTransfer = Readonly<{
  operation: 'fetch' | 'push'; ref: string; oid: string; expectedOid: string;
}>;
// Host-only lease, never an RPC/model argument. The admitted native host must
// fence mutation and symlink replacement for the entire lease, restrict the
// process tree to the trusted Git binary and these objects/scratch, and deny
// child network/IPC and access to the credential host. The lease must enforce
// expanded-object, storage and process memory quotas (256 MiB maximum each).
// Modes alone cannot do it.
export type HostGitTransferLease = {
  objectDirectory: string; scratchDirectory: string;
  // Atomic host publication into the pinned repository, with expected-old CAS.
  // The host imports verified pack objects before updating exactly this ref.
  publish(ref: string, oid: string, expectedOid: string, pack: Uint8Array): Promise<void>;
  // Durable rollback-protected target fence. dispatching atomically refuses a
  // still-claimed/unknown push from any caller/session/credential. Storage
  // failure cannot clear it; operator read-only reconciliation owns recovery.
  recordPush(command: GitHttpsTransfer, phase: 'dispatching' | 'confirmed' | 'unknown'): Promise<void>;
};
export type HostGitTransferIsolation = {
  assertAdmitted(): Promise<void>;
  withRepository<T>(selection: Readonly<GitHubResolvedSelection>, operation: (lease: HostGitTransferLease) => Promise<T>): Promise<T>;
};
const zero = '0'.repeat(40), limit = 64 * 1024 * 1024;
const oid = (value: unknown): value is string => typeof value === 'string' && /^[a-f0-9]{40}$/.test(value);
const object = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value);
const githubId = (value: unknown): string | null => Number.isSafeInteger(value) && Number(value) > 0 ? String(value) : null;
function fail(code: string): never { throw new AccountStoreError(code); }
function parse(input: unknown): GitHttpsTransfer {
  if (input === null || typeof input !== 'object' || Array.isArray(input)) fail('REQUEST_INVALID');
  const value = input as Record<string, unknown>;
  if (Object.keys(value).sort().join(',') !== 'expectedOid,oid,operation,ref' ||
    typeof value.operation !== 'string' || !['fetch', 'push'].includes(value.operation) || typeof value.ref !== 'string' || value.ref.length > 255 ||
    !/^refs\/heads\/[A-Za-z0-9][A-Za-z0-9._/-]*$/.test(value.ref) || /\.\.|\/\.|\/\/|\.lock(?:\/|$)|[/.]$/.test(value.ref) ||
    !oid(value.oid) || value.oid === zero || !oid(value.expectedOid) ||
    (value.operation === 'push' && value.oid === value.expectedOid)) fail('REQUEST_INVALID');
  return Object.freeze({ ...value }) as GitHttpsTransfer;
}
function packet(value: string) {
  const bytes = Buffer.from(value); return Buffer.concat([Buffer.from((bytes.length + 4).toString(16).padStart(4, '0')), bytes]);
}
function packets(bytes: Buffer): Buffer[] {
  const result: Buffer[] = []; let offset = 0;
  while (offset < bytes.length) {
    const header = bytes.subarray(offset, offset + 4).toString('ascii');
    if (!/^[0-9a-f]{4}$/.test(header)) fail('RESPONSE_INVALID');
    const size = parseInt(header, 16); offset += 4;
    if (size === 0) { result.push(Buffer.alloc(0)); continue; }
    if (size < 4 || offset + size - 4 > bytes.length) fail('RESPONSE_INVALID');
    result.push(bytes.subarray(offset, offset + size - 4)); offset += size - 4;
  }
  return result;
}
function advertisement(bytes: Buffer, service: string) {
  const lines = packets(bytes);
  if (lines[0]?.toString() !== '# service=' + service + '\n' || lines[1]?.length !== 0 || lines.at(-1)?.length !== 0) fail('RESPONSE_INVALID');
  const refs = new Map<string, string>(); let capabilities: string[] = [];
  for (const [index, bytes] of lines.slice(2, -1).entries()) {
    const parts = bytes.toString('utf8').replace(/\n$/, '').split('\0');
    if (parts.length > 2 || (index !== 0 && parts.length !== 1)) fail('RESPONSE_INVALID');
    if (index === 0) capabilities = (parts[1] ?? '').split(' ');
    const match = /^([a-f0-9]{40}) ([^\s\0]+)$/.exec(parts[0]!);
    if (!match || refs.has(match[2]!)) fail('RESPONSE_INVALID');
    refs.set(match[2]!, match[1]!);
  }
  if (capabilities.some(item => item.startsWith('object-format=') && item !== 'object-format=sha1')) fail('TRANSPORT_UNSUPPORTED');
  return { refs, capabilities };
}
async function body(response: Response, max: number): Promise<Buffer> {
  if (!response.body) fail('RESPONSE_INVALID');
  const reader = response.body.getReader(), chunks: Uint8Array[] = []; let length = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read(); if (done) break;
      length += value.length; if (length > max) fail('TRANSFER_LIMIT'); chunks.push(value);
    }
    return Buffer.concat(chunks);
  } finally { await reader.cancel().catch(() => {}); reader.releaseLock(); }
}

// Private host adapter: no shell, Git network command, helper, askpass, remote
// URL, repository config or credential-bearing child argument/environment.
// It speaks bounded smart HTTP v0 itself. Git does only pack plumbing inside
// a fresh quarantine; unsupported protocols/extensions never get a fallback.
export function createHostGitHttpsTransfer(options: {
  registry: Awaited<ReturnType<typeof openPrivateAccountRegistry>>;
  native: GitHubNativeCredentials; isolation?: HostGitTransferIsolation;
  resolver: Pick<ReturnType<typeof createGitHubRepositoryResolver>, 'withSelection'>;
  selection(): Promise<{ workspaceRef: string; repositoryRef: string }>;
  authorize(selection: Readonly<GitHubResolvedSelection>, command: GitHttpsTransfer): Promise<void>;
  locateRepository(repositoryId: string): Promise<{ owner: string; repository: string }>;
  gitExecutable: string; request?: typeof fetch;
}) {
  if (!isAbsolute(options.gitExecutable)) fail('REQUEST_INVALID');
  const request = options.request ?? fetch;
  async function admitted() {
    if (!options.isolation || !options.native.withCredential) fail('ISOLATION_UNPROVEN');
    try { await options.native.assertAdmitted(); await options.isolation.assertAdmitted(); }
    catch { fail('ISOLATION_UNPROVEN'); }
    return options.isolation;
  }
  return {
    async transfer(input: GitHttpsTransfer, signal?: AbortSignal): Promise<{ outcome: 'confirmed' | 'unknown'; oid: string }> {
      let dispatched = false, requestedOid = zero;
      try {
        const command = parse(input), isolation = await admitted();
        requestedOid = command.oid;
        return await options.resolver.withSelection(await options.selection(), async (selected, revoked) => {
          const selection = Object.freeze(structuredClone(selected));
          const active = AbortSignal.any([revoked, AbortSignal.timeout(60000), ...(signal ? [signal] : [])]);
          const snapshot = await options.registry.snapshot();
          const account = snapshot.accounts.find(item => item.accountRef === selection.accountRef && item.kind === 'github' && item.status === 'active');
          if (!account || account.credentialGeneration !== selection.credentialGeneration || account.sessionEpoch !== selection.sessionEpoch) fail('CREDENTIAL_STALE');
          const pinned: Readonly<AccountMetadata> = Object.freeze({ ...account });
          async function guard() {
            if (active.aborted) fail('CANCELLED');
            await admitted();
            try { await options.authorize(selection, command); } catch { fail('CALLER_DENIED'); }
            if (active.aborted) fail('CANCELLED');
          }
          if (selection.host !== 'github.com') fail('SCOPE_MISMATCH');
          const located = await options.locateRepository(selection.repositoryId);
          // Read the host locator once. Later mutation of its object must not
          // change a REST preflight while Git still uses the original path.
          const location = Object.freeze({ owner: located.owner, repository: located.repository });
          if (typeof location.owner !== 'string' || typeof location.repository !== 'string' ||
            !gitHubPathPart(location.owner) || !gitHubPathPart(location.repository)) fail('SCOPE_MISMATCH');
          const path = '/' + encodeURIComponent(location.owner) + '/' + encodeURIComponent(location.repository) + '.git';
          async function send(url: string, type: string, payload?: Buffer) {
            const rest = type === 'application/vnd.github+json';
            await guard();
            return options.native.withCredential!(pinned, async token => {
              if (!token.length || token.length > 512 || token.some(byte => byte < 33 || byte > 126)) fail('CREDENTIAL_STALE');
              await guard();
              // Only this host request sees the PAT. No challenge handling,
              // redirects, cookies, proxies from Git config or debug logging.
              const response = await request(url, { method: payload ? 'POST' : 'GET', signal: active,
                redirect: 'manual', credentials: 'omit', cache: 'no-store', referrerPolicy: 'no-referrer',
                headers: { Authorization: rest ? 'Bearer ' + Buffer.from(token).toString('ascii') :
                  'Basic ' + Buffer.from('x-access-token:' + Buffer.from(token).toString('ascii')).toString('base64'),
                  Accept: type, 'User-Agent': 'Gestalt-Git-Transfer', ...(payload ? { 'Content-Type': type.replace('-result', '-request') } : {}) },
                ...(payload ? { body: new Uint8Array(payload) } : {}) });
              try {
                await guard();
                if (response.redirected || (response.status >= 300 && response.status < 400)) fail('REDIRECT_DENIED');
                if (response.status !== 200) fail('REMOTE_DENIED');
                const contentType = response.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase();
                if (rest ? contentType !== 'application/json' && contentType !== type : contentType !== type) fail('RESPONSE_INVALID');
                const bytes = await body(response, payload ? limit : 1024 * 1024); await guard(); return bytes;
              } finally { await response.body?.cancel().catch(() => {}); }
            });
          }
          // Revalidate immutable repository/owner before any smart-HTTP request.
          async function verifyTarget() {
            const bytes = await send('https://api.github.com/repos/' + encodeURIComponent(location.owner) + '/' + encodeURIComponent(location.repository), 'application/vnd.github+json');
            let value: unknown; try { value = JSON.parse(bytes.toString('utf8')) as unknown; } catch { fail('RESPONSE_INVALID'); }
            if (!object(value) || githubId(value.id) !== selection.repositoryId || !object(value.owner) ||
              githubId(value.owner.id) !== selection.ownerId) fail('SCOPE_MISMATCH');
          }
          await guard();
          return isolation.withRepository(selection, async lease => {
            for (const path of [lease.objectDirectory, lease.scratchDirectory]) {
              if (!isAbsolute(path) || await realpath(path) !== path || !(await lstat(path)).isDirectory()) fail('ISOLATION_UNPROVEN');
            }
            // Alternates would import unrelated objects or activate a promisor
            // fetch. The native lease also fences nested symlinks/replacements.
            for (const name of ['alternates', 'http-alternates']) {
              try { await lstat(join(lease.objectDirectory, 'info', name)); fail('TRANSPORT_UNSUPPORTED'); }
              catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
            }
            const directory = await mkdtemp(join(lease.scratchDirectory, 'git-transfer-'));
            const gitDirectory = join(directory, 'repo');
            const env = { HOME: directory, XDG_CONFIG_HOME: directory, LANG: 'C', LC_ALL: 'C',
              GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_SYSTEM: devNull, GIT_CONFIG_GLOBAL: devNull,
              GIT_TERMINAL_PROMPT: '0', GIT_NO_REPLACE_OBJECTS: '1', GIT_ALLOW_PROTOCOL: '', GIT_OPTIONAL_LOCKS: '0' };
            async function git(args: string[], input?: Buffer, objectDirectory?: string): Promise<Buffer> {
              await guard();
              return new Promise((resolve, reject) => {
                const child = execFile(options.gitExecutable, ['--no-pager', '--no-replace-objects', '--git-dir=' + gitDirectory,
                  '-c', 'core.hooksPath=' + devNull, '-c', 'credential.helper=', '-c', 'protocol.allow=never',
                  '-c', 'gc.auto=0', '-c', 'maintenance.auto=false', ...args], {
                  cwd: directory, env: { ...env, ...(objectDirectory ? { GIT_OBJECT_DIRECTORY: objectDirectory } : {}) },
                  encoding: 'buffer', timeout: 30000, maxBuffer: limit, signal: active,
                }, (error, stdout) => error ? reject(new AccountStoreError('OBJECTS_INVALID')) : resolve(stdout));
                child.stdin?.on('error', () => {}); child.stdin?.end(input);
              });
            }
            async function literalCommit(value: string) {
              if ((await git(['cat-file', '-t', value])).toString('ascii') !== 'commit\n') fail('OBJECTS_INVALID');
            }
            async function verifyPack(pack: Buffer, value: string) {
              // No source object directory or alternate is available to this
              // index/lookup. Content hashes and the exact literal commit must
              // exist in the received pack, not merely at a source filename.
              await git(['index-pack', '--stdin', '--strict'], pack);
              await literalCommit(value);
              await git(['update-ref', command.ref, value]);
              await git(['fsck', '--strict', '--no-reflogs', value]);
            }
            const packArgs = ['pack-objects', '--stdout', '--revs', '--window=0', '--no-reuse-delta', '--no-reuse-object'];
            try {
              await mkdir(gitDirectory); await git(['init', '--bare', '--template=', gitDirectory]);
              const service = command.operation === 'fetch' ? 'git-upload-pack' : 'git-receive-pack';
              await verifyTarget();
              const advertised = advertisement(await send('https://github.com' + path + '/info/refs?service=' + service,
                'application/x-' + service + '-advertisement'), service);
              const old = advertised.refs.get(command.ref) ?? zero;
              if (command.operation === 'fetch' ? old !== command.oid : old !== command.expectedOid) fail('BRANCH_CHANGED');
              if (command.operation === 'fetch') {
                await verifyTarget();
                const result = await send('https://github.com' + path + '/' + service, 'application/x-' + service + '-result',
                  Buffer.concat([packet('want ' + command.oid + '\n'), Buffer.from('0000'), packet('done\n')]));
                const nak = packet('NAK\n');
                if (!result.subarray(0, nak.length).equals(nak) || result.subarray(nak.length, nak.length + 4).toString() !== 'PACK') fail('RESPONSE_INVALID');
                const pack = result.subarray(nak.length);
                await verifyPack(pack, command.oid);
                // Repack only the requested commit's reachable closure. Extra
                // provider objects never escape quarantine into the repository.
                const verified = await git(packArgs, Buffer.from(command.oid + '\n'));
                await guard(); await lease.publish(command.ref, command.oid, command.expectedOid, verified); await guard();
              } else {
                if (!advertised.capabilities.includes('report-status')) fail('TRANSPORT_UNSUPPORTED');
                // Repository objects are untrusted bytes, including their
                // filenames. Generate a candidate pack locally, then validate
                // and repack it without access to the source object store.
                const candidate = await git(packArgs, Buffer.from(command.oid + '\n'), lease.objectDirectory);
                await verifyPack(candidate, command.oid);
                // Force updates/deletions are not an implicit consequence of
                // permission to transfer objects. Require a fast-forward.
                if (old !== zero) {
                  await literalCommit(old);
                  await git(['merge-base', '--is-ancestor', old, command.oid]);
                }
                // No --all, alternates, thin packs, remote refs or missing-object
                // fetches. Exactly one explicit commit closure leaves the host.
                const pack = await git(packArgs, Buffer.from(command.oid + '\n'));
                await verifyTarget();
                await guard();
                await lease.recordPush(command, 'dispatching');
                dispatched = true;
                await guard();
                const result = packets(await send('https://github.com' + path + '/' + service, 'application/x-' + service + '-result',
                  Buffer.concat([packet(old + ' ' + command.oid + ' ' + command.ref + '\0report-status\n'), Buffer.from('0000'), pack])));
                if (result.length !== 3 || result[0]?.toString() !== 'unpack ok\n' || result[1]?.toString() !== 'ok ' + command.ref + '\n' || result[2]?.length !== 0) fail('REMOTE_DENIED');
                await guard(); await lease.recordPush(command, 'confirmed');
              }
              await guard(); return { outcome: 'confirmed' as const, oid: command.oid };
            } catch (error) {
              if (dispatched) await lease.recordPush(command, 'unknown').catch(() => {});
              throw error;
            } finally { await rm(directory, { recursive: true, force: true }); }
          });
        });
      } catch (error) {
        // A dispatched push is never retried, reauthenticated or replayed. The
        // host must fence unknown writes before offering another operation.
        if (dispatched) return { outcome: 'unknown', oid: requestedOid };
        const codes = new Set(['REQUEST_INVALID', 'ISOLATION_UNPROVEN', 'CREDENTIAL_STALE', 'CANCELLED', 'CALLER_DENIED',
          'SCOPE_MISMATCH', 'RESPONSE_INVALID', 'REMOTE_DENIED', 'REDIRECT_DENIED', 'TRANSFER_LIMIT', 'TRANSPORT_UNSUPPORTED',
          'BRANCH_CHANGED', 'OBJECTS_INVALID', 'REQUEST_CONFLICT']);
        fail(error instanceof AccountStoreError && codes.has(error.code) ? error.code : 'ACCESS_UNVERIFIED');
      }
    },
  };
}
