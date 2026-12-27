import { constants } from 'node:fs';
import type { Stats } from 'node:fs';
import { open, mkdir, rename, unlink, lstat, realpath } from 'node:fs/promises';
import type { FileHandle } from 'node:fs/promises';
import { isAbsolute, resolve, relative, sep, dirname, basename } from 'node:path';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';

type Kind = 'codex' | 'github';
export type AccountStatus = 'reauthentication-required' | 'active' | 'signed-out' | 'forgotten';
export type AccountMetadata = {
  accountRef: string; principalRef: string; kind: Kind; label: string;
  credentialGeneration: number; sessionEpoch: number; status: AccountStatus;
};
export type LifecycleMetadata = Omit<AccountMetadata, 'label'>;
export type RegistrySnapshot = {
  version: 1; installationRef: string; configured: true; revision: number;
  accounts: AccountMetadata[]; defaults: Record<Kind, string | null>;
};
export type GitHubRepositoryBinding = {
  workspaceRef: string; repositoryRef: string; workspaceRoot: string; repositoryRoot: string;
  commonDirectory: string; remoteName: string; accountRef: string; host: 'github.com'; ownerId: string; repositoryId: string;
};
type GitHubBindings = { version: 1; revision: number; installationRef: string; bindings: GitHubRepositoryBinding[] };
type RegistryOptions = { directory: string; workspaceRoots: string[]; sharedHomes: string[] };

// Host-internal storage only. No RPC, model input, credentials or runtime grants.
// File modes do not isolate arbitrary processes running as this same OS user.
export class AccountStoreError extends Error {
  readonly code: string;
  constructor(code: string) { super(code); this.name = 'AccountStoreError'; this.code = code; }
}
function fail(code = 'REGISTRY_UNAVAILABLE'): never { throw new AccountStoreError(code); }
const reference = (value: unknown): value is string => typeof value === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(value);
const label = (value: unknown): value is string => typeof value === 'string' && value.trim().length > 0 &&
  [...value].length <= 128 && !/[\p{Cc}]/u.test(value);
const kind = (value: unknown): value is Kind => value === 'codex' || value === 'github';
const positive = (value: unknown): value is number => Number.isSafeInteger(value) && Number(value) > 0;
const status = (value: unknown): value is AccountStatus =>
  typeof value === 'string' && ['reauthentication-required', 'active', 'signed-out', 'forgotten'].includes(value);
const exact = (value: unknown, keys: string[]): value is Record<string, unknown> => value !== null &&
  typeof value === 'object' && !Array.isArray(value) &&
  Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
const labelKey = (value: string) => value.normalize('NFKC').trim().toLowerCase();
const contains = (parent: string, child: string) => {
  const suffix = relative(parent, child);
  return suffix === '' || (suffix !== '..' && !suffix.startsWith('..' + sep) && !isAbsolute(suffix));
};
const nextRevision = (value: number) => value === Number.MAX_SAFE_INTEGER ? fail('STATE_EXHAUSTED') : value + 1;

function validSnapshot(value: unknown): value is RegistrySnapshot {
  if (!exact(value, ['version', 'installationRef', 'configured', 'revision', 'accounts', 'defaults']) ||
      value.version !== 1 || !reference(value.installationRef) || value.configured !== true ||
      !positive(value.revision) || !Array.isArray(value.accounts) || value.accounts.length > 1024 ||
      !exact(value.defaults, ['codex', 'github'])) return false;
  const ids = new Set(), principals = new Set(), labels = new Set();
  for (const row of value.accounts) {
    if (!exact(row, ['accountRef', 'principalRef', 'kind', 'label', 'credentialGeneration', 'sessionEpoch', 'status']) ||
        !reference(row.accountRef) || !reference(row.principalRef) || !kind(row.kind) || !label(row.label) ||
        !positive(row.credentialGeneration) || !positive(row.sessionEpoch) || !status(row.status)) return false;
    const principal = row.kind + ':' + row.principalRef, name = labelKey(row.label);
    if (ids.has(row.accountRef) || (row.status !== 'forgotten' && (principals.has(principal) || labels.has(name)))) return false;
    ids.add(row.accountRef);
    if (row.status !== 'forgotten') { principals.add(principal); labels.add(name); }
  }
  const defaults = value.defaults, accounts = value.accounts;
  return (['codex', 'github'] as const).every(type => defaults[type] === null ||
    accounts.some(row => row.accountRef === defaults[type] && row.kind === type && row.status !== 'forgotten'));
}

