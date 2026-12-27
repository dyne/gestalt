import { realpath, lstat } from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { AccountStoreError } from './registry.ts';
import type { openPrivateAccountRegistry } from './registry.ts';
import type { createAccountLifecycle } from './lifecycle.ts';
import type { CodexProtocolDirection, CodexThreadOutput, CommandHandler, CommandInvocation, CommandStreams, Environment } from '../contracts.ts';
import { setupPaths } from '../setup/context.ts';

type Registry = Awaited<ReturnType<typeof openPrivateAccountRegistry>>;
type Lifecycle = ReturnType<typeof createAccountLifecycle>;
export type CodexRuntimeBinding = Readonly<{ bindingRef: string; accountRef: string; principalRef: string;
  workspaceRef: string; sessionRef: string; sessionEpoch: number; credentialGeneration: number;
  scopeRevision: number; accountEpochFloor: number }>;
type Context = { workspaceRef: string; sessionRef: string; sourceSessionRef: string | null };
export type CodexRuntimeHost = {
  // Private authenticated host composition; neither context nor admission can
  // come from model fields, environment variables or a repository.
  context(invocation: CommandInvocation, operation: string): Promise<Context>;
  inspect(): Promise<'unconfigured' | 'managed'>;
  readBinding(sessionRef: string): Promise<CodexRuntimeBinding | null>;
  reserveBinding(binding: CodexRuntimeBinding): Promise<CodexRuntimeBinding>;
  assertAdmitted(binding: CodexRuntimeBinding, invocation: CommandInvocation): Promise<void>;
  validateThread(binding: CodexRuntimeBinding, method: string, params: unknown): Promise<void>;
  validateThreadOutput(binding: CodexRuntimeBinding, output: CodexThreadOutput): Promise<void>;
  // Exact trusted policy snapshots/paths/tool schemas/actions, never caller assertions.
  authorizeProtocol?(binding: CodexRuntimeBinding, direction: CodexProtocolDirection, method: string, value: unknown, request?: unknown): Promise<void>;
  settings(): Promise<unknown>;
  prepare(binding: CodexRuntimeBinding, settingsSnapshot: string): Promise<{ executable: string; environment: Environment; close(ownership: 'released' | 'unknown'): Promise<void> }>;
};
export type CodexRuntimeEntry = 'cli' | 'owned-cli' | 'app-server';
export type CodexRuntimeGate = { run(invocation: CommandInvocation, streams: CommandStreams, next: CommandHandler, entry?: CodexRuntimeEntry): Promise<number> };
const ref = (value: unknown): value is string => typeof value === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(value);
function fail(code: string): never { throw new AccountStoreError(code); }
export type RuntimeBindingState = { bindings: Record<string, CodexRuntimeBinding>; revoked: Record<string, true>; used: Record<string, true> };
export type AtomicRuntimeBindingStorage = {
  // Host-protected durable transaction, outside metadata rollback. Failure
  // aborts all writes; missing state is unavailable, never an empty new store.
  atomic<T>(operation: (state: RuntimeBindingState) => T): Promise<T>;
};
function validBinding(value: CodexRuntimeBinding): boolean {
  const keys = ['bindingRef', 'accountRef', 'principalRef', 'workspaceRef', 'sessionRef', 'sessionEpoch',
    'credentialGeneration', 'scopeRevision', 'accountEpochFloor'];
  return !!value && Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key)) &&
    [value.bindingRef, value.accountRef, value.principalRef, value.workspaceRef, value.sessionRef].every(ref) &&
    [value.sessionEpoch, value.credentialGeneration, value.scopeRevision, value.accountEpochFloor].every(n => Number.isSafeInteger(n) && n > 0);
}
export function createRuntimeBindingStore(storage: AtomicRuntimeBindingStorage) {
  const atomic = <T>(operation: (state: RuntimeBindingState) => T) => storage.atomic(state => {
    if (!state || !state.bindings || !state.revoked || !state.used ||
        [state.bindings, state.revoked, state.used].some(Array.isArray) ||
        Object.entries(state.bindings).some(([key, value]) => !validBinding(value) || key !== value.sessionRef || !Object.hasOwn(state.used, value.bindingRef)) ||
        [state.revoked, state.used].some(map => Object.entries(map).some(([key, value]) => !ref(key) || value !== true))) fail('ACCOUNT_UNAVAILABLE');
    return operation(state);
  });
  return {
    readBinding(sessionRef: string) { return atomic(state => {
      if (!ref(sessionRef)) fail('BINDING_INVALID');
      if (Object.hasOwn(state.revoked, sessionRef)) fail('REVOKED');
      return Object.hasOwn(state.bindings, sessionRef) ? structuredClone(state.bindings[sessionRef]!) : null;
    }); },
    reserveBinding(input: CodexRuntimeBinding) { return atomic(state => {
      if (!validBinding(input) || Object.hasOwn(state.revoked, input.sessionRef)) fail('BINDING_INVALID');
      const current = Object.hasOwn(state.bindings, input.sessionRef) ? state.bindings[input.sessionRef] : undefined;
      if (current && Object.keys(input).some(key => key !== 'bindingRef' && current[key as keyof CodexRuntimeBinding] !== input[key as keyof CodexRuntimeBinding]))
        fail('BINDING_INVALID');
      if (!current) {
        if (Object.hasOwn(state.used, input.bindingRef)) fail('BINDING_INVALID');
        Object.defineProperty(state.used, input.bindingRef, { value: true, enumerable: true, writable: true, configurable: true });
        Object.defineProperty(state.bindings, input.sessionRef, { value: structuredClone(input), enumerable: true, writable: true, configurable: true });
      }
      return structuredClone(state.bindings[input.sessionRef]!);
    }); },
    // Trusted host revalidation only, after current principal/lease verification.
    // Never choose a different account or replay work when refreshing a grant.
    renewBinding(previousRef: string, input: CodexRuntimeBinding) { return atomic(state => {
      if (!validBinding(input) || !ref(previousRef) || Object.hasOwn(state.revoked, input.sessionRef)) fail('BINDING_INVALID');
      const current = Object.hasOwn(state.bindings, input.sessionRef) ? state.bindings[input.sessionRef] : undefined;
      if (!current || current.bindingRef !== previousRef || Object.hasOwn(state.used, input.bindingRef) ||
          ['accountRef', 'principalRef', 'workspaceRef', 'sessionRef', 'scopeRevision'].some(key =>
            current[key as keyof CodexRuntimeBinding] !== input[key as keyof CodexRuntimeBinding]) ||
          current.sessionEpoch === Number.MAX_SAFE_INTEGER || input.sessionEpoch !== current.sessionEpoch + 1 ||
          input.credentialGeneration <= current.credentialGeneration || input.accountEpochFloor < current.accountEpochFloor) fail('BINDING_INVALID');
      Object.defineProperty(state.used, input.bindingRef, { value: true, enumerable: true, writable: true, configurable: true });
      state.bindings[input.sessionRef] = structuredClone(input);
      return structuredClone(input);
    }); },
    revoke(sessionRef: string) { return atomic(state => {
      if (!ref(sessionRef)) fail('BINDING_INVALID');
      Object.defineProperty(state.revoked, sessionRef, { value: true, enumerable: true, writable: true, configurable: true });
    }); },
  };
}
const inside = (a: string, b: string) => { const r = path.relative(a, b); return !r || (!path.isAbsolute(r) && r !== '..' && !r.startsWith('..' + path.sep)); };
export function approvedCodexSettings(value: unknown): string {
  if (!value || typeof value !== 'object' || Array.isArray(value)) fail('REQUEST_INVALID');
  const allowed: Record<string, (value: unknown) => boolean> = {
    model: value => typeof value === 'string' && /^[A-Za-z0-9._-]{1,128}$/.test(value),
    model_reasoning_effort: value => typeof value === 'string' && ['minimal', 'low', 'medium', 'high', 'xhigh'].includes(value),
    personality: value => typeof value === 'string' && ['none', 'friendly', 'pragmatic'].includes(value),
    web_search: value => typeof value === 'string' && ['disabled', 'cached', 'live'].includes(value),
  };
  const settings = Object.entries(value);
  if (settings.some(([key, value]) => !Object.hasOwn(allowed, key) || !allowed[key]!(value))) fail('REQUEST_INVALID');
  return settings.map(([key, value]) => key + '=' + JSON.stringify(value) + '\n').join('') +
    'sandbox_mode="workspace-write"\napproval_policy="never"\n';
}

