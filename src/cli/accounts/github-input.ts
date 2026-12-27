import { AccountStoreError } from './registry.ts';
import type { AccountMetadata } from './registry.ts';
import type { GitHubProfile, HostGitHubProvider } from './github.ts';
import { inspectGitHubReadOnly } from './github-diagnostics.ts';

// Host-only native composition, never deserialize it or expose it as a model
// tool. The native L2 credential create operation consumes this candidate in
// its protected staging transaction, retaining profile and token in one slot.
export type GitHubNativeCredentials = {
  assertAdmitted(): Promise<void>;
  withCandidate<T>(principalRef: string, profile: GitHubProfile, token: Uint8Array, operation: () => Promise<T>): Promise<T>;
  profile(account: Readonly<AccountMetadata>): Promise<unknown>;
  // This trusted primitive checks the current protected floor at each actual
  // credential dispatch. Callback bytes never leave the host adapter.
  withCredential?<T>(account: Readonly<AccountMetadata>, operation: (token: Uint8Array) => Promise<T>): Promise<T>;
};
function fail(code: string): never { throw new AccountStoreError(code); }

// Run only in the trusted local host, before transcript/log instrumentation.
// Piped stdin and an already-shared/raw terminal are deliberately rejected.
// Raw mode prevents terminal echo; no typed byte is ever written to output.
export async function readGitHubTokenFromTty(signal: AbortSignal): Promise<Uint8Array> {
  const input = process.stdin;
  if (!input.isTTY || input.isRaw || input.listenerCount('data') !== 0 || input.listenerCount('readable') !== 0 ||
    input.readableFlowing === true || input.readableEncoding !== null || !process.stderr.isTTY) fail('INPUT_UNAVAILABLE');
  if (signal.aborted) fail('AUTH_CANCELLED');
  return new Promise((resolve, reject) => {
    const bytes = Buffer.alloc(512); let length = 0, finished = false;
    function finish(code?: string) {
      if (finished) return; finished = true;
      input.removeListener('data', data); input.removeListener('error', error); input.removeListener('end', ended);
      signal.removeEventListener('abort', aborted);
      try { input.setRawMode(false); } catch { code = 'INPUT_UNAVAILABLE'; }
      // Initial readableFlowing=null is non-flowing even though isPaused()
      // returns false. Stop the flow we started so stdin cannot hold CLI exit.
      try { input.pause(); process.stderr.write('\n'); }
      catch { code = 'INPUT_UNAVAILABLE'; }
      const result = Uint8Array.from(bytes.subarray(0, length)); bytes.fill(0);
      if (code || length === 0) { result.fill(0); reject(new AccountStoreError(code ?? 'REQUEST_INVALID')); }
      else resolve(result);
    }
    function data(chunk: Buffer | string) {
      if (typeof chunk === 'string') { finish('INPUT_UNAVAILABLE'); return; }
      const value = chunk;
      try {
        for (let i = 0; i < value.length; i++) {
          const byte = value[i]!;
          if (byte === 3 || byte === 4 || byte === 27) { finish('AUTH_CANCELLED'); return; }
          if (byte === 10 || byte === 13) {
            // A paste cannot append commands after the token terminator.
            if (value.subarray(i + 1).some(next => next !== 10 && next !== 13)) finish('REQUEST_INVALID');
            else finish(); return;
          }
          if (byte === 127 || byte === 8) { if (length > 0) bytes[--length] = 0; continue; }
          if (byte < 33 || byte > 126 || length >= bytes.length) { finish('REQUEST_INVALID'); return; }
          bytes[length++] = byte;
        }
      } finally { value.fill(0); }
    }
    const error = () => finish('INPUT_UNAVAILABLE'), ended = () => finish('AUTH_CANCELLED'), aborted = () => finish('AUTH_CANCELLED');
    try {
      input.setRawMode(true); process.stderr.write('GitHub token (hidden): ');
      input.on('data', data); input.once('error', error); input.once('end', ended);
      signal.addEventListener('abort', aborted, { once: true }); input.resume(); if (signal.aborted) aborted();
    } catch { finish('INPUT_UNAVAILABLE'); }
  });
}

const name = (value: string) => /^[A-Za-z0-9_.-]{1,100}$/.test(value) && value !== '.' && value !== '..';
const id = (value: unknown) => Number.isSafeInteger(value) && Number(value) > 0 ? String(value) : null;
const record = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value);
async function boundedJson(response: Response) {
  if (!response.body) fail('AUTH_FAILED');
  const reader = response.body.getReader(), chunks: Uint8Array[] = []; let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read(); if (done) break;
      size += value.byteLength; if (size > 262144) fail('AUTH_FAILED'); chunks.push(value);
    }
    const parsed: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8')); return parsed;
  } finally { await reader.cancel().catch(() => {}); reader.releaseLock(); }
}

