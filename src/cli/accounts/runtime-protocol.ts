import { boundedJson, record, identifier, scopedMethods, validateExtensionRequest } from './runtime-extensions.ts';
import type { CodexThreadOutput } from '../contracts.ts';
import { AccountStoreError } from './registry.ts';

const object = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);
const ref = (value: unknown): value is string => typeof value === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(value);
const text = (value: unknown, maximum = 4096) => typeof value === 'string' && value.length <= maximum && !/[\p{Cc}]/u.test(value);
function deny(): never { throw new AccountStoreError('OPERATION_DENIED'); }
function fields(params: unknown, keys: string[]) {
  const value = params === undefined ? {} : params;
  if (!object(value) || Object.keys(value).some(key => !keys.includes(key))) deny();
  return value;
}

// A deliberately bounded runtime protocol, separate from host management.
// Unknown methods and future fields require explicit reviewed support.
export function validateManagedCodexRequest(method: string, params: unknown, cwd: string): void {
  if (validateExtensionRequest(method, params, cwd)) return;
  let value: Record<string, unknown>;
  if (['initialized', 'ping'].includes(method)) { fields(params, []); return; }
  if (method === 'initialize') {
    value = fields(params, ['clientInfo', 'capabilities']);
    const client = fields(value.clientInfo, ['name', 'version', 'title']);
    if (!text(client.name, 128) || !text(client.version, 128) || (client.title !== undefined && !text(client.title, 128))) deny();
    const capabilities = fields(value.capabilities ?? {}, ['experimentalApi']);
    if (capabilities.experimentalApi !== undefined && typeof capabilities.experimentalApi !== 'boolean') deny();
    return;
  }
  if (method === 'config/read') {
    value = fields(params, ['cwd', 'includeLayers']);
    if ((value.cwd !== undefined && value.cwd !== cwd) || (value.includeLayers !== undefined && typeof value.includeLayers !== 'boolean')) deny();
    return;
  }
  if (method === 'model/list') {
    value = fields(params, ['cursor', 'limit']);
    if (value.cursor !== undefined && value.cursor !== null && !text(value.cursor)) deny();
    if (value.limit !== undefined && (!Number.isSafeInteger(value.limit) || Number(value.limit) < 1 || Number(value.limit) > 100)) deny();
    return;
  }
  if (method === 'skills/list') {
    value = fields(params, ['cwds', 'forceReload']);
    if (value.cwds !== undefined && (!Array.isArray(value.cwds) || value.cwds.length !== 1 || value.cwds[0] !== cwd)) deny();
    if (value.forceReload !== undefined && typeof value.forceReload !== 'boolean') deny();
    return;
  }
  if (['thread/start', 'thread/resume', 'thread/fork'].includes(method)) {
    value = fields(params, ['threadId', 'cwd', 'model', 'approvalPolicy', 'sandbox']);
    if (method === 'thread/start' ? value.threadId !== undefined : !ref(value.threadId)) deny();
    if (value.cwd !== undefined && value.cwd !== cwd) deny();
    if (value.model !== undefined && (typeof value.model !== 'string' || !/^[A-Za-z0-9._-]{1,128}$/.test(value.model))) deny();
    if (value.approvalPolicy !== undefined && value.approvalPolicy !== 'never') deny();
    if (value.sandbox !== undefined && value.sandbox !== 'workspace-write') deny();
    return;
  }
  if (method === 'thread/read') {
    value = fields(params, ['threadId', 'includeTurns']);
    if (!ref(value.threadId) || (value.includeTurns !== undefined && typeof value.includeTurns !== 'boolean')) deny();
    return;
  }
  if (method === 'turn/interrupt') {
    value = fields(params, ['threadId', 'turnId']);
    if (!ref(value.threadId) || !ref(value.turnId)) deny();
    return;
  }
  if (method === 'turn/start') {
    value = fields(params, ['threadId', 'input', 'cwd', 'model']);
    if (!ref(value.threadId) || (value.cwd !== undefined && value.cwd !== cwd)) deny();
    if (value.model !== undefined && (typeof value.model !== 'string' || !/^[A-Za-z0-9._-]{1,128}$/.test(value.model))) deny();
    if (!Array.isArray(value.input) || value.input.length > 128) deny();
    for (const item of value.input) {
      const input = fields(item, ['type', 'text']);
      if (input.type !== 'text' || typeof input.text !== 'string') deny();
    }
    return;
  }
  deny();
}

