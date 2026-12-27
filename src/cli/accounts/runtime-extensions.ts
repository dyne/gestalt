import path from 'node:path';
import { AccountStoreError } from './registry.ts';
export const record = (v: unknown): v is Record<string, any> => !!v && typeof v === 'object' && !Array.isArray(v);
export const identifier = (v: unknown): v is string => typeof v === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(v);
const string = (v: unknown, n = 4096): v is string => typeof v === 'string' && v.length <= n && !/[\x00]/.test(v);
export function denied(): never { throw new AccountStoreError('OPERATION_DENIED'); }
export function shape(v: unknown, keys: string[]): Record<string, any> {
  const o = v === undefined ? {} : v;
  if (!record(o) || Object.keys(o).some((k: any) => !keys.includes(k))) denied();
  return o;
}
export function boundedJson(v: unknown, maximum = 131072) {
  let nodes = 0;
  const visit = (x: unknown, depth: number) => {
    if (++nodes > 10000 || depth > 24) denied();
    if (typeof x === 'string') { if (!string(x, maximum)) denied(); return; }
    if (x === null || typeof x === 'boolean' || typeof x === 'number' && Number.isFinite(x)) return;
    if (Array.isArray(x)) { if (x.length > 1024) denied(); for (const y of x) visit(y, depth + 1); return; }
    if (!record(x) || Object.keys(x).length > 256) denied();
    for (const [k,y] of Object.entries(x)) {
      if (['__proto__','prototype','constructor'].includes(k) || !string(k,256)) denied();
      visit(y, depth + 1);
    }
  };
  visit(v,0); if (Buffer.byteLength(JSON.stringify(v)) > maximum) denied();
}
const effort = (v: unknown) => typeof v === 'string' && /^[A-Za-z][A-Za-z0-9_-]{0,63}$/.test(v);
function config(v: unknown, cwd: string) {
  const c = shape(v, ['model_reasoning_effort','agents','skills','tools.update_plan.enabled','developer_instructions','mcp_servers']);
  if (c.model_reasoning_effort !== undefined && !effort(c.model_reasoning_effort)) denied();
  if (c['tools.update_plan.enabled'] !== undefined && typeof c['tools.update_plan.enabled'] !== 'boolean') denied();
  if (c.developer_instructions !== undefined && !string(c.developer_instructions,32768)) denied();
  if (c.agents !== undefined) {
    if (!record(c.agents) || Object.keys(c.agents).length > 32) denied();
    for (const [name,agent] of Object.entries(c.agents)) {
      const a = shape(agent,['config_file']);
      if (!identifier(name) || !string(a.config_file) || !path.isAbsolute(a.config_file)) denied();
    }
  }
  if (c.skills !== undefined) {
    const s = shape(c.skills,['config']);
    if (!Array.isArray(s.config) || s.config.length > 512) denied();
    for (const r of s.config) {
      const a = shape(r,['path','name','enabled']);
      if (typeof a.enabled !== 'boolean' || (a.path === undefined) === (a.name === undefined) ||
          (a.path !== undefined && (!string(a.path) || !path.isAbsolute(a.path))) ||
          (a.name !== undefined && !string(a.name,128))) denied();
    }
  }
  if (c.mcp_servers !== undefined) {
    if (!record(c.mcp_servers) || Object.keys(c.mcp_servers).length > 32) denied();
    for (const [name,server] of Object.entries(c.mcp_servers)) {
      const s = shape(server,['command','args','cwd','enabled','required','default_tools_approval_mode','env_vars']);
      if (!identifier(name) || !string(s.command) || !Array.isArray(s.args) || s.args.length > 32 || s.args.some((a: unknown) => !string(a)) ||
          (s.cwd !== undefined && s.cwd !== cwd) || ['enabled','required'].some((k: any) => s[k] !== undefined && typeof s[k] !== 'boolean') ||
          (s.default_tools_approval_mode !== undefined && !['approve','prompt','deny'].includes(s.default_tools_approval_mode))) denied();
      // Only public runtime namespace names can be requested; never secret env.
      if (s.env_vars !== undefined && (!Array.isArray(s.env_vars) || s.env_vars.some((k: any) => !['GESTALT_SESSION_TMP_CONTEXT','TMPDIR','TMP','TEMP'].includes(k)))) denied();
    }
  }
  boundedJson(c);
}
function tools(v: unknown) {
  if (!Array.isArray(v) || v.length > 32) denied(); const names = new Set();
  for (const value of v) {
    const t = shape(value,['type','name','description','inputSchema','deferLoading']);
    if (t.type !== 'function' || !identifier(t.name) || names.has(t.name) || !string(t.description,8192) ||
        !record(t.inputSchema) || t.inputSchema.type !== 'object' || (t.deferLoading !== undefined && typeof t.deferLoading !== 'boolean')) denied();
    names.add(t.name); boundedJson(t.inputSchema,32768);
    // External references are not resolvable authority or installation consent.
    const refs = (x: any) => { if (!record(x) && !Array.isArray(x)) return;
      for (const [k,y] of Object.entries(x)) { if (k === '$ref' && (typeof y !== 'string' || !y.startsWith('#/'))) denied(); refs(y); } };
    refs(t.inputSchema);
  }
  boundedJson(v);
}
function input(v: unknown) {
  if (!Array.isArray(v) || v.length > 128) denied();
  for (const item of v) {
    const i = shape(item,['type','text','text_elements']);
    if (i.type !== 'text' || !string(i.text,65536)) denied();
    if (i.text_elements !== undefined) {
      if (!Array.isArray(i.text_elements) || i.text_elements.length > 128) denied();
      for (const e of i.text_elements) {
        const a = shape(e,['byteRange','placeholder']), b = shape(a.byteRange,['start','end']);
        if (!Number.isSafeInteger(b.start) || !Number.isSafeInteger(b.end) || b.start < 0 || b.end < b.start || b.end > Buffer.byteLength(i.text) ||
            (a.placeholder !== undefined && !string(a.placeholder,256))) denied();
      }
    }
  }
  boundedJson(v);
}
export const scopedMethods = new Set(['thread/list','thread/name/set','thread/unsubscribe','thread/backgroundTerminals/list',
  'thread/backgroundTerminals/terminate','thread/goal/get','thread/goal/set','thread/goal/clear','thread/turns/list','thread/items/list','turn/steer']);
