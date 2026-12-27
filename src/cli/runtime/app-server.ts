import { boundedJson, record, scopedMethods, sensitiveRequest, serverRequest, clientResponse, sessionNotifications, sessionNotification } from '../accounts/runtime-extensions.ts';
import { applyGitIdentity } from './git-identity.mjs';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { PassThrough, Readable } from 'node:stream';
import { createInterface } from 'node:readline';
import path from 'node:path';
import type { CommandInvocation, CommandStreams, OwnedProcessPort } from '../contracts.ts';
import { borrowedProcessInput } from '../platform/process-input.ts';
import { managedMcpApprovals, managedMcpOverrides } from './approvals.mjs';
import { resultStatus, RuntimeCommands } from './commands.ts';
import { scratchEnvironment } from './scratch-owner.mjs';
import { setupPaths } from '../setup/context.ts';
import { accountRuntimeHandler } from '../accounts/runtime.ts';
import type { CodexRuntimeGate } from '../accounts/runtime.ts';
import { managedCodexOutput, managedConfigResult, managedProtocolId, managedRuntimeError, validateManagedCodexRequest } from '../accounts/runtime-protocol.ts';
import type { ManagedCodexCall } from '../accounts/runtime-protocol.ts';
import { AccountStoreError } from '../accounts/registry.ts';

/** Existing JSONL policy boundary with native ownership in place of a Bash
 * guardian/group leader. Native byte streams use their own pipes throughout. */