export function managedConfigResult(value: unknown) {
  const config = object(value) && object(value.config) ? value.config : {};
  if (config.approval_policy !== 'never' || config.sandbox_mode !== 'workspace-write')
    throw new AccountStoreError('ISOLATION_UNPROVEN');
  // A workspace-write label alone does not bound additional native grants.
  // Named/new permission profiles require separate reviewed support.
  const writes = config.sandbox_workspace_write;
  if ((writes !== undefined && (!object(writes) || Object.keys(writes).some(key =>
      !['writable_roots', 'network_access', 'exclude_tmpdir_env_var', 'exclude_slash_tmp'].includes(key)) ||
      (writes.writable_roots !== undefined && (!Array.isArray(writes.writable_roots) || writes.writable_roots.length !== 0)) ||
      Object.entries(writes).some(([key, value]) => key !== 'writable_roots' && typeof value !== 'boolean'))) ||
      config.permissions != null || config.default_permissions != null)
    throw new AccountStoreError('ISOLATION_UNPROVEN');
  const publicConfig: Record<string, unknown> = { approval_policy: config.approval_policy, sandbox_mode: config.sandbox_mode };
  if (typeof config.model === 'string' && /^[A-Za-z0-9._-]{1,128}$/.test(config.model)) publicConfig.model = config.model;
  if (typeof config.model_reasoning_effort === 'string' && ['minimal', 'low', 'medium', 'high', 'xhigh'].includes(config.model_reasoning_effort))
    publicConfig.model_reasoning_effort = config.model_reasoning_effort;
  return { config: publicConfig };
}


export const managedProtocolId = (value: unknown) => typeof value === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(value) ||
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
export type ManagedCodexCall = { method: string; params: unknown };
const notifications = new Set(['thread/started', 'thread/status/changed', 'thread/name/updated', 'thread/archived',
  'thread/unarchived', 'thread/closed', 'thread/tokenUsage/updated', 'turn/started', 'turn/completed', 'turn/diff/updated',
  'turn/plan/updated', 'item/started', 'item/completed', 'item/agentMessage/delta', 'item/plan/delta',
  'thread/settings/updated', 'serverRequest/resolved', 'item/commandExecution/outputDelta', 'item/fileChange/outputDelta', 'item/commandExecution/terminalInteraction', 'item/mcpToolCall/progress',
  'item/reasoning/textDelta', 'item/reasoning/summaryTextDelta', 'item/reasoning/summaryPartAdded']);