export function sensitiveRequest(method: string, value: any) {
  return scopedMethods.has(method) ||
    !!value && ['config','dynamicTools','effort','text_elements'].some((k: any) => value[k] !== undefined) || method === 'turn/start';
}
// Returns false only when this bounded extension does not handle the method.
export function validateExtensionRequest(method: string, params: unknown, cwd: string): boolean {
  if (['thread/start','thread/resume','thread/fork'].includes(method) && record(params) && ('config' in params || 'dynamicTools' in params)) {
    const v = shape(params,['threadId','cwd','model','approvalPolicy','sandbox','config','dynamicTools']);
    if ((method === 'thread/start' ? v.threadId !== undefined : !identifier(v.threadId)) || (v.cwd !== undefined && v.cwd !== cwd) ||
        (v.model !== undefined && (typeof v.model !== 'string' || !/^[A-Za-z0-9._-]{1,128}$/.test(v.model))) || (v.approvalPolicy !== undefined && v.approvalPolicy !== 'never') ||
        (v.sandbox !== undefined && v.sandbox !== 'workspace-write')) denied();
    if (v.config !== undefined) config(v.config,cwd); if (v.dynamicTools !== undefined) tools(v.dynamicTools); return true;
  }
  if (['turn/start','turn/steer'].includes(method)) {
    const v = shape(params,['threadId','input','cwd','model','effort','clientUserMessageId','expectedTurnId']);
    if (!identifier(v.threadId) || (v.cwd !== undefined && v.cwd !== cwd) || (v.model !== undefined && (typeof v.model !== 'string' || !/^[A-Za-z0-9._-]{1,128}$/.test(v.model))) ||
        (v.effort !== undefined && !effort(v.effort)) || (v.clientUserMessageId !== undefined && !identifier(v.clientUserMessageId)) ||
        (method === 'turn/steer' ? !identifier(v.expectedTurnId) : v.expectedTurnId !== undefined)) denied();
    input(v.input); return true;
  }
  if (!scopedMethods.has(method)) return false;
  const keys: Record<string,string[]> = {
    'thread/list':['cursor','limit','sortKey','sortDirection','sourceKinds','modelProviders','archived','cwd'],
    'thread/name/set':['threadId','name'], 'thread/unsubscribe':['threadId'],
    'thread/backgroundTerminals/list':['threadId','cursor','limit'], 'thread/backgroundTerminals/terminate':['threadId','processId'],
    'thread/goal/get':['threadId'], 'thread/goal/clear':['threadId'], 'thread/goal/set':['threadId','objective','status','origin','tokenBudget'],
    'thread/turns/list':['threadId','cursor','limit','sortDirection','itemsView'], 'thread/items/list':['threadId','turnId','cursor','limit'],
  };
  const v=shape(params,keys[method]!);
  if (method !== 'thread/list' && !identifier(v.threadId)) denied();
  if (v.limit !== undefined && (!Number.isSafeInteger(v.limit) || v.limit < 1 || v.limit > 100)) denied();
  if (v.cursor !== undefined && v.cursor !== null && !string(v.cursor)) denied();
  if (v.cwd !== undefined && v.cwd !== cwd) denied();
  if (v.sortKey !== undefined && !['created_at','updated_at','recency_at'].includes(v.sortKey)) denied();
  if (v.sortDirection !== undefined && !['asc','desc'].includes(v.sortDirection)) denied();
  for (const key of ['sourceKinds','modelProviders']) if (v[key] !== undefined && (!Array.isArray(v[key]) || v[key].length > 16 || v[key].some((x: unknown) => !string(x,128)))) denied();
  if (v.archived !== undefined && typeof v.archived !== 'boolean') denied();
  if (v.name !== undefined && !string(v.name,512)) denied();
  if (method === 'thread/name/set' && !string(v.name,512)) denied();
  if (v.processId !== undefined && !identifier(v.processId)) denied();
  if (method.endsWith('/terminate') && !identifier(v.processId)) denied();
  if (v.turnId !== undefined && !identifier(v.turnId)) denied();
  if (v.itemsView !== undefined && !['notLoaded','summary','full'].includes(v.itemsView)) denied();
  if (v.objective !== undefined && !string(v.objective,4000)) denied();
  if (v.status !== undefined && !['active','paused','blocked','complete'].includes(v.status)) denied();
  if (v.origin !== undefined && !['automatic','user'].includes(v.origin)) denied();
  if (v.tokenBudget !== undefined && v.tokenBudget !== null && (!Number.isSafeInteger(v.tokenBudget) || v.tokenBudget <= 0)) denied();
  return true;
}