export async function proxyAppServer(invocation: CommandInvocation, streams: CommandStreams,
  manager: string, native: string, port?: OwnedProcessPort): Promise<number> {
  if (!path.isAbsolute(native)) throw new Error('native Codex executable must have an absolute path');
  if (invocation.accountSession && native !== invocation.accountSession.nativeExecutable)
    throw new Error('OPERATION_DENIED');
  const commands = new RuntimeCommands(invocation, streams, manager, port), unlisten = commands.listen();
  const incoming = new PassThrough(), outgoing = new PassThrough();
  // Let readline own its normal flowing read on a caller Readable. A
  // readable-mode wrapper can leave real stdin reading after cancellation.
  const callerReadable = streams.stdin instanceof Readable ? streams.stdin : undefined;
  const borrowedInput = callerReadable ? undefined : borrowedProcessInput(streams.stdin);
  const inputBytes = callerReadable ?? Readable.from({ [Symbol.asyncIterator]: () => ({ next: borrowedInput!.next,
    return: async () => { borrowedInput!.close(); return { done: true, value: undefined }; } }) });
  const input = createInterface({ input: inputBytes }), output = createInterface({ input: outgoing });
  // Clients may send initialize before the ownership helper is ready. readline
  // otherwise consumes and drops those lines before its async iterator starts.
  input.pause();
  const pending = new Map<string, { resolve(value: any): void; reject(error: Error): void }>(), reads = new Set<unknown>();
  const clientCalls = new Map<unknown, ManagedCodexCall>();
  type ServerCall = ManagedCodexCall & { threadId: string; turnId: string | null;
    state: 'authorizing' | 'publishing' | 'published' | 'responding' | 'settled' };
  type ServerTombstone = { threadId: string; state: 'pending' | 'replied' | 'resolved' | 'closed' };
  const serverCalls = new Map<unknown, ServerCall>(), serverTombstones = new Map<unknown, ServerTombstone>();
  const authorize = async (direction: 'client-request'|'server-request'|'client-response'|'notification'|'result', method: string, value: unknown, request?: unknown) => {
    if (!invocation.accountSession?.authorizeProtocol) throw new AccountStoreError('OPERATION_DENIED');
    await invocation.accountSession.authorizeProtocol(direction, method, value, request);
  };
  let diagnosticSent = false;
  const safeDiagnostic = async () => {
    if (!diagnosticSent) { diagnosticSent = true; await streams.stderr(Buffer.from('gestalt: managed AppServer diagnostic suppressed\n')); }
  };
  const prefix = 'gestalt-approvals-' + randomUUID() + '-'; let sequence = 0, failed = false, ending = false, shutdownStatus: number | undefined;
  let lease: Awaited<ReturnType<RuntimeCommands['launch']>> | undefined;
  let writing = Promise.resolve();
  const send = (message: unknown, validate?: () => Promise<void>, delivered?: () => void) => writing = writing.then(async () => {
    await validate?.();
    if (invocation.accountSession && ending) throw new Error('managed runtime closed before publication');
    await streams.stdout(Buffer.from(JSON.stringify(message) + '\n'));
    delivered?.();
  });
  const expectPending = (id: unknown, call: ServerCall, state: ServerCall['state']) => {
    if (ending || serverCalls.get(id) !== call || call.state !== state) throw new Error('managed server request no longer pending');
  };
  const retire = (id: unknown, state: ServerTombstone['state']) => {
    const call = serverCalls.get(id);
    if (call) { serverCalls.delete(id); call.state = 'settled'; call.params = undefined; }
    const tombstone = serverTombstones.get(id);
    if (tombstone) tombstone.state = state;
  };
  const write = async (message: unknown) => { if (!incoming.write(JSON.stringify(message) + '\n')) await once(incoming, 'drain'); };
  const request = (params: unknown) => new Promise<any>((resolve, reject) => {
    const id = prefix + ++sequence;
    const timer = setTimeout(() => { pending.delete(id); reject(new Error('config-timeout')); }, 5000);
    pending.set(id, { resolve: value => { clearTimeout(timer); resolve(value); }, reject: error => { clearTimeout(timer); reject(error); } });
    void write({ id, method: 'config/read', params }).catch(error => { pending.get(id)?.reject(error); pending.delete(id); });
  });
  const owner = { manager: invocation.environment.GESTALT_MANAGER_BIN || manager, codexHome: invocation.environment.CODEX_HOME! };
  const finish = async (status?: number) => {
    if (ending) return; ending = true;
    shutdownStatus = status;
    for (const id of serverCalls.keys()) retire(id,'closed');
    for (const waiter of pending.values()) waiter.reject(new Error('runtime-exited')); pending.clear();
    input.close(); borrowedInput?.close(); if (!callerReadable) inputBytes.destroy(); incoming.end();
    await lease?.stop(); outgoing.end();
  };
  const outputTask = (async () => {
    for await (const line of output) {
      if (invocation.accountSession && ending) break;
      let message: any;
      try {
        message = JSON.parse(line);
        if (invocation.accountSession) {
          if (Buffer.byteLength(line) > 8 * 1024 * 1024 || !message || typeof message !== 'object' || Array.isArray(message) ||
              (message.jsonrpc !== undefined && message.jsonrpc !== '2.0')) throw new Error('invalid managed output');
          const reply = Object.hasOwn(message, 'id') && typeof message.method !== 'string';
          const nativeRequest = Object.hasOwn(message, 'id') && typeof message.method === 'string';
          const keys = nativeRequest ? ['id','method','params','jsonrpc'] : reply ? ['id', 'result', 'error', 'jsonrpc'] : ['method', 'params', 'jsonrpc'];
          if (Object.keys(message).some(key => !keys.includes(key)) || (reply
            ? !managedProtocolId(message.id) || Object.hasOwn(message, 'result') === Object.hasOwn(message, 'error')
            : typeof message.method !== 'string' || (nativeRequest && !managedProtocolId(message.id)))) throw new Error('invalid managed output');
          if (reply && Object.hasOwn(message, 'error') && (!message.error || typeof message.error !== 'object' ||
              Array.isArray(message.error) || !Number.isSafeInteger(message.error.code) || typeof message.error.message !== 'string'))
            throw new Error('invalid managed error');
          if (!reply && message.method.startsWith('account/')) continue;
        }
        const waiter = pending.get(message.id);
        if (waiter) { pending.delete(message.id); message.error ? waiter.reject(new Error('config-unavailable')) : waiter.resolve(message.result); continue; }
        if (invocation.accountSession) {
          const session = invocation.accountSession;
          if (Object.hasOwn(message,'id') && typeof message.method === 'string') {
            const params=serverRequest(message.method,message.params);
            if (serverCalls.size >= 128 || serverTombstones.size >= 4096 || serverTombstones.has(message.id)) throw new Error('managed server request conflict');
            const call: ServerCall={method:message.method,params:structuredClone(params),threadId:params.threadId,
              turnId:params.turnId ?? null,state:'authorizing'};
            // Tombstones retain only bounded correlation metadata, never tool
            // arguments, questions or response content after settlement.
            serverTombstones.set(message.id,{threadId:call.threadId,state:'pending'}); serverCalls.set(message.id,call);
            await send({id:message.id,method:message.method,params},async () => {
              expectPending(message.id,call,'authorizing');
              await session.validateOutput({kind:'notification',method:message.method,threadId:params.threadId,requestedThreadId:null,turnId:params.turnId ?? null});
              expectPending(message.id,call,'authorizing');
              await authorize('server-request',message.method,params);
              expectPending(message.id,call,'authorizing');
              await session.validateOutput({kind:'notification',method:message.method,threadId:params.threadId,requestedThreadId:null,turnId:params.turnId ?? null});
              expectPending(message.id,call,'authorizing'); call.state='publishing';
            },() => {
              expectPending(message.id,call,'publishing'); call.state='published';
            });
            continue;
          }
          if (sessionNotifications.has(message.method)) {
            const params=sessionNotification(message.method,message.params);
            await send({method:message.method,params},async () => {
              if (params.threadId) await session.validateOutput({kind:'notification',method:message.method,threadId:params.threadId,requestedThreadId:null,turnId:null});
              await authorize('notification',message.method,params);
              if (params.threadId) await session.validateOutput({kind:'notification',method:message.method,threadId:params.threadId,requestedThreadId:null,turnId:null});
              await session.validateResult();
            }); continue;
          }
          const call = clientCalls.get(message.id);
          if (Object.hasOwn(message, 'id') && !call) throw new Error('uncorrelated managed output');
          let validate = () => session.validateResult();
          if (call) {
            clientCalls.delete(message.id);
            if (Object.hasOwn(message, 'error')) {
              message = { id: message.id, error: managedRuntimeError(call.method,message.error) };
              validate = () => session.validateRequest(call.method, call.params);
            } else {
              const checked = managedCodexOutput(call.method, message.result, call);
              message = { id: message.id, result: checked.value };
              if (call.method === 'thread/list') {
                const result=checked.value as {data:any[];nextCursor:unknown}, rows:any[]=[];
                for (const row of result.data) {
                  const own=managedCodexOutput('thread/read',{thread:row},{method:'thread/read',params:{threadId:row.id}});
                  try { await session.validateOutput(own.association!); await authorize('result','thread/list',own.value,call.params); }
                  catch { await session.validateResult(); continue; }
                  rows.push((own.value as any).thread);
                }
                message.result={data:rows,nextCursor:result.nextCursor};
                validate=async () => { await authorize('result','thread/list',message.result,call.params); await session.validateResult(); };
              }
              if (call.method === 'skills/list' && record(checked.value) && checked.value.data.some((g:any) => g.skills.length)) {
                validate=async () => { await authorize('result',call.method,checked.value,call.params); await session.validateResult(); };
              }

              if (checked.association) validate = async () => {
                await session.validateOutput(checked.association!);
                if (scopedMethods.has(call.method)) { await authorize('result',call.method,checked.value,call.params); await session.validateOutput(checked.association!); }
              };
            }
          } else {
            if (message.method === 'serverRequest/resolved') {
              const original=serverTombstones.get(message.params?.requestId);
              if (!original || original.state === 'resolved' || original.threadId !== message.params?.threadId) throw new Error('unknown managed server resolution');
              retire(message.params.requestId,'resolved');
            }
            const checked = managedCodexOutput(message.method, message.params);
            message = { method: message.method, params: checked.value };
            validate = async () => {
              await session.validateOutput(checked.association!);
              if (['thread/settings/updated','serverRequest/resolved','item/commandExecution/terminalInteraction','item/mcpToolCall/progress'].includes(message.method))
                { await authorize('notification',message.method,message.params); await session.validateOutput(checked.association!); }
            };
          }
          // Authorization runs inside the serialized write, after prior delayed
          // writes, and the trusted host rechecks live binding after its await.
          await send(message, validate);
          continue;
        }
        if ((message.result || message.error) && reads.delete(message.id) && message.result?.config)
          message.result = { ...message.result, config: managedMcpApprovals(message.result.config, owner) };
        await send(message);
      } catch {
        failed = true;
        if (invocation.accountSession) await safeDiagnostic();
        await finish(1);
      }
    }
  })().catch(async () => { failed = true; await finish(1); });
  try {
    lease = await commands.launch(native, ['app-server', ...invocation.argv], { stdin: incoming,
      stdout: async bytes => { if (!outgoing.write(bytes)) await once(outgoing, 'drain'); }, stderr: bytes => invocation.accountSession ? safeDiagnostic() : streams.stderr(bytes) });
    if (ending) await lease.stop();
    const inputTask = (async () => {
      for await (const line of input) {
        if (ending) break;
        let responseFrame = false;
        let message: any; try { message = JSON.parse(line); } catch { failed = true; await finish(1); return; }
        try {
          if (invocation.accountSession && record(message) && !Object.hasOwn(message,'method') && Object.hasOwn(message,'id')) {
            responseFrame = true;
            if (Buffer.byteLength(line) > 262144 || !managedProtocolId(message.id) ||
                Object.keys(message).some(k => !['id','result','error','jsonrpc'].includes(k)) ||
                (message.jsonrpc !== undefined && message.jsonrpc !== '2.0') || Object.hasOwn(message,'result') === Object.hasOwn(message,'error')) throw new Error('invalid managed response');
            const call=serverCalls.get(message.id); if (!call) throw new Error('unknown managed server response');
            expectPending(message.id,call,'published'); call.state='responding';
            if (Object.hasOwn(message,'result')) clientResponse(call.method,message.result);
            await invocation.accountSession.validateOutput({kind:'notification',method:call.method,threadId:call.threadId,requestedThreadId:null,turnId:call.turnId});
            if (Object.hasOwn(message,'error')) {
              if (!record(message.error) || !Number.isSafeInteger(message.error.code) || typeof message.error.message !== 'string') throw new Error('invalid managed error');
              message={id:message.id,error:{code:-32603,message:'Managed runtime request failed'}};
            }
            expectPending(message.id,call,'responding');
            await authorize('client-response',call.method,message,call.params);
            expectPending(message.id,call,'responding');
            await invocation.accountSession.validateOutput({kind:'notification',method:call.method,threadId:call.threadId,requestedThreadId:null,turnId:call.turnId});
            const response=Object.hasOwn(message,'error') ? {id:message.id,error:{code:-32603,message:'Managed runtime request failed'}} : {id:message.id,result:message.result};
            // No await can separate this exact-instance/phase check from the
            // native write. A resolved/replaced request cannot reuse this reply.
            expectPending(message.id,call,'responding');
            retire(message.id,'replied'); await write(response); continue;
          }
          if (invocation.accountSession) {
            if (Buffer.byteLength(line) > 262144 || !message || typeof message !== 'object' || Array.isArray(message) ||
                Object.keys(message).some(key => !['id', 'method', 'params','jsonrpc'].includes(key)) || typeof message.method !== 'string' || (message.jsonrpc !== undefined && message.jsonrpc !== '2.0') ||
                (message.id !== undefined && !(typeof message.id === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(message.id) ||
                  Number.isSafeInteger(message.id) && message.id >= 0))) throw new Error('invalid managed runtime envelope');
            validateManagedCodexRequest(message.method, message.params, invocation.cwd);
            if (sensitiveRequest(message.method,message.params)) await authorize('client-request',message.method,message.params);
            await invocation.accountSession.validateRequest(message.method, message.params);
          }
          const requestedParams=structuredClone(message.params);
          if (['thread/start', 'thread/resume', 'thread/fork'].includes(message.method) ||
              invocation.accountSession && message.method === 'turn/start') {
            const baseline = await request({ includeLayers: false, ...(message.params?.cwd ? { cwd: message.params.cwd } : {}) });
            if (invocation.accountSession) managedConfigResult(baseline);
            if (message.method !== 'turn/start')
              message.params = { ...message.params, config: managedMcpOverrides(message.params?.config ?? {}, baseline.config ?? {}, owner) };
          }
          if (!invocation.accountSession && message.method === 'config/read' && message.id !== undefined) reads.add(message.id);
          if (invocation.accountSession) {
            if (sensitiveRequest(message.method,requestedParams)) await authorize('client-request',message.method,requestedParams);
            // Policy preparation above awaits native config; recheck every live
            // binding at the actual forward point, never only before that wait.
            await invocation.accountSession.validateRequest(message.method, message.params);
            if (message.id !== undefined) {
              if (clientCalls.size >= 128 || clientCalls.has(message.id)) throw new Error('managed request conflict');
              clientCalls.set(message.id, { method: message.method, params: structuredClone(message.params) });
            }
          }
          await write(message);
        } catch (error) {
          if (responseFrame) { failed=true; await finish(1); return; }
          const id = invocation.accountSession
            ? typeof message?.id === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(message.id) ||
              Number.isSafeInteger(message?.id) && message.id >= 0 ? message.id : undefined
            : message?.id;
          if (id !== undefined) await send({ id, error: { code: -32603, message: 'Could not prepare managed MCP approval policy' } });
          if (invocation.accountSession && error instanceof AccountStoreError &&
              ['ISOLATION_UNPROVEN', 'REVOKED', 'BINDING_INVALID', 'CREDENTIAL_STALE', 'VAULT_UNAVAILABLE'].includes(error.code)) {
            failed = true; await finish(1); return;
          }
        }
      }
      await finish(0);
    })().catch(async () => { failed = true; await finish(1); });
    input.resume();
    const result = await lease.result;
    await finish(); await inputTask; await outputTask; await writing;
    if (commands.unknown.length) await streams.stderr(Buffer.from('gestalt: native AppServer result observed; complete descendant release is unconfirmed; temporary owner remains protected\n'));
    const status = commands.interrupted || (failed ? 1 : shutdownStatus ?? resultStatus(result));
    return status || (commands.unknown.length && process.platform !== 'darwin' ? 1 : 0);
  } catch (error) {
    if (!invocation.accountSession) throw error;
    await safeDiagnostic(); return 1;
  } finally {
    await finish(); await commands.stop(); unlisten();
    if (commands.unknown.length) invocation.accountSession?.retainUnknown?.();
    input.close(); borrowedInput?.close(); if (!callerReadable) inputBytes.destroy(); incoming.destroy(); outgoing.destroy();
    await outputTask.catch(() => {});
  }
}

export function appServerHandler(port?: OwnedProcessPort, accounts?: CodexRuntimeGate) {
  return accountRuntimeHandler(async (invocation: CommandInvocation, streams: CommandStreams): Promise<number> => {
    try {
      const [native, ...argv] = invocation.argv;
      if (!native) throw new Error('native Codex executable is missing');
      const environment = scratchEnvironment(invocation.environment, { codexSession: true }), paths = await setupPaths(environment);
      const configured = { ...environment };
      await applyGitIdentity(configured);
      return await proxyAppServer({ ...invocation, argv, environment: { ...configured, CODEX_HOME: paths.codexHome, GESTALT_HOME: paths.gestaltHome } }, streams, paths.manager, native, port);
    } catch (error) { await streams.stderr(Buffer.from(`gestalt: ${invocation.accountSession ? 'Managed AppServer failed' : error instanceof Error ? error.message : 'AppServer proxy failed'}\n`)); return 1; }
  }, accounts, 'app-server');
}