export function codexAccountArguments(argv: readonly string[], canonical = false) {
  if (!canonical && argv[0] === '--') argv = argv.slice(1);
  const args: string[] = []; let selection: string | undefined;
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i]!;
    if (token === '--') { args.push(...argv.slice(i)); break; }
    if (token === '--account' || token.startsWith('--account=')) {
      if (selection !== undefined) fail('SELECTION_INVALID');
      const value = token === '--account' ? argv[++i] : token.slice('--account='.length);
      if (!ref(value)) fail('SELECTION_INVALID');
      selection = value;
    } else args.push(token);
  }
  return { argv: args, selection };
}

export function managedCodexCommand(argv: readonly string[], entry: CodexRuntimeEntry = 'cli') {
  const args = [...argv];
  const nativePrefix = entry === 'app-server' ? args.shift() : undefined;
  if (entry === 'app-server' && (!nativePrefix || !path.isAbsolute(nativePrefix))) fail('OPERATION_DENIED');
  let command = entry === 'app-server' ? 'app-server' : '', operation = command || 'interactive', operands = 0;
  for (let i = 0; i < args.length; i++) {
    const token = args[i]!;
    if (token === '--') {
      if (command === 'app-server' && i + 1 < args.length) fail('OPERATION_DENIED');
      break; // Everything after this separator is literal, never a command.
    }
    if (token.startsWith('-')) {
      const equals = token.indexOf('='), key = equals > 0 ? token.slice(0, equals) : token;
      if (['--help', '-h', '--version', '-V', '--no-alt-screen', '--strict-config'].includes(key) && equals < 0) continue;
      if (['--model', '-m'].includes(key)) {
        const value = equals > 0 ? token.slice(equals + 1) : args[++i];
        if (!value || !/^[A-Za-z0-9._-]{1,128}$/.test(value)) fail('REQUEST_INVALID');
        continue;
      }
      if (command === 'app-server' && key === '--listen') {
        const value = equals > 0 ? token.slice(equals + 1) : args[++i];
        if (value !== 'stdio://') fail('ISOLATION_UNPROVEN');
        continue;
      }
      if ((command === 'app-server' && token === '--stdio') || (['exec', 'e'].includes(command) && token === '--json')) continue;
      fail('ISOLATION_UNPROVEN');
    }
    if (!command) {
      if (!['exec', 'e', 'review', 'resume', 'fork', 'app-server'].includes(token)) fail('OPERATION_DENIED');
      command = token; operation = token === 'e' ? 'exec' : token;
    } else {
      if (command === 'app-server') fail('OPERATION_DENIED');
      if (['exec', 'e'].includes(command) && operands === 0 && ['resume', 'fork'].includes(token)) operation = token;
      operands++;
    }
  }
  if (command === 'app-server' && entry !== 'app-server' && args[0] !== 'app-server') fail('OPERATION_DENIED');
  return { argv: args, nativePrefix, operation };
}

