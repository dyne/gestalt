// Executable requirements model only. No transport, credentials, native
// isolation, installed capability discovery or provider calls are implemented.
const fail = code => ({ code });
const record = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const exact = (value, required, optional = []) => record(value) &&
  required.every(key => Object.hasOwn(value, key)) &&
  Object.keys(value).every(key => [...required, ...optional].includes(key));
const ref = value => typeof value === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(value);
const positive = value => Number.isSafeInteger(value) && value > 0;
const unique = (values, predicate, nonempty = false) => Array.isArray(values) &&
  (!nonempty || values.length > 0) && values.length <= 64 &&
  values.every(predicate) && new Set(values).size === values.length;
const capability = value => typeof value === 'string' && /^[a-z][a-z0-9-]{0,63}$/.test(value);
const bindingFields = ['bindingRef', 'accountRef', 'principalRef', 'workspaceRef', 'sessionRef',
  'sessionEpoch', 'credentialGeneration', 'scopeRevision'];
const validBinding = value => exact(value, bindingFields) &&
  bindingFields.slice(0, 5).every(key => ref(value[key])) &&
  bindingFields.slice(5).every(key => positive(value[key]));
const canonical = value => JSON.stringify(record(value)
  ? Object.fromEntries(Object.keys(value).sort().map(key => [key, JSON.parse(canonical(value[key]))]))
  : Array.isArray(value) ? value.map(item => JSON.parse(canonical(item))) : value);

export function negotiate(hello, host) {
  if (!exact(hello, ['api', 'versions', 'requiredCapabilities', 'optionalCapabilities']) ||
    hello.api !== 'account-host' || !unique(hello.versions, positive, true) ||
    !unique(hello.requiredCapabilities, capability) || !unique(hello.optionalCapabilities, capability))
    return fail('REQUEST_INVALID');
  if (!host.interfaceAvailable) return fail('MANAGED_UNSUPPORTED');
  const version = hello.versions.filter(value => host.versions.includes(value)).sort((a, b) => b - a)[0];
  if (!version) return fail('VERSION_UNSUPPORTED');
  const required = [...new Set(['binding-v1', ...hello.requiredCapabilities])];
  if (required.some(value => !host.capabilities.includes(value))) return fail('CAPABILITY_UNSUPPORTED');
  return { version, capabilities: [...new Set([...required,
    ...hello.optionalCapabilities.filter(value => host.capabilities.includes(value))])].sort(),
  installationRef: host.installationRef, runtimeRef: host.runtimeRef };
}

export function selectAtCreation(request, installation, accounts) {
  if (!exact(request, [], ['selection', 'managedRequired'])) return fail('REQUEST_INVALID');
  if (Object.hasOwn(request, 'managedRequired') && typeof request.managedRequired !== 'boolean')
    return fail('REQUEST_INVALID');
  const explicit = Object.hasOwn(request, 'selection');
  if (explicit && (!exact(request.selection, ['accountRef']) || !ref(request.selection.accountRef)))
    return fail('SELECTION_INVALID');
  if (installation.state === 'unavailable') return fail('VAULT_UNAVAILABLE');
  if (installation.state === 'unconfigured') {
    if (installation.managedMarker || request.managedRequired === true) return fail('DOWNGRADE_DENIED');
    return explicit ? fail('ACCOUNT_UNAVAILABLE') : { mode: 'legacy' };
  }
  if (installation.state !== 'managed') return fail('DOWNGRADE_DENIED');
  if (!installation.interfaceAvailable) return fail('MANAGED_UNSUPPORTED');
  const accountRef = explicit ? request.selection.accountRef : installation.defaultAccountRef;
  if (!accountRef) return fail('ACCOUNT_REQUIRED');
  const account = accounts.find(item => item.accountRef === accountRef);
  if (!account || !account.active || !account.authorized || account.kind !== installation.requiredKind)
    return fail('ACCOUNT_UNAVAILABLE');
  return { mode: 'managed', accountRef, principalRef: account.principalRef };
}

