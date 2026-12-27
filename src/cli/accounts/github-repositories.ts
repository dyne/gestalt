import { execFile } from 'node:child_process';
import { realpath } from 'node:fs/promises';
import { isAbsolute, relative, sep } from 'node:path';
import { devNull } from 'node:os';
import { promisify } from 'node:util';
import { AccountStoreError } from './registry.ts';
import type { AccountMetadata, GitHubRepositoryBinding, openPrivateAccountRegistry } from './registry.ts';
import { createAccountLifecycle } from './lifecycle.ts';
import type { LifecycleVaultBackend } from './lifecycle.ts';
import { validGitHubProfile } from './github.ts';
import type { GitHubProfile, HostGitHubProvider } from './github.ts';
import { gitHubPathPart, validGitHubDiagnostic } from './github-diagnostics.ts';
import type { GitHubRemote, GitHubDiagnostic } from './github-diagnostics.ts';

type Registry = Awaited<ReturnType<typeof openPrivateAccountRegistry>>;
type Lifecycle = ReturnType<typeof createAccountLifecycle>;
type Selection = { workspaceRef: string; repositoryRef: string };
export type HostGitHubWorkspace = { workspaceRef: string; root: string;
  repositories: { repositoryRef: string; root: string; remoteName: string }[] };
type CanonicalRepository = Selection & { workspaceRoot: string; repositoryRoot: string; commonDirectory: string; remoteName: string; remote: GitHubRemote };
export type GitHubResolvedSelection = Selection & { accountRef: string; credentialGeneration: number; sessionEpoch: number;
  host: 'github.com'; ownerId: string; repositoryId: string; source: 'explicit' | 'default' };
const ref = (value: unknown): value is string => typeof value === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(value);
const object = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value);
const exact = (value: unknown, keys: string[]): value is Record<string, unknown> => object(value) &&
  Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
const contains = (parent: string, child: string) => { const suffix = relative(parent, child);
  return suffix === '' || (suffix !== '..' && !suffix.startsWith('..' + sep) && !isAbsolute(suffix)); };
function fail(code: string): never { throw new AccountStoreError(code); }
const codes = new Set(['REQUEST_INVALID', 'CALLER_DENIED', 'MAPPING_INVALID', 'MAPPING_AMBIGUOUS', 'MAPPING_CHANGED', 'SELECTION_REQUIRED',
  'BINDING_INVALID', 'ISOLATION_UNPROVEN', 'ACCOUNT_UNAVAILABLE', 'VAULT_UNAVAILABLE', 'CREDENTIAL_STALE', 'REVOKED',
  'SCOPE_MISMATCH', 'PRINCIPAL_MISMATCH', 'ACCESS_UNVERIFIED', 'REGISTRY_UNAVAILABLE', 'REGISTRY_CLOSED', 'REGISTRY_BUSY', 'REQUEST_CONFLICT',
  'REGISTRY_LIMIT', 'STATE_EXHAUSTED']);
async function safe<T>(operation: () => Promise<T>): Promise<T> {
  try { return await operation(); } catch (error) { return fail(error instanceof AccountStoreError && codes.has(error.code) ? error.code : 'MAPPING_INVALID'); }
}
export function parseGitHubRemote(value: string): GitHubRemote {
  // Never preserve or return a raw remote: it can contain credentials. Reject
  // userinfo, escapes, ports, query/fragment, helpers and non-GitHub origins.
  if (typeof value !== 'string' || /[\s\p{Cc}]/u.test(value)) fail('MAPPING_INVALID');
  const match = /^https:\/\/github\.com\/([^/]+)\/([^/]+)$/i.exec(value) ??
    /^git@github\.com:([^/]+)\/([^/]+)$/i.exec(value) ?? /^ssh:\/\/git@github\.com\/([^/]+)\/([^/]+)$/i.exec(value);
  if (!match) fail('MAPPING_INVALID');
  const owner = match[1]!, repository = match[2]!.replace(/\.git$/i, '');
  if (!gitHubPathPart(owner) || !gitHubPathPart(repository)) fail('MAPPING_INVALID');
  return Object.freeze({ host: 'github.com', owner: owner.toLowerCase(), repository: repository.toLowerCase() });
}