// Native output is untrusted until both its request correlation and the host's
// protected thread association agree. New/fork IDs require affirmative host
// association; a native process or echoed request is not that authority.
export function managedCodexOutput(method: string, value: unknown, call?: ManagedCodexCall):
  { value: unknown; association: CodexThreadOutput | null } {
  if (!object(value)) deny();
  if (call && !/^(?:thread|turn)\//.test(method)) {
    if (method === 'config/read') return { value: managedConfigResult(value), association: null };
    if (method === 'initialize') {
      if (!text(value.userAgent, 1024)) deny();
      const safe: Record<string, unknown> = { userAgent: value.userAgent };
      for (const key of ['platformFamily', 'platformOs']) if (text(value[key], 128)) safe[key] = value[key];
      return { value: safe, association: null };
    }
    if (method === 'ping') return { value: {}, association: null };
    if (method === 'model/list') {
      if (!Array.isArray(value.data) || value.data.length > 1000) deny();
      const data = value.data.map(model => {
        if (!object(model) || !text(model.id, 128)) deny();
        const safe: Record<string, unknown> = { id: model.id };
        for (const key of ['model', 'displayName', 'description', 'defaultReasoningEffort'])
          if (text(model[key], 4096)) safe[key] = model[key];
        for (const key of ['hidden', 'isDefault', 'supportsPersonality']) if (typeof model[key] === 'boolean') safe[key] = model[key];
        if (model.supportedReasoningEfforts !== undefined) {
          if (!Array.isArray(model.supportedReasoningEfforts) || model.supportedReasoningEfforts.length > 32) deny();
          safe.supportedReasoningEfforts = model.supportedReasoningEfforts.map(e => {
            const effort = fields(e,['reasoningEffort','description']);
            if (typeof effort.reasoningEffort !== 'string' || !/^[A-Za-z][A-Za-z0-9_-]{0,63}$/.test(effort.reasoningEffort)) deny();
            return { reasoningEffort: effort.reasoningEffort, ...(text(effort.description) ? { description: effort.description } : {}) };
          });
        }
        return safe;
      });
      return { value: { data, nextCursor: text(value.nextCursor) ? value.nextCursor : null }, association: null };
    }
    if (method === 'skills/list') {
      if (!Array.isArray(value.data) || value.data.length > 100) deny();
      const data = value.data.map(group => {
        if (!object(group) || !text(group.cwd) || !Array.isArray(group.skills) || group.skills.length > 10000) deny();
        return { cwd: group.cwd, skills: group.skills.map(skill => {
          if (!object(skill) || !text(skill.name, 128) || !text(skill.path)) deny();
          return { name: skill.name, path: skill.path, description: text(skill.description) ? skill.description : '', enabled: skill.enabled !== false };
        }), errors: Array.isArray(group.errors) ? group.errors.slice(0,100).map(() => ({ message: 'Managed skill unavailable' })) : [] };
      });
      return { value: { data }, association: null };
    }
    deny();
  }
  if (call && scopedMethods.has(method) && method !== 'thread/list') {
    boundedJson(value,1048576);
    const request = record(call.params) ? call.params : {};
    if (!identifier(request.threadId)) deny();
    const scan = (x: any): any => {
      if (Array.isArray(x)) return x.map(scan);
      if (!record(x)) return x;
      const safe: Record<string,unknown> = {};
      for (const [k,v] of Object.entries(x)) {
        if ((k === 'threadId' && v !== request.threadId) || (k === 'thread' && (!record(v) || v.id !== request.threadId))) deny();
        if (k === 'error' && v != null) safe[k] = { message: 'Managed runtime request failed' }; else safe[k] = scan(v);
      }
      return safe;
    };
    if (method === 'turn/steer' && value.turnId !== undefined && value.turnId !== request.expectedTurnId) deny();
    return { value: scan(value), association: { kind:'result',method,threadId:request.threadId,requestedThreadId:request.threadId,
      turnId: identifier(value.turnId) ? value.turnId : null } };
  }
  if (call && method === 'thread/list') {
    if (!Array.isArray(value.data) || value.data.length > 100) deny();
    boundedJson(value,1048576);
    for (const row of value.data) if (!record(row) || !identifier(row.id)) deny();
    return { value: { data:value.data, nextCursor:text(value.nextCursor) ? value.nextCursor : null }, association:null };
  }
  if (!call && !notifications.has(method)) deny();
  if (!call) {
    const keys = method === 'thread/settings/updated' ? ['threadId','model','modelProvider','modelReasoningEffort','reasoningEffort','effort','serviceTier','approvalPolicy','sandbox','personality'] :
      method === 'serverRequest/resolved' ? ['threadId','requestId'] :
      method === 'item/commandExecution/terminalInteraction' ? ['threadId','turnId','itemId','processId','stdin'] :
      method === 'item/mcpToolCall/progress' ? ['threadId','turnId','itemId','message'] :
      method === 'thread/started' ? ['thread'] :
      method === 'thread/status/changed' ? ['threadId', 'status'] :
      method === 'thread/name/updated' ? ['threadId', 'threadName'] :
      method === 'thread/tokenUsage/updated' ? ['threadId', 'turnId', 'tokenUsage'] :
      ['turn/started', 'turn/completed'].includes(method) ? ['threadId', 'turn'] :
      method === 'turn/diff/updated' ? ['threadId', 'turnId', 'diff'] :
      method === 'turn/plan/updated' ? ['threadId', 'turnId', 'explanation', 'plan'] :
      ['item/started', 'item/completed'].includes(method) ? ['threadId', 'turnId', 'item'] :
      method.startsWith('item/') ? ['threadId', 'turnId', 'itemId', 'delta', 'contentIndex', 'summaryIndex'] : ['threadId'];
    fields(value, keys);
    boundedJson(value,1048576);
    if (method === 'serverRequest/resolved' && !managedProtocolId(value.requestId)) deny();
    if (method === 'thread/settings/updated' && ['model','modelProvider','modelReasoningEffort','reasoningEffort','effort','serviceTier','personality'].some(k =>
        value[k] !== undefined && value[k] !== null && !text(value[k],128))) deny();
    if (method === 'thread/settings/updated' && ((value.approvalPolicy !== undefined && value.approvalPolicy !== 'never') ||
        (value.sandbox !== undefined && value.sandbox !== 'workspace-write'))) throw new AccountStoreError('ISOLATION_UNPROVEN');
    if (method.endsWith('/delta') || method.endsWith('textDelta') || method.endsWith('summaryTextDelta') || method.endsWith('outputDelta')) {
      if (typeof value.delta !== 'string') deny();
    }
  }
  const request = call && object(call.params) ? call.params : {};
  const requestedThreadId = ref(request.threadId) ? request.threadId : null;
  let threadId: unknown;
  if ((call && method.startsWith('thread/')) || (!call && method === 'thread/started')) {
    if (!object(value.thread) || !ref(value.thread.id)) deny();
    threadId = value.thread.id;
    if (call && ['thread/read', 'thread/resume'].includes(method) && threadId !== requestedThreadId) deny();
    if (call && method === 'thread/fork' && (threadId === requestedThreadId ||
        (value.thread.forkedFromId != null && value.thread.forkedFromId !== requestedThreadId))) deny();
    if (call && method === 'thread/start' && value.thread.forkedFromId != null) deny();
  } else {
    threadId = call ? requestedThreadId : value.threadId;
    if (!ref(threadId)) deny();
    if (call && method === 'turn/start' && (!object(value.turn) || !ref(value.turn.id))) deny();
  }
  if (!ref(threadId)) deny();
  let nodes = 0;
  const sanitize = (item: unknown, depth = 0, threadObject = false): unknown => {
    if (++nodes > 100000 || depth > 32) deny();
    if (Array.isArray(item)) return item.map(v => sanitize(v, depth + 1));
    if (!object(item)) return item;
    const safe: Record<string, unknown> = {};
    for (const [key, child] of Object.entries(item)) {
      // Native lineage/alias IDs have no independent authority in this public
      // managed view. Keep only the host-authorized primary thread identity.
      if (threadObject && ['sessionId', 'forkedFromId'].includes(key)) continue;
      if ((key === 'threadId' && child !== threadId) || (key === 'thread' && (!object(child) || child.id !== threadId))) deny();
      Object.defineProperty(safe, key, { value: key === 'error' && child != null
        ? { message: 'Managed runtime request failed' } : sanitize(child, depth + 1, key === 'thread'), enumerable: true });
    }
    return safe;
  };
  const turnId = object(value.turn) ? value.turn.id : value.turnId;
  if (turnId !== undefined && !ref(turnId)) deny();
  return { value: sanitize(value), association: { kind: call ? 'result' : 'notification', method, threadId,
    requestedThreadId, turnId: ref(turnId) ? turnId : null } };
}


// Preserve only established, non-sensitive history failure classifications.
// IDs and native exception prose never cross the managed error boundary.
export function managedRuntimeError(method: string, value: unknown) {
  if (object(value) && value.code === -32600 && typeof value.message === 'string' &&
      ['thread/read','thread/resume'].includes(method)) {
    if (/^no rollout found for thread id\b/i.test(value.message))
      return {code:-32600,message:'no rollout found for thread id'};
    if (/^thread .* already has an active writer$/i.test(value.message))
      return {code:-32600,message:'thread managed already has an active writer'};
  }
  return {code:-32603,message:'Managed runtime request failed'};
}