export function restoreSession(session, installation) {
  if (!record(session) || !['legacy', 'managed'].includes(session.mode) ||
    !exact(session, session.mode === 'legacy' ? ['mode'] : ['mode', 'binding'])) return fail('REQUEST_INVALID');
  if (session.mode === 'legacy') {
    return installation.state === 'unconfigured' && !installation.managedMarker
      ? { mode: 'legacy' } : fail('DOWNGRADE_DENIED');
  }
  if (!installation.interfaceAvailable) return fail('MANAGED_UNSUPPORTED');
  if (installation.state !== 'managed' || !validBinding(session.binding)) return fail('DOWNGRADE_DENIED');
  // Default account is intentionally not an input to pinned restoration.
  return { mode: 'managed', binding: structuredClone(session.binding) };
}

export function authorize(message, channel, host, negotiated) {
  if (Buffer.byteLength(JSON.stringify(message), 'utf8') > 64 * 1024) return fail('REQUEST_INVALID');
  if (!exact(message, ['version', 'api', 'requestId', 'method', 'params']) ||
    !positive(message.version) || !ref(message.requestId) || typeof message.method !== 'string' ||
    !['runtime', 'management'].includes(message.api)) return fail('REQUEST_INVALID');
  if (!negotiated || negotiated.code || !host.interfaceAvailable ||
    negotiated.installationRef !== host.installationRef || negotiated.runtimeRef !== host.runtimeRef)
    return fail('MANAGED_UNSUPPORTED');
  if (message.version !== negotiated.version || !host.versions.includes(negotiated.version))
    return fail('VERSION_UNSUPPORTED');
  if (message.api !== channel.role) return fail('CALLER_DENIED');
  const methods = {
    'management:account.rename': 'account-management-v1',
    'runtime:binding.validate': 'binding-v1',
    'runtime:github.invoke': 'github-scoped-v1',
  };
  const required = methods[message.api + ':' + message.method];
  if (!required || !negotiated.capabilities.includes(required) || !host.capabilities.includes(required) ||
    !host.capabilities.includes('binding-v1')) return fail('CAPABILITY_UNSUPPORTED');
  if (message.api === 'management') {
    if (!exact(message.params, ['accountRef', 'label']) || !ref(message.params.accountRef) ||
      typeof message.params.label !== 'string' || [...message.params.label].length < 1 ||
      [...message.params.label].length > 128 || /[\p{Cc}]/u.test(message.params.label)) return fail('REQUEST_INVALID');
    if (!channel.current || channel.installationRef !== host.installationRef ||
      !host.managementCallers.includes(channel.callerRef) || !channel.recentlyVerified)
      return fail('CALLER_DENIED');
    return message.params.accountRef === host.account.accountRef ? { code: 'ALLOW_MODEL_ONLY' } : fail('ACCOUNT_UNAVAILABLE');
  }
  const bindingOnly = message.method === 'binding.validate';
  if (!exact(message.params, bindingOnly ? ['binding'] : ['binding', 'operation', 'resource']) ||
    !validBinding(message.params.binding)) return fail('REQUEST_INVALID');
  if (!bindingOnly && (!exact(message.params.resource, ['repositoryRef', 'targetRef']) ||
    !ref(message.params.resource.repositoryRef) || !ref(message.params.resource.targetRef) ||
    typeof message.params.operation !== 'string')) return fail('REQUEST_INVALID');
  const binding = message.params.binding;
  if (![host.minimumGeneration, host.minimumEpoch, host.account.credentialGeneration,
    host.session.sessionEpoch, host.scopeRevision].every(positive)) return fail('VAULT_UNAVAILABLE');
  if (channel.installationRef !== host.installationRef || channel.callerRef !== host.grant.callerRef ||
    channel.sessionRef !== binding.sessionRef || binding.accountRef !== host.account.accountRef ||
    bindingFields.some(key => binding[key] !== host.grant.binding[key])) return fail('BINDING_INVALID');
  if (!host.grant.active || !host.account.active ||
    binding.credentialGeneration < host.minimumGeneration || binding.sessionEpoch < host.minimumEpoch)
    return fail('REVOKED');
  if (!channel.current || !host.session.current || binding.sessionEpoch !== host.session.sessionEpoch)
    return fail('SESSION_STALE');
  if (binding.credentialGeneration !== host.account.credentialGeneration) return fail('CREDENTIAL_STALE');
  if (binding.principalRef !== host.account.principalRef || binding.principalRef !== host.livePrincipalRef)
    return fail('PRINCIPAL_MISMATCH');
  if (!host.workspace.current || binding.workspaceRef !== host.workspace.workspaceRef) return fail('WORKSPACE_CHANGED');
  if (binding.scopeRevision !== host.scopeRevision) return fail('SCOPE_CHANGED');
  if (!bindingOnly) {
    const operation = host.operations.find(item => item.name === message.params.operation &&
      item.repositoryRef === message.params.resource.repositoryRef && item.targetRef === message.params.resource.targetRef);
    const consent = host.writeConsents?.find(item => item.active === true &&
      item.callerRef === channel.callerRef && item.bindingRef === binding.bindingRef &&
      item.requestId === message.requestId && item.sessionEpoch === binding.sessionEpoch &&
      item.credentialGeneration === binding.credentialGeneration && item.scopeRevision === binding.scopeRevision &&
      item.operation === message.params.operation && item.repositoryRef === message.params.resource.repositoryRef &&
      item.targetRef === message.params.resource.targetRef);
    if (!operation || operation.kind !== host.account.kind || (operation.write && !consent))
      return fail('OPERATION_DENIED');
  }
  if (!host.vaultAvailable) return fail('VAULT_UNAVAILABLE');
  if (['filesystem', 'process', 'vault', 'ipc', 'tools'].some(proof => host.isolation[proof] !== true))
    return fail('ISOLATION_UNPROVEN');
  const replay = host.replays.find(item => item.callerRef === channel.callerRef && item.requestId === message.requestId);
  if (replay) {
    if (replay.signature !== canonical({ api: message.api, method: message.method, params: message.params }))
      return fail('REQUEST_CONFLICT');
    return replay.state === 'completed' ? { code: 'RECORDED_OUTCOME', outcome: replay.outcome } : fail('OUTCOME_UNKNOWN');
  }
  return { code: 'ALLOW_MODEL_ONLY' };
}

