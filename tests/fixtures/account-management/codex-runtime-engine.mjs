#!/usr/bin/env node
// Synthetic Codex transport/execution only. Account and policy decisions remain
// in the production manager. This fixture never authenticates a real provider.
import { readFile, appendFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
const argv = process.argv.slice(2);
const home = process.env.CODEX_HOME;
const identity = JSON.parse(await readFile(join(home, 'synthetic-identity.json'), 'utf8'));
const settings = await readFile(join(home, 'config.toml'), 'utf8');
if (!settings.includes('sandbox_mode="workspace-write"') || !settings.includes('approval_policy="never"')) throw Error('unsupported synthetic policy');
const model = JSON.parse(/^model=(.+)$/m.exec(settings)[1]);
let outputMode = '';
try { outputMode = (await readFile(join(process.env.XDG_STATE_HOME, 'output-mode'), 'utf8')).trim(); }
catch (error) { if (error.code !== 'ENOENT') throw error; }
let unavailablePolicy = false;
const config = { model, approval_policy: 'never', sandbox_mode: 'workspace-write', features: { hooks: false } };
try {
  const mode = (await readFile(join(process.env.XDG_STATE_HOME, 'unsafe-effective-policy'), 'utf8')).trim();
  if (mode === 'unavailable') unavailablePolicy = true;
  else if (mode === 'missing') delete config.sandbox_mode;
  else if (mode === 'broad-writes') config.sandbox_workspace_write = { writable_roots: ['/'] };
  else if (mode === 'after-discovery') {
    const marker = join(process.env.XDG_STATE_HOME, 'policy-observed');
    try { await readFile(marker); config.sandbox_mode = 'danger-full-access'; }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
    if (argv[0] === 'app-server') await writeFile(marker, 'observed');
  } else config.sandbox_mode = 'danger-full-access';
} catch (error) { if (error.code !== 'ENOENT') throw error; }
const log = event => appendFile(join(process.env.XDG_STATE_HOME, 'engine-events.jsonl'), JSON.stringify(event) + '\n');
const publicState = () => ({ pid: process.pid, identity, cwd: process.cwd(), settings, argv,
  home, cache: process.env.XDG_CACHE_HOME,
  ambient: !!(process.env.OPENAI_API_KEY || process.env.NODE_OPTIONS || process.env.CODEX_AUTH_TOKEN) });
if (argv[0] === 'plugin') {
  console.log(JSON.stringify([{ name: 'gestalt', version: '1.0.0', enabled: true },
    { name: 'context-mode', version: '1.0.0', enabled: false }]));
} else if (argv[0] === 'mcp') {
  console.log(JSON.stringify({ enabled: true, transport: { command: process.execPath, args: [join(home, 'bin/context-mode-mcp.mjs')] } }));
} else if (argv[0] === 'app-server') {
  const lines = createInterface({ input: process.stdin });
  for await (const line of lines) {
    const message = JSON.parse(line);
    await log({ kind: 'rpc', ...message });
    if (message.id === undefined) continue;
    for (const [method, control, marker] of [['config/read', 'delay-config', 'SYNTHETIC_CONFIG_PENDING'],
      ['thread/read', 'delay-thread-read', 'SYNTHETIC_THREAD_READ_PENDING']]) if (message.method === method) {
      try {
        const command = (await readFile(join(process.env.XDG_STATE_HOME, control), 'utf8')).trim();
        await log({ kind: 'gate', control });
        process.stderr.write(marker + '\n');
        if (command === 'hold') {
          let released = false;
          for (let attempt = 0; attempt < 500; attempt++) {
            try { await readFile(join(process.env.XDG_STATE_HOME, control + '.release')); released = true; break; }
            catch (error) { if (error.code !== 'ENOENT') throw error; }
            await new Promise(resolve => setTimeout(resolve, 10));
          }
          if (!released) throw Error('fixture gate was not released');
        } else {
          const delay = Number(command);
          if (!Number.isSafeInteger(delay) || delay < 0 || delay > 1000) throw Error('invalid fixture delay');
          await new Promise(resolve => setTimeout(resolve, delay));
        }
      } catch (error) { if (error.code !== 'ENOENT') throw error; }
    }
    if (message.method === 'config/read' && unavailablePolicy) {
      process.stdout.write(JSON.stringify({ id: message.id, error: { code: -32603, message: 'synthetic unavailable' } }) + '\n');
      continue;
    }
    if (message.method === 'initialize') await log({ kind: 'initialize', ...publicState() });
    const result = message.method === 'initialize' ? { userAgent: 'codex/0.160.0 synthetic' } :
      message.method === 'config/read' ? { config, layers: [] } :
      message.method === 'skills/list' ? { data: [{ cwd: process.cwd(), skills: [] }] } :
      message.method === 'thread/read' ? { thread: { id: outputMode === 'foreign-history' ? 'foreign' : message.params.threadId }, history: outputMode === 'foreign-history' ? 'SYNTHETIC_FOREIGN_HISTORY' : 'SYNTHETIC_PRIVATE_HISTORY' } :
      message.method === 'thread/fork' ? { thread: { id: 'thread-' + identity.principalRef + '-fork', sessionId: message.params.threadId, forkedFromId: message.params.threadId } } :
      message.method === 'turn/start' ? { turn: { id: 'turn-a' } } :
      message.method.startsWith('thread/') ? { thread: { id: 'thread-' + identity.principalRef }, synthetic: publicState() } :
      { data: [], synthetic: publicState() };
    process.stdout.write(JSON.stringify({ id: message.id, result }) + '\n');
    if (outputMode === 'foreign-notification' && message.method === 'initialize') {
      process.stderr.write('SYNTHETIC_PRIVATE_NATIVE_EXCEPTION\n');
      process.stdout.write(JSON.stringify({ method: 'item/agentMessage/delta', params: { threadId: 'foreign', delta: 'SYNTHETIC_FOREIGN_STREAM' } }) + '\n');
    }
    if (message.method === 'thread/start') process.stdout.write(JSON.stringify({ method: 'item/agentMessage/delta',
      params: { threadId: 'thread-' + identity.principalRef, delta: 'LEGITIMATE_STREAM' } }) + '\n');
  }
} else {
  const result = publicState();
  await log({ kind: 'final-cli', ...result });
  process.stdout.write(JSON.stringify(result) + '\n');
}