function privateFile(stat: Stats) {
  if (!stat.isFile() || stat.uid !== process.getuid!() || (stat.mode & 0o777) !== 0o600 || stat.nlink !== 1)
    fail();
}

// Linux's fd directory paths anchor every lookup to an opened directory even if
// its pathname is replaced. Other platforms require their own native adapter.
async function openDirectory(path: string): Promise<FileHandle> {
  let current = await open('/', constants.O_RDONLY | constants.O_DIRECTORY);
  try {
    for (const component of path.split('/').filter(Boolean)) {
      const child = await open(`/proc/self/fd/${current.fd}/${component}`,
        constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
      await current.close(); current = child;
      const stat = await current.stat();
      if (![0, process.getuid!()].includes(stat.uid) ||
          ((stat.mode & 0o022) !== 0 && !(stat.uid === 0 && (stat.mode & 0o1000)))) fail();
    }
    return current;
  } catch { await current.close(); return fail(); }
}

class PrivateRegistry {
  readonly #directory: string;
  readonly #handle: FileHandle;
  #closed = false;
  #closing = false;
  #operations = 0;
  #drained: (() => void) | undefined;
  #closePromise: Promise<void> | undefined;
  constructor(directory: string, handle: FileHandle) { this.#directory = directory; this.#handle = handle; }
  #path(name: string) { return `/proc/self/fd/${this.#handle.fd}/${name}`; }
  async #verifyDirectory() {
    if (this.#closed) fail();
    // Re-walk all ancestors with NOFOLLOW; do not trust a cached path check.
    const current = await openDirectory(this.#directory);
    try {
      const [old, now] = await Promise.all([this.#handle.stat(), current.stat()]);
      if (now.dev !== old.dev || now.ino !== old.ino || now.uid !== process.getuid!() ||
          (now.mode & 0o777) !== 0o700) fail();
    } finally { await current.close(); }
  }
  async #readFile(name: string, maximum: number) {
    const file = await open(this.#path(name), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const stat = await file.stat(); privateFile(stat);
      if (stat.size > maximum) fail();
      // Bounded allocation even if another same-user process grows the file.
      const buffer = Buffer.alloc(maximum + 1);
      const { bytesRead } = await file.read(buffer, 0, buffer.length, 0);
      if (bytesRead > maximum) fail();
      return buffer.subarray(0, bytesRead).toString('utf8');
    } finally { await file.close(); }
  }
  async #read() {
    const marker = await this.#readFile('configured', 128);
    if (!reference(marker)) fail();
    const value: unknown = JSON.parse(await this.#readFile('registry.json', 1024 * 1024));
    if (!validSnapshot(value) || value.installationRef !== marker) fail();
    return value;
  }
  async #write(snapshot: RegistrySnapshot) {
    if (!validSnapshot(snapshot)) fail('REQUEST_INVALID');
    const bytes = JSON.stringify(snapshot) + '\n';
    if (Buffer.byteLength(bytes) > 1024 * 1024) fail('REGISTRY_LIMIT');
    const pending = this.#path('pending-' + randomUUID());
    const file = await open(pending, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
    try {
      await file.writeFile(bytes, 'utf8'); await file.sync();
      await this.#verifyDirectory();
      await rename(pending, this.#path('registry.json'));
      await this.#handle.sync();
    } finally {
      await file.close();
      await unlink(pending).catch(error => { if (error.code !== 'ENOENT') throw error; });
    }
  }
  async #locked<T>(operation: () => Promise<T>): Promise<T> {
    // Admission happens synchronously before the first await. close() drains
    // exactly this set of operations, including their lock cleanup.
    if (this.#closing || this.#closed) fail('REGISTRY_CLOSED');
    this.#operations++;
    try {
      await this.#verifyDirectory();
      const deadline = performance.now() + 2000;
      let lock: FileHandle;
      for (;;) {
        try {
          lock = await open(this.#path('writer.lock'),
            constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
          break;
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
          if (performance.now() >= deadline) fail('REGISTRY_BUSY');
          await delay(10);
          await this.#verifyDirectory();
        }
      }
      try { await lock.sync(); return await operation(); }
      finally { await lock.close(); await unlink(this.#path('writer.lock')); }
    } catch (error) {
      if (error instanceof AccountStoreError) throw error;
      return fail(); // Never expose filesystem paths, metadata or provider text.
    } finally {
      if (--this.#operations === 0) this.#drained?.();
    }
  }
  async initialize() {
    return this.#locked(async () => {
      try { await lstat(this.#path('configured')); }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
        // Existing data with a missing marker is loss/corruption, not legacy.
        try { await lstat(this.#path('registry.json')); return fail(); }
        catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
        const installationRef = randomUUID();
        const marker = await open(this.#path('configured'),
          constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
        try { await marker.writeFile(installationRef); await marker.sync(); }
        finally { await marker.close(); }
        await this.#handle.sync();
        await this.#write({ version: 1, installationRef, configured: true, revision: 1,
          accounts: [], defaults: { codex: null, github: null } });
      }
      return this.#read();
    });
  }
  async snapshot() { return this.#locked(() => this.#read()); }
  async #update<T>(change: (snapshot: RegistrySnapshot) => T) {
    return this.#locked(async () => {
      const snapshot = await this.#read();
      const result = change(snapshot);
      snapshot.revision = nextRevision(snapshot.revision);
      await this.#write(snapshot);
      return structuredClone(result);
    });
  }
  // Only a trusted provider adapter may allocate principalRef. Metadata does
  // not assert provider verification or enable credentials; enrollment is separate.
  async registerMetadata(input: { principalRef: string; kind: Kind; label: string }) {
    if (!exact(input, ['principalRef', 'kind', 'label']) || !reference(input.principalRef) ||
        !kind(input.kind) || !label(input.label)) fail('REQUEST_INVALID');
    // Copy before waiting on a lock so a mutable caller object cannot change schema.
    const request = structuredClone(input);
    return this.#update(snapshot => {
      if (snapshot.accounts.length >= 1024) fail('REGISTRY_LIMIT');
      if (snapshot.accounts.some(row => row.kind === request.kind && row.principalRef === request.principalRef && row.status !== 'forgotten'))
        fail('PRINCIPAL_EXISTS');
      if (snapshot.accounts.some(row => row.status !== 'forgotten' && labelKey(row.label) === labelKey(request.label))) fail('LABEL_EXISTS');
      const row: AccountMetadata = { accountRef: randomUUID(), ...request,
        credentialGeneration: 1, sessionEpoch: 1, status: 'reauthentication-required' };
      snapshot.accounts.push(row);
      return row;
    });
  }
  // Host enrollment allocates without publishing metadata. Protected identity
  // reservation must precede publication, so a failed first CAS cannot strand a
  // registry principal or make a metadata row evidence of a prior reservation.
  async prepareMetadata(input: { principalRef: string; kind: Kind; label: string }) {
    if (!exact(input, ['principalRef', 'kind', 'label']) || !reference(input.principalRef) ||
        !kind(input.kind) || !label(input.label)) fail('REQUEST_INVALID');
    const request = structuredClone(input);
    const snapshot = await this.snapshot();
    if (snapshot.accounts.some(row => row.status !== 'forgotten' && row.kind === request.kind && row.principalRef === request.principalRef))
      fail('PRINCIPAL_EXISTS');
    if (snapshot.accounts.some(row => row.status !== 'forgotten' && labelKey(row.label) === labelKey(request.label))) fail('LABEL_EXISTS');
    return { ...request, accountRef: randomUUID(), credentialGeneration: 1, sessionEpoch: 1,
      status: 'reauthentication-required' } satisfies AccountMetadata;
  }
  async publishMetadata(input: AccountMetadata) {
    if (!exact(input, ['accountRef', 'principalRef', 'kind', 'label', 'credentialGeneration', 'sessionEpoch', 'status']) ||
        !reference(input.accountRef) || !reference(input.principalRef) || !kind(input.kind) || !label(input.label) ||
        input.credentialGeneration !== 1 || input.sessionEpoch !== 1 || input.status !== 'reauthentication-required') fail('REQUEST_INVALID');
    const request = structuredClone(input);
    return this.#update(snapshot => {
      if (snapshot.accounts.length >= 1024) fail('REGISTRY_LIMIT');
      if (snapshot.accounts.some(row => row.accountRef === request.accountRef)) fail('ACCOUNT_UNAVAILABLE');
      if (snapshot.accounts.some(row => row.status !== 'forgotten' && row.kind === request.kind && row.principalRef === request.principalRef))
        fail('PRINCIPAL_EXISTS');
      if (snapshot.accounts.some(row => row.status !== 'forgotten' && labelKey(row.label) === labelKey(request.label))) fail('LABEL_EXISTS');
      snapshot.accounts.push(request);
      return request;
    });
  }
  async rename(accountRef: string, newLabel: string) {
    if (!reference(accountRef) || !label(newLabel)) fail('REQUEST_INVALID');
    return this.#update(snapshot => {
      const row = snapshot.accounts.find(item => item.accountRef === accountRef);
      if (!row) fail('ACCOUNT_UNAVAILABLE');
      if (snapshot.accounts.some(item => item.accountRef !== accountRef && item.status !== 'forgotten' && labelKey(item.label) === labelKey(newLabel)))
        fail('LABEL_EXISTS');
      row.label = newLabel;
      return row;
    });
  }
  async setDefault(type: Kind, accountRef: string | null) {
    if (!kind(type) || (accountRef !== null && !reference(accountRef))) fail('REQUEST_INVALID');
    return this.#update(snapshot => {
      if (accountRef !== null && !snapshot.accounts.some(row => row.accountRef === accountRef && row.kind === type && row.status !== 'forgotten'))
        fail('ACCOUNT_UNAVAILABLE');
      snapshot.defaults[type] = accountRef;
      return snapshot.defaults;
    });
  }
  // Host-only mirror of durable protected-vault authority. This method grants
  // no use: dispatch must still compare the protected record on every access.
  async mirrorLifecycle(input: LifecycleMetadata) {
    if (!exact(input, ['accountRef', 'principalRef', 'kind', 'credentialGeneration', 'sessionEpoch', 'status']) ||
        !reference(input.accountRef) || !reference(input.principalRef) || !kind(input.kind) ||
        !positive(input.credentialGeneration) || !positive(input.sessionEpoch) || !status(input.status)) fail('REQUEST_INVALID');
    const request = structuredClone(input);
    return this.#update(snapshot => {
      let row = snapshot.accounts.find(item => item.accountRef === request.accountRef);
      if (row && (row.principalRef !== request.principalRef || row.kind !== request.kind)) fail('PRINCIPAL_MISMATCH');
      if (row && (row.credentialGeneration > request.credentialGeneration || row.sessionEpoch > request.sessionEpoch))
        fail('CREDENTIAL_STALE');
      if (row?.status === 'forgotten' && request.status !== 'forgotten') fail('REVOKED');
      if (!row) {
        if (snapshot.accounts.length >= 1024) fail('REGISTRY_LIMIT');
        row = { ...request, label: 'Recovered-' + request.accountRef };
        snapshot.accounts.push(row);
      } else Object.assign(row, request);
      if (request.status === 'forgotten' && snapshot.defaults[request.kind] === request.accountRef)
        snapshot.defaults[request.kind] = null;
      return row;
    });
  }
  // Notification metadata only, never credential authority. Keep one claim per
  // threshold/current generation across schedulers and host restarts.
  async claimGitHubReminder(accountRef: string, generation: number, threshold: number) {
    if (!reference(accountRef) || !positive(generation) || ![14, 7, 1, 0].includes(threshold)) fail('REQUEST_INVALID');
    return this.#locked(async () => {
      const snapshot = await this.#read();
      const current = snapshot.accounts.find(row => row.accountRef === accountRef && row.kind === 'github' &&
        row.status === 'active' && row.credentialGeneration === generation);
      if (!current) fail('CREDENTIAL_STALE');
      let claims: { accountRef: string; generation: number; threshold: number }[] = [];
      try {
        const value: unknown = JSON.parse(await this.#readFile('github-reminders.json', 1024 * 1024));
        if (!Array.isArray(value) || value.length > 4096 || value.some(item =>
          !exact(item, ['accountRef', 'generation', 'threshold']) || !reference(item.accountRef) ||
          !positive(item.generation) || ![14, 7, 1, 0].includes(Number(item.threshold)) || typeof item.threshold !== 'number')) fail();
        claims = value;
      } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
      claims = claims.filter(item => snapshot.accounts.some(row => row.accountRef === item.accountRef && row.kind === 'github' &&
        row.status === 'active' && row.credentialGeneration === item.generation));
      if (claims.some(item => item.accountRef === accountRef && item.generation === generation && item.threshold === threshold)) return false;
      claims.push({ accountRef, generation, threshold });
      const pending = this.#path('pending-' + randomUUID());
      const file = await open(pending, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
      try {
        await file.writeFile(JSON.stringify(claims) + '\n'); await file.sync();
        await this.#verifyDirectory(); await rename(pending, this.#path('github-reminders.json')); await this.#handle.sync();
      } finally { await file.close(); await unlink(pending).catch(error => { if (error.code !== 'ENOENT') throw error; }); }
      return true;
    });
  }
  async #writeGitHubBindings(value: GitHubBindings, guard?: () => void) {
    const bytes = JSON.stringify(value) + '\n';
    if (Buffer.byteLength(bytes) > 2 * 1024 * 1024) fail('REGISTRY_LIMIT');
    const pending = this.#path('pending-' + randomUUID());
    const file = await open(pending, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
    try {
      await file.writeFile(bytes); await file.sync();
      await this.#verifyDirectory(); guard?.();
      await rename(pending, this.#path('github-bindings.json')); await this.#handle.sync();
    } finally { await file.close(); await unlink(pending).catch(error => { if (error.code !== 'ENOENT') throw error; }); }
  }
  async #readGitHubBindings(): Promise<GitHubBindings> {
    const snapshot = await this.#read();
    let marker: string;
    try { marker = await this.#readFile('github-bindings-configured', 128); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      try { await lstat(this.#path('github-bindings.json')); return fail(); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
      const handle = await open(this.#path('github-bindings-configured'),
        constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
      try { await handle.writeFile(snapshot.installationRef); await handle.sync(); } finally { await handle.close(); }
      await this.#handle.sync();
      await this.#writeGitHubBindings({ version: 1, revision: 1, installationRef: snapshot.installationRef, bindings: [] });
      marker = snapshot.installationRef;
    }
    const value: unknown = JSON.parse(await this.#readFile('github-bindings.json', 2 * 1024 * 1024));
    if (marker !== snapshot.installationRef || !exact(value, ['version', 'revision', 'installationRef', 'bindings']) ||
      value.version !== 1 || !positive(value.revision) || value.installationRef !== marker ||
      !Array.isArray(value.bindings) || value.bindings.length > 1024 || !value.bindings.every(validGitHubBinding) ||
      new Set(value.bindings.map(item => item.workspaceRef + ':' + item.repositoryRef)).size !== value.bindings.length ||
      new Set(value.bindings.map(item => item.repositoryRoot)).size !== value.bindings.length) fail();
    return value as GitHubBindings;
  }
  // Binding metadata is selection, never authority. Every use independently
  // verifies current canonical paths, protected account and provider identity.
  async gitHubBindings() { return this.#locked(() => this.#readGitHubBindings()); }
  async setGitHubBinding(input: GitHubRepositoryBinding, expectedRevision: number, guard?: () => void) {
    if (!validGitHubBinding(input) || !positive(expectedRevision)) fail('REQUEST_INVALID');
    const request = structuredClone(input);
    return this.#locked(async () => {
      const state = await this.#readGitHubBindings();
      if (state.revision !== expectedRevision) fail('REQUEST_CONFLICT');
      const snapshot = await this.#read();
      if (!snapshot.accounts.some(row => row.accountRef === request.accountRef && row.kind === 'github' && row.status === 'active')) fail('ACCOUNT_UNAVAILABLE');
      state.bindings = state.bindings.filter(item => item.repositoryRoot !== request.repositoryRoot &&
        (item.workspaceRef !== request.workspaceRef || item.repositoryRef !== request.repositoryRef));
      if (state.bindings.length >= 1024) fail('REGISTRY_LIMIT');
      state.bindings.push(request); state.revision = nextRevision(state.revision);
      await this.#writeGitHubBindings(state, guard); return structuredClone(state);
    });
  }
  close() {
    if (!this.#closePromise) {
      this.#closing = true;
      this.#closePromise = (async () => {
        if (this.#operations > 0) await new Promise<void>(resolve => { this.#drained = resolve; });
        try { await this.#handle.close(); }
        finally { this.#closed = true; }
      })();
    }
    return this.#closePromise;
  }
}

function validGitHubBinding(value: unknown): value is GitHubRepositoryBinding {
  const path = (item: unknown) => typeof item === 'string' && isAbsolute(item) && item.length <= 4096 && !/[\p{Cc}]/u.test(item);
  const id = (item: unknown) => typeof item === 'string' && /^[1-9][0-9]{0,19}$/.test(item);
  return exact(value, ['workspaceRef', 'repositoryRef', 'workspaceRoot', 'repositoryRoot', 'commonDirectory', 'remoteName',
    'accountRef', 'host', 'ownerId', 'repositoryId']) && reference(value.workspaceRef) && reference(value.repositoryRef) &&
    path(value.workspaceRoot) && path(value.repositoryRoot) && path(value.commonDirectory) && reference(value.remoteName) &&
    reference(value.accountRef) && value.host === 'github.com' && id(value.ownerId) && id(value.repositoryId);
}

export async function openPrivateAccountRegistry(options: RegistryOptions) {
  if (process.platform !== 'linux' || !process.getuid) fail('REGISTRY_PLATFORM_UNSUPPORTED');
  let handle: FileHandle | undefined;
  try {
    if (!exact(options, ['directory', 'workspaceRoots', 'sharedHomes']) ||
        typeof options.directory !== 'string' || !isAbsolute(options.directory) ||
        !Array.isArray(options.workspaceRoots) || options.workspaceRoots.length === 0 ||
        !Array.isArray(options.sharedHomes)) fail('REQUEST_INVALID');
    const directory = resolve(options.directory);
    const excluded = [...options.workspaceRoots, ...options.sharedHomes];
    for (const root of excluded) {
      if (typeof root !== 'string' || !isAbsolute(root)) fail('REQUEST_INVALID');
      const actual = await realpath(root);
      if (contains(actual, directory) || contains(directory, actual)) fail('REGISTRY_PATH_UNSAFE');
    }
    // Require a pre-existing, safe parent; never recursively create through links.
    const parent = await openDirectory(dirname(directory));
    try {
      const anchored = `/proc/self/fd/${parent.fd}/${basename(directory)}`;
      await mkdir(anchored, { mode: 0o700 }).catch(error => { if (error.code !== 'EEXIST') throw error; });
      // Persist the directory entry before writing its configuration marker.
      await parent.sync();
      handle = await open(anchored, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
    } finally { await parent.close(); }
    const registry = new PrivateRegistry(directory, handle);
    await registry.initialize();
    return registry;
  } catch (error) {
    await handle?.close();
    if (error instanceof AccountStoreError) throw error;
    return fail();
  }
}