export function recordedRequest(message, channel, state, outcome = 'synthetic-success') {
  return { callerRef: channel.callerRef, requestId: message.requestId,
    signature: canonical({ api: message.api, method: message.method, params: message.params }), state, outcome };
}

export function revoke(host) {
  const counters = [host.account.credentialGeneration, host.session.sessionEpoch,
    host.minimumGeneration, host.minimumEpoch];
  if (!counters.every(positive)) return fail('VAULT_UNAVAILABLE');
  if (counters.some(value => value === Number.MAX_SAFE_INTEGER)) return fail('STATE_EXHAUSTED');
  const next = structuredClone(host);
  next.grant.active = false;
  next.account.active = false;
  next.account.credentialGeneration = Math.max(host.account.credentialGeneration, host.minimumGeneration) + 1;
  next.session.sessionEpoch = Math.max(host.session.sessionEpoch, host.minimumEpoch) + 1;
  next.minimumGeneration = next.account.credentialGeneration;
  next.minimumEpoch = next.session.sessionEpoch;
  return next;
}

export function errorEnvelope(code, requestId) {
  const recoveries = {
    REQUEST_INVALID: 'correct-request', SELECTION_INVALID: 'correct-request', REQUEST_CONFLICT: 'correct-request',
    VERSION_UNSUPPORTED: 'upgrade', CAPABILITY_UNSUPPORTED: 'upgrade', MANAGED_UNSUPPORTED: 'upgrade',
    DOWNGRADE_DENIED: 'revalidate', BINDING_INVALID: 'revalidate', CALLER_DENIED: 'revalidate', SESSION_STALE: 'revalidate',
    ACCOUNT_REQUIRED: 'manage-account', ACCOUNT_UNAVAILABLE: 'manage-account',
    CREDENTIAL_STALE: 'reauthenticate', PRINCIPAL_MISMATCH: 'reauthenticate', REVOKED: 'reauthenticate',
    WORKSPACE_CHANGED: 'review-scope', SCOPE_CHANGED: 'review-scope', OPERATION_DENIED: 'review-scope',
    VAULT_UNAVAILABLE: 'wait-for-vault', ISOLATION_UNPROVEN: 'supported-profile',
    OUTCOME_UNKNOWN: 'reconcile-operation', STATE_EXHAUSTED: 'revalidate',
  };
  const safeCode = Object.hasOwn(recoveries, code) ? code : 'REQUEST_INVALID';
  return { ...(ref(requestId) ? { requestId } : {}), code: safeCode,
    recovery: recoveries[safeCode], retryable: safeCode === 'VAULT_UNAVAILABLE' };
}