// Host composition supplies an absolute trusted Git executable and a current
// inventory. No path, executable, remote URL or caller proof comes from requests.
export function createGitHubRepositoryResolver(options: {
  registry: Registry; vault: LifecycleVaultBackend; brokerRef: string; lifecycle?: Lifecycle;
  sessions: Parameters<typeof createAccountLifecycle>[3]; provider?: HostGitHubProvider; gitExecutable: string;
  workspaces(): Promise<readonly HostGitHubWorkspace[]>;
  authorize(operation: 'bind' | 'diagnose' | 'use', selection: Readonly<Selection>, accountRef: string | null): Promise<void>;
  now?: () => number; probeTimeoutMs?: number;
}) {
  if (!isAbsolute(options.gitExecutable)) fail('REQUEST_INVALID');
  const { registry, provider } = options, now = options.now ?? Date.now, timeout = options.probeTimeoutMs ?? 15000;
  if (!Number.isSafeInteger(timeout) || timeout < 1 || timeout > 60000) fail('REQUEST_INVALID');
  const lifecycle = options.lifecycle ?? createAccountLifecycle(registry, options.vault, options.brokerRef, options.sessions);
  const run = promisify(execFile);
  function selection(input: unknown, keys: string[]): Selection {
    if (!exact(input, keys) || !ref(input.workspaceRef) || !ref(input.repositoryRef)) fail('REQUEST_INVALID');
    return { workspaceRef: input.workspaceRef, repositoryRef: input.repositoryRef };
  }
  async function authorized(operation: 'bind' | 'diagnose' | 'use', selected: Selection, accountRef: string | null) {
    try { await options.authorize(operation, Object.freeze({ ...selected }), accountRef); } catch { fail('CALLER_DENIED'); }
  }
  async function admitted() {
    if (!provider?.probe) fail('ISOLATION_UNPROVEN');
    try { await provider.assertAdmitted(); } catch { fail('ISOLATION_UNPROVEN'); }
    return provider as HostGitHubProvider & Required<Pick<HostGitHubProvider, 'probe'>>;
  }
  async function canonical(selected: Selection): Promise<CanonicalRepository> {
    const inventory = structuredClone([...(await options.workspaces())]);
    if (!Array.isArray(inventory) || inventory.length > 64 || new Set(inventory.map(item => item.workspaceRef)).size !== inventory.length) fail('MAPPING_AMBIGUOUS');
    const workspaces = await Promise.all(inventory.map(async item => {
      if (!ref(item.workspaceRef) || !isAbsolute(item.root)) fail('MAPPING_INVALID');
      return { ...item, root: await realpath(item.root) };
    }));
    for (let i = 0; i < workspaces.length; i++) for (let j = i + 1; j < workspaces.length; j++)
      if (contains(workspaces[i]!.root, workspaces[j]!.root) || contains(workspaces[j]!.root, workspaces[i]!.root)) fail('MAPPING_AMBIGUOUS');
    const workspace = workspaces.find(item => item.workspaceRef === selected.workspaceRef); if (!workspace) fail('MAPPING_INVALID');
    if (!Array.isArray(workspace.repositories) || workspace.repositories.length > 256 ||
      new Set(workspace.repositories.map(item => item.repositoryRef)).size !== workspace.repositories.length) fail('MAPPING_AMBIGUOUS');
    const repositories = await Promise.all(workspace.repositories.map(async item => {
      if (!ref(item.repositoryRef) || !ref(item.remoteName) || !isAbsolute(item.root)) fail('MAPPING_INVALID');
      const root = await realpath(item.root); if (!contains(workspace.root, root)) fail('MAPPING_INVALID'); return { ...item, root };
    }));
    if (new Set(repositories.map(item => item.root)).size !== repositories.length) fail('MAPPING_AMBIGUOUS');
    const repository = repositories.find(item => item.repositoryRef === selected.repositoryRef); if (!repository) fail('MAPPING_INVALID');
    async function git(args: string[]) {
      try {
        const result = await run(options.gitExecutable, ['--no-optional-locks', '-C', repository!.root, ...args], {
          env: { LANG: 'C', LC_ALL: 'C', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: devNull, GIT_TERMINAL_PROMPT: '0' },
          timeout: 5000, maxBuffer: 32768, encoding: 'utf8' });
        return result.stdout;
      } catch { return fail('MAPPING_INVALID'); }
    }
    function pathRecord(value: string) {
      if (!value.endsWith('\n') || /[\p{Cc}]/u.test(value.slice(0, -1))) fail('MAPPING_INVALID');
      return value.slice(0, -1);
    }
    const top = await realpath(pathRecord(await git(['rev-parse', '--show-toplevel'])));
    if (top !== repository.root) fail('MAPPING_INVALID');
    const commonDirectory = await realpath(pathRecord(await git(['rev-parse', '--path-format=absolute', '--git-common-dir'])));
    const values = await git(['config', '--null', '--no-includes', '--local', '--get-all', 'remote.' + repository.remoteName + '.url']);
    if (!values.endsWith('\0')) fail('MAPPING_INVALID');
    const urls = values.slice(0, -1).split('\0');
    if (urls.length !== 1) fail('MAPPING_AMBIGUOUS');
    return { ...selected, workspaceRoot: workspace.root, repositoryRoot: top, commonDirectory, remoteName: repository.remoteName, remote: parseGitHubRemote(urls[0]!) };
  }
  const same = (left: CanonicalRepository, right: CanonicalRepository) => JSON.stringify(left) === JSON.stringify(right);
  function bindingMatches(binding: GitHubRepositoryBinding, mapped: CanonicalRepository) {
    if (binding.workspaceRoot !== mapped.workspaceRoot || binding.repositoryRoot !== mapped.repositoryRoot ||
      binding.commonDirectory !== mapped.commonDirectory || binding.remoteName !== mapped.remoteName) fail('MAPPING_CHANGED');
  }
  async function currentAccount(accountRef: string): Promise<AccountMetadata> {
    const snapshot = await registry.snapshot(), row = snapshot.accounts.find(item => item.accountRef === accountRef && item.kind === 'github' && item.status === 'active');
    if (!row) fail('ACCOUNT_UNAVAILABLE'); return row;
  }
  async function inspect<T>(selected: Selection, accountRef: string, mapped: CanonicalRepository,
    operation: 'bind' | 'diagnose' | 'use', consume: (row: AccountMetadata, profile: GitHubProfile, diagnostic: GitHubDiagnostic, signal: AbortSignal) => Promise<T>) {
    await authorized(operation, selected, accountRef); const host = await admitted(), row = await currentAccount(accountRef);
    const lease = await lifecycle.lease(accountRef), abort = new AbortController();
    const timer = setTimeout(() => abort.abort(), timeout);
    try {
      if (row.credentialGeneration !== lease.credentialGeneration || row.sessionEpoch !== lease.sessionEpoch) fail('CREDENTIAL_STALE');
      return await lifecycle.withLease(lease, async revoked => {
        const signal = AbortSignal.any([abort.signal, revoked]);
        const value = await host.profile(Object.freeze({ ...row }));
        if (!exact(value, ['accountRef', 'principalRef', 'credentialGeneration', 'sessionEpoch', 'profile']) ||
          value.accountRef !== accountRef || value.principalRef !== row.principalRef || value.credentialGeneration !== row.credentialGeneration ||
          value.sessionEpoch !== row.sessionEpoch || !validGitHubProfile(value.profile)) fail('CREDENTIAL_STALE');
        const profile = structuredClone(value.profile);
        const observed: unknown = await host.probe(Object.freeze({ ...row }), profile, mapped.remote, signal);
        if (!validGitHubDiagnostic(observed)) fail('ACCESS_UNVERIFIED');
        const diagnostic = structuredClone(observed);
        if (diagnostic.identity === 'verified' && diagnostic.actorId !== profile.actorId) fail('PRINCIPAL_MISMATCH');
        if (diagnostic.repositoryRead === 'verified' && (diagnostic.ownerId !== profile.ownerId || !profile.repositoryIds.includes(diagnostic.repositoryId!))) fail('SCOPE_MISMATCH');
        if (!same(mapped, await canonical(selected))) fail('MAPPING_CHANGED');
        await authorized(operation, selected, accountRef); await admitted();
        // Check protected authority again after provider/authorization awaits
        // and before invoking any downstream operation.
        return lifecycle.withLease(lease, async () => {
          if (signal.aborted) fail('ACCESS_UNVERIFIED');
          return consume(row, profile, diagnostic, signal);
        });
      });
    } finally { clearTimeout(timer); lifecycle.releaseLease(lease); }
  }
  async function chosen(selected: Selection, explicit?: string) {
    const mapped = await canonical(selected), state = await registry.gitHubBindings();
    const binding = state.bindings.find(item => item.workspaceRef === selected.workspaceRef && item.repositoryRef === selected.repositoryRef);
    if (!explicit) {
      if (binding) bindingMatches(binding, mapped);
      else if (state.bindings.some(item => item.repositoryRoot === mapped.repositoryRoot)) fail('BINDING_INVALID');
    }
    const accountRef = explicit ?? binding?.accountRef ?? (await registry.snapshot()).defaults.github;
    if (!accountRef) fail('SELECTION_REQUIRED');
    return { mapped, state, binding, accountRef, source: binding || explicit ? 'explicit' as const : 'default' as const };
  }
  function verified(diagnostic: GitHubDiagnostic, binding?: GitHubRepositoryBinding) {
    if (diagnostic.reason !== 'ok' || diagnostic.identity !== 'verified' || diagnostic.repositoryRead !== 'verified' ||
      !diagnostic.ownerId || !diagnostic.repositoryId) fail('ACCESS_UNVERIFIED');
    if (binding && (binding.host !== 'github.com' || binding.ownerId !== diagnostic.ownerId || binding.repositoryId !== diagnostic.repositoryId)) fail('SCOPE_MISMATCH');
  }
  return {
    bind(input: Selection & { accountRef: string }) { return safe(async () => {
      const selected = selection(input, ['workspaceRef', 'repositoryRef', 'accountRef']); if (!ref(input.accountRef)) fail('REQUEST_INVALID');
      const accountRef = input.accountRef; await authorized('bind', selected, accountRef);
      const picked = await chosen(selected, accountRef);
      return inspect(selected, accountRef, picked.mapped, 'bind', async (_row, profile, diagnostic, signal) => {
        verified(diagnostic);
        const check = () => { if (signal.aborted || (profile.expiresAt !== null && profile.expiresAt <= now())) fail('ACCESS_UNVERIFIED'); };
        check();
        const { remote: _remote, ...mapped } = picked.mapped;
        await registry.setGitHubBinding({ ...mapped, accountRef, host: 'github.com', ownerId: diagnostic.ownerId!, repositoryId: diagnostic.repositoryId! }, picked.state.revision, check);
        return { ...selected, accountRef, ownerId: diagnostic.ownerId!, repositoryId: diagnostic.repositoryId! };
      });
    }); },
    diagnose(input: Selection & { accountRef?: string }) { return safe(async () => {
      if (!object(input)) fail('REQUEST_INVALID');
      const selected = selection(input, Object.hasOwn(input, 'accountRef') ? ['workspaceRef', 'repositoryRef', 'accountRef'] : ['workspaceRef', 'repositoryRef']);
      if (Object.hasOwn(input, 'accountRef') && !ref(input.accountRef)) fail('REQUEST_INVALID'); const explicit = input.accountRef;
      await authorized('diagnose', selected, explicit ?? null); const picked = await chosen(selected, explicit);
      return inspect(selected, picked.accountRef, picked.mapped, 'diagnose', async (_row, _profile, diagnostic) => {
        if (diagnostic.reason === 'ok' && picked.binding && !explicit &&
          (picked.binding.ownerId !== diagnostic.ownerId || picked.binding.repositoryId !== diagnostic.repositoryId))
          return { ...diagnostic, repositoryRead: 'unknown' as const, reason: 'repository-mismatch' as const, remediation: 'rebind-repository' as const,
            ownerId: null, repositoryId: null };
        return diagnostic;
      });
    }); },
    withSelection<T>(input: Selection, operation: (selection: Readonly<GitHubResolvedSelection>, signal: AbortSignal) => Promise<T>) { return safe(async () => {
      const selected = selection(input, ['workspaceRef', 'repositoryRef']); await authorized('use', selected, null);
      const picked = await chosen(selected);
      return inspect(selected, picked.accountRef, picked.mapped, 'use', async (row, profile, diagnostic, signal) => {
        verified(diagnostic, picked.binding);
        if (profile.expiresAt !== null && profile.expiresAt <= now()) fail('ACCESS_UNVERIFIED');
        // Detect concurrent binding/default edits; no silent selection switch.
        const again = await chosen(selected);
        if (again.state.revision !== picked.state.revision || again.accountRef !== picked.accountRef || !same(again.mapped, picked.mapped)) fail('BINDING_INVALID');
        const lease = await lifecycle.lease(row.accountRef);
        try {
          if (lease.credentialGeneration !== row.credentialGeneration || lease.sessionEpoch !== row.sessionEpoch) fail('CREDENTIAL_STALE');
          return await lifecycle.withLease(lease, async () => {
            if (signal.aborted || (profile.expiresAt !== null && profile.expiresAt <= now())) fail('ACCESS_UNVERIFIED');
            return operation(Object.freeze({ ...selected, accountRef: row.accountRef, credentialGeneration: row.credentialGeneration,
              sessionEpoch: row.sessionEpoch, host: 'github.com', ownerId: diagnostic.ownerId!, repositoryId: diagnostic.repositoryId!, source: picked.source }), signal);
          });
        } finally { lifecycle.releaseLease(lease); }
      });
    }); },
  };
}