export const serverMethods = new Set(['item/tool/call','item/tool/requestUserInput']);
export function serverRequest(method: string, value: unknown) {
  const keys = method === 'item/tool/call' ? ['threadId','turnId','itemId','callId','tool','name','arguments'] :
    method === 'item/tool/requestUserInput' ? ['threadId','turnId','itemId','callId','questions','isBlocking'] : [];
  if (!serverMethods.has(method)) denied();
  const v=shape(value,keys);
  if (!identifier(v.threadId) || ['turnId','itemId','callId'].some((k: any) => v[k] !== undefined && !identifier(v[k]))) denied();
  if (method === 'item/tool/call') {
    if (!identifier(v.tool ?? v.name) || (v.tool !== undefined && v.name !== undefined) || !record(v.arguments)) denied();
  } else {
    if (!Array.isArray(v.questions) || v.questions.length > 32 || (v.isBlocking !== undefined && typeof v.isBlocking !== 'boolean')) denied();
    for (const q of v.questions) {
      const a=shape(q,['id','header','question','isOther','isSecret','options']);
      if (['isOther','isSecret'].some(k => a[k] !== undefined && typeof a[k] !== 'boolean') || !identifier(a.id) || !string(a.header,256) || !string(a.question,4096) || a.isSecret === true) denied();
      if (a.options !== undefined) {
        if (!Array.isArray(a.options) || a.options.length > 32) denied();
        for (const o of a.options) { const b=shape(o,['label','description']); if (!string(b.label,256) || !string(b.description,4096)) denied(); }
      }
    }
  }
  boundedJson(v); return v;
}
export function clientResponse(method: string, value: unknown) {
  if (method === 'item/tool/call') {
    const v=shape(value,['contentItems','success']);
    if (!Array.isArray(v.contentItems) || v.contentItems.length > 128 || typeof v.success !== 'boolean') denied();
    for (const i of v.contentItems) { const item=shape(i,['type','text']); if (item.type !== 'inputText' || !string(item.text,65536)) denied(); }
  } else if (method === 'item/tool/requestUserInput') {
    const v=shape(value,['answers']); if (!record(v.answers) || Object.keys(v.answers).length > 32) denied();
    for (const [k,answer] of Object.entries(v.answers)) { const a=shape(answer,['answers']);
      if (!identifier(k) || !Array.isArray(a.answers) || a.answers.length > 32 || a.answers.some((s: unknown) => !string(s,4096))) denied(); }
  } else denied();
  boundedJson(value);
}
export const sessionNotifications = new Set(['mcpServer/statusUpdated','mcpServer/startupStatus/updated']);
export function sessionNotification(method: string, value: unknown): Record<string,any> {
  if (!sessionNotifications.has(method)) denied();
  const v=shape(value,['threadId','name','serverName','status','phase','error','failureReason','exitCode','signal']);
  if (!identifier(v.name ?? v.serverName) || (v.threadId !== undefined && v.threadId !== null && !identifier(v.threadId)) ||
      (v.status !== undefined && !['starting','ready','failed','disabled','connecting','connected','error','stopped','cancelled'].includes(v.status)) ||
      (v.phase !== undefined && !['starting','ready','failed','disabled','startup'].includes(v.phase))) denied();
  if (v.failureReason !== undefined && v.failureReason !== 'reauthenticationRequired') denied();
  const {exitCode: _exit, signal: _signal, ...safe} = v;
  boundedJson(safe);
  return { ...safe, ...(v.error !== undefined ? { error: 'Managed runtime service unavailable' } : {}) };
}