// This marker is a deny-only installation fence. It cannot grant managed use,
// locate credentials or substitute for native protected installation inspection.
export async function assertLegacyCodexInstallation(environment: Environment, argv: readonly string[], gestaltHome: string, canonical = false) {
  const request = codexAccountArguments(argv, canonical);
  if (request.selection !== undefined || Object.keys(environment).some(key => /^GESTALT_(?:CODEX_ACCOUNT|ACCOUNT_BINDING|MANAGED_ACCOUNT)/i.test(key)))
    fail('MANAGED_UNSUPPORTED');
  try { await lstat(path.join(gestaltHome, 'account-management', 'configured')); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
    fail('ACCOUNT_UNAVAILABLE');
  }
  fail('DOWNGRADE_DENIED');
}

const activeHomes = new Set<string>();
export function createCodexRuntimeGate(registry: Registry, lifecycle: Lifecycle, host: CodexRuntimeHost): CodexRuntimeGate {
  return { async run(invocation, streams, next, entry = 'cli') {
    const request = codexAccountArguments(invocation.argv, entry === 'owned-cli');
    const state = await host.inspect();
    if (state === 'unconfigured') {
      if (request.selection !== undefined) fail('MANAGED_UNSUPPORTED');
      return next({ ...invocation, argv: request.argv }, streams);
    }
    if (state !== 'managed') fail('ACCOUNT_UNAVAILABLE');
    const parsed = managedCodexCommand(request.argv, entry);
    const context = await host.context({ ...invocation, argv: request.argv }, parsed.operation);
    if (![context.workspaceRef, context.sessionRef].every(ref) || !(context.sourceSessionRef === null || ref(context.sourceSessionRef))) fail('SESSION_STALE');
    const resume = parsed.operation === 'resume' || parsed.operation === 'fork';
    if (resume && context.sourceSessionRef === null) fail('SESSION_STALE');
    const snapshot = await registry.snapshot();
    let binding = await host.readBinding(context.sourceSessionRef ?? context.sessionRef);
    if (binding) {
      if (binding.workspaceRef !== context.workspaceRef || (request.selection !== undefined && request.selection !== binding.accountRef)) fail('BINDING_INVALID');
    } else {
      if (resume || context.sourceSessionRef !== null) fail('SESSION_STALE');
      const selected = request.selection ?? snapshot.defaults.codex;
      if (!selected) fail('ACCOUNT_REQUIRED');
      const account = snapshot.accounts.find(row => row.accountRef === selected && row.kind === 'codex' && row.status === 'active');
      if (!account) fail('ACCOUNT_UNAVAILABLE');
      binding = Object.freeze({ bindingRef: randomUUID(), accountRef: account.accountRef, principalRef: account.principalRef,
        workspaceRef: context.workspaceRef, sessionRef: context.sessionRef, sessionEpoch: 1, scopeRevision: 1,
        accountEpochFloor: account.sessionEpoch, credentialGeneration: account.credentialGeneration });
      binding = await host.reserveBinding(binding);
    }
    const pinned = binding;
    if (!validBinding(pinned) || (request.selection !== undefined && request.selection !== pinned.accountRef) ||
        pinned.workspaceRef !== context.workspaceRef || pinned.sessionRef !== (context.sourceSessionRef ?? context.sessionRef)) fail('BINDING_INVALID');
    const account = snapshot.accounts.find(row => row.accountRef === pinned.accountRef && row.kind === 'codex' && row.status === 'active');
    if (!account || account.principalRef !== binding.principalRef || account.credentialGeneration !== binding.credentialGeneration ||
        account.sessionEpoch !== binding.accountEpochFloor) fail('CREDENTIAL_STALE');
    const source = context.sourceSessionRef ? Object.freeze({ ...pinned }) : null;
    if (context.sourceSessionRef && context.sourceSessionRef !== context.sessionRef) {
      binding = await host.reserveBinding(Object.freeze({ ...binding, bindingRef: randomUUID(), sessionRef: context.sessionRef }));
      if (binding.accountRef !== account.accountRef || binding.principalRef !== account.principalRef ||
          binding.workspaceRef !== context.workspaceRef || binding.sessionRef !== context.sessionRef ||
          binding.credentialGeneration !== account.credentialGeneration || binding.accountEpochFloor !== account.sessionEpoch) fail('BINDING_INVALID');
    }
    const selected = Object.freeze({ ...binding });
    async function validateBindings() {
      for (const expected of source ? [selected, source] : [selected]) {
        const current = await host.readBinding(expected.sessionRef);
        if (!current || !validBinding(current) || Object.keys(expected).some(key =>
          current[key as keyof CodexRuntimeBinding] !== expected[key as keyof CodexRuntimeBinding])) fail('BINDING_INVALID');
      }
    }
    const lease = await lifecycle.lease(selected.accountRef);
    let prepared: Awaited<ReturnType<CodexRuntimeHost['prepare']>> | undefined;
    const claimed: string[] = [];
    let ownership: 'released' | 'unknown' = 'released';
    try {
      if (lease.principalRef !== selected.principalRef || lease.credentialGeneration !== selected.credentialGeneration ||
          lease.sessionEpoch !== selected.accountEpochFloor) fail('CREDENTIAL_STALE');
      return await lifecycle.withLease(lease, async accountSignal => {
        await host.assertAdmitted(selected, invocation);
        prepared = await host.prepare(selected, approvedCodexSettings(await host.settings()));
        if (!prepared.executable || !path.isAbsolute(prepared.executable)) fail('ISOLATION_UNPROVEN');
        const executable = await realpath(prepared.executable), binary = await lstat(executable);
        if (!binary.isFile() || (process.platform !== 'win32' && (binary.mode & 0o111) === 0)) fail('ISOLATION_UNPROVEN');
        if (parsed.nativePrefix && await realpath(parsed.nativePrefix) !== executable) fail('OPERATION_DENIED');
        const environment: Record<string, string | undefined> = Object.fromEntries(Object.entries(prepared.environment)
          .filter(([key]) => /^(?:HOME|USERPROFILE|CODEX_HOME|GESTALT_HOME|PATH|XDG_(?:CONFIG|DATA|CACHE|STATE|RUNTIME)_HOME|XDG_RUNTIME_DIR|TMPDIR|TMP|TEMP|SystemRoot|WINDIR|COMSPEC|TERM|LANG|LC_[A-Z_]+)$/.test(key)));
        for (const key of Object.keys(invocation.environment))
          if (/^(?:TERM|LANG|LC_[A-Z_]+|GIT_AUTHOR_(?:NAME|EMAIL|DATE)|GIT_COMMITTER_(?:NAME|EMAIL|DATE))$/.test(key))
            environment[key] = invocation.environment[key];
        for (const key of Object.keys(environment)) if (/^(?:NODE_OPTIONS|NODE_PATH|OPENAI_|CODEX_(?:API|AUTH|ACCESS)|GESTALT_(?:CODEX_ACCOUNT|ACCOUNT_BINDING|MANAGED_ACCOUNT))/i.test(key)) delete environment[key];
        environment.TMP = environment.TEMP = environment.TMPDIR;
        const paths = await setupPaths(invocation.environment);
        if (!environment.PATH) fail('ISOLATION_UNPROVEN');
        const privateHomes = ['HOME', 'CODEX_HOME', 'XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'XDG_CACHE_HOME', 'XDG_STATE_HOME', 'XDG_RUNTIME_DIR', 'TMPDIR'].map(key => environment[key]);
        if (privateHomes.some(value => !value || !path.isAbsolute(value))) fail('ISOLATION_UNPROVEN');
        const canonical = await Promise.all(privateHomes.map(value => realpath(value!)));
        if (canonical.some(location => inside(location, executable)) || inside(invocation.cwd, executable)) fail('ISOLATION_UNPROVEN');
        for (const location of canonical)
          for (const forbidden of [paths.codexHome, paths.gestaltHome, invocation.cwd])
            if (inside(forbidden, location) || inside(location, forbidden)) fail('ISOLATION_UNPROVEN');
        if ([...activeHomes].some(active => canonical.some(location => inside(active, location) || inside(location, active)))) fail('ISOLATION_UNPROVEN');
        canonical.forEach(location => { activeHomes.add(location); claimed.push(location); });
        // All helpers, discovery and the final child receive this same pinned
        // environment and abort source; the native host enforces secret/IPC
        // isolation and current protected floors at every actual dispatch.
        await host.assertAdmitted(selected, invocation);
        await validateBindings();
        await lifecycle.withLease(lease, async () => {});
        if (accountSignal.aborted) fail('REVOKED');
        const revalidate = async () => {
          try {
            await validateBindings();
            await lifecycle.withLease(lease, async () => {});
            await host.assertAdmitted(selected, invocation);
            await validateBindings();
            if (accountSignal.aborted) fail('REVOKED');
          } catch (error) {
            const safe = new Set(['BINDING_INVALID', 'CREDENTIAL_STALE', 'REVOKED', 'VAULT_UNAVAILABLE', 'ISOLATION_UNPROVEN']);
            fail(error instanceof AccountStoreError && safe.has(error.code) ? error.code : 'ISOLATION_UNPROVEN');
          }
        };
        const accountSession = Object.freeze({ nativeExecutable: executable, retainUnknown: () => { ownership = 'unknown'; },
          validateResult: revalidate, authorizeProtocol: async (direction: CodexProtocolDirection, method: string, value: unknown, request?: unknown) => {
            await revalidate();
            if (!host.authorizeProtocol) fail('OPERATION_DENIED');
            await host.authorizeProtocol(selected, direction, method, structuredClone(value), request === undefined ? undefined : structuredClone(request));
            await revalidate();
          }, validateOutput: async (output: CodexThreadOutput) => {
            await revalidate();
            await host.validateThreadOutput(selected, Object.freeze({ ...output }));
            await revalidate();
          }, validateRequest: async (method: string, params: unknown) => {
            await lifecycle.withLease(lease, async () => {
              await revalidate();
              if (/^(?:thread|turn)\//.test(method) && method !== 'thread/list') await host.validateThread(selected, method, params);
              await revalidate();
            });
          } });
        const status = await next({ ...invocation, argv: entry === 'app-server' ? [executable, ...parsed.argv] : parsed.argv, environment, accountSignal, accountSession }, streams);
        await validateBindings();
        return status;
      });
    } finally {
      let cleanupFailed = false;
      try { await prepared?.close(ownership); }
      catch { ownership = 'unknown'; cleanupFailed = true; }
      if (ownership === 'released') claimed.forEach(location => activeHomes.delete(location));
      lifecycle.releaseLease(lease);
      if (cleanupFailed) fail('OUTCOME_UNKNOWN');
    }
  } };
}

export function accountRuntimeHandler(next: CommandHandler, gate?: CodexRuntimeGate, entry: CodexRuntimeEntry = 'cli'): CommandHandler {
  return async (invocation, streams) => {
    try {
      if (gate) return await gate.run(invocation, streams, next, entry);
      const paths = await setupPaths(invocation.environment);
      await assertLegacyCodexInstallation(invocation.environment, invocation.argv, paths.gestaltHome, entry === 'owned-cli');
      return await next({ ...invocation, argv: codexAccountArguments(invocation.argv, entry === 'owned-cli').argv }, streams);
    } catch (error) {
      const allowed = new Set(['SELECTION_INVALID', 'MANAGED_UNSUPPORTED', 'DOWNGRADE_DENIED', 'ACCOUNT_UNAVAILABLE',
        'ACCOUNT_REQUIRED', 'BINDING_INVALID', 'SESSION_STALE', 'CREDENTIAL_STALE', 'ISOLATION_UNPROVEN', 'REVOKED', 'VAULT_UNAVAILABLE', 'OPERATION_DENIED', 'REQUEST_INVALID', 'OUTCOME_UNKNOWN']);
      const code = error instanceof AccountStoreError && allowed.has(error.code) ? error.code : 'ACCOUNT_UNAVAILABLE';
      await streams.stderr(Buffer.from('gestalt: ' + code + '\n'));
      return 1;
    }
  };
}