// A usable input/probe adapter with no credential-bearing management argument.
// readSecret is supplied only by trusted host composition for a transient,
// authenticated HTTPS form; its default is the non-echoing local prompt above.
// No native adapter is supplied by default and managed admission stays disabled.
export function createHostGitHubProvider(options: {
  native: GitHubNativeCredentials;
  locateRepository(repositoryId: string): Promise<{ owner: string; repository: string }>;
  readSecret?: (signal: AbortSignal) => Promise<Uint8Array>;
  request?: typeof fetch; now?: () => number;
}): HostGitHubProvider {
  const now = options.now ?? Date.now, request = options.request ?? fetch;
  return {
    assertAdmitted: () => options.native.assertAdmitted(),
    profile: account => options.native.profile(account),
    async probe(account, profile, remote, signal) {
      if (!options.native.withCredential) fail('ISOLATION_UNPROVEN');
      await options.native.assertAdmitted();
      return inspectGitHubReadOnly(remote, profile, async (path, activeSignal) => {
        await options.native.assertAdmitted();
        if (activeSignal.aborted) fail('AUTH_CANCELLED');
        return options.native.withCredential!(account, async token => {
          if (activeSignal.aborted || token.byteLength < 1 || token.byteLength > 512 || token.some(byte => byte < 33 || byte > 126)) fail('AUTH_CANCELLED');
          return request('https://api.github.com' + path, { method: 'GET', signal: activeSignal, redirect: 'manual',
            credentials: 'omit', cache: 'no-store', referrerPolicy: 'no-referrer',
            headers: { Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2026-03-10',
              'User-Agent': 'Gestalt-GitHub-Account-Manager', Authorization: 'Bearer ' + Buffer.from(token).toString('ascii') } });
        });
      }, signal, now);
    },
    async begin(context, signal) {
      let token: Uint8Array | undefined;
      try {
        await options.native.assertAdmitted();
        token = await (options.readSecret ?? readGitHubTokenFromTty)(signal);
        if (!(token instanceof Uint8Array) || token.byteLength < 1 || token.byteLength > 512 || token.some(byte => byte < 33 || byte > 126)) fail('REQUEST_INVALID');
        const secret = token;
        function pending() { if (signal.aborted) fail('AUTH_CANCELLED'); if (now() >= context.expiresAt) fail('AUTH_EXPIRED'); }
        async function get(path: string) {
          pending(); await options.native.assertAdmitted(); pending();
          const response = await request('https://api.github.com' + path, { method: 'GET', signal,
            redirect: 'error', credentials: 'omit', cache: 'no-store', referrerPolicy: 'no-referrer',
            headers: { Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2026-03-10',
              'User-Agent': 'Gestalt-GitHub-Account-Manager', Authorization: 'Bearer ' + Buffer.from(secret).toString('ascii') } });
          if (response.status !== 200 || response.redirected) { await response.body?.cancel().catch(() => {}); fail('AUTH_FAILED'); }
          const expiration = response.headers.get('GitHub-Authentication-Token-Expiration');
          return { value: await boundedJson(response), expiration };
        }
        const user = await get('/user');
        if (!record(user.value) || !id(user.value.id)) fail('AUTH_FAILED');
        const actorId = id(user.value.id)!;
        for (const repositoryId of context.repositoryIds) {
          const location = await options.locateRepository(repositoryId);
          if (!name(location.owner) || !name(location.repository)) fail('REQUEST_INVALID');
          const probe = (await get('/repos/' + encodeURIComponent(location.owner) + '/' + encodeURIComponent(location.repository))).value;
          if (!record(probe) || id(probe.id) !== repositoryId || !record(probe.owner) || id(probe.owner.id) !== context.ownerId) fail('SCOPE_MISMATCH');
        }
        pending();
        // A missing/malformed header proves neither a date nor non-expiration.
        const parsed = user.expiration && /^(?:\d{4}-\d{2}-\d{2}T[\d:.]+Z|\d{4}-\d{2}-\d{2} [\d:]+ UTC)$/.test(user.expiration) ? Date.parse(user.expiration) : NaN;
        const expiresAt = Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : null;
        const profile: GitHubProfile = Object.freeze({ host: 'github.com', actorId, ownerId: context.ownerId,
          repositoryIds: Object.freeze([...context.repositoryIds]), expiresAt,
          expirationSource: expiresAt === null ? 'unknown' : 'github-header', lastCheckedAt: now() });
        let closed = false, activated = false;
        return {
          async inspect() { pending(); if (closed) fail('AUTH_CANCELLED'); return { attemptRef: context.attemptRef, nonce: context.nonce, profile: structuredClone(profile) }; },
          async activate(expected, operation) {
            pending(); if (closed || activated || JSON.stringify(expected) !== JSON.stringify(profile)) fail('REQUEST_CONFLICT');
            activated = true; await options.native.assertAdmitted(); pending();
            // Native implementation checks this candidate and the L2 protected
            // floor atomically at staging. It must not log or export token bytes.
            return options.native.withCandidate(context.principalRef, profile, secret, operation);
          },
          async close() { closed = true; secret.fill(0); },
        };
      } catch (error) {
        token?.fill(0);
        const allowed = ['AUTH_CANCELLED', 'AUTH_EXPIRED', 'REQUEST_INVALID', 'SCOPE_MISMATCH', 'INPUT_UNAVAILABLE'];
        fail(error instanceof AccountStoreError && allowed.includes(error.code) ? error.code : 'AUTH_FAILED');
      }
    },
  };
}
