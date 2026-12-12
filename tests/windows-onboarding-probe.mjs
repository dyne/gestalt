import assert from 'node:assert/strict';
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { release, tmpdir } from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { setTimeout as delay } from 'node:timers/promises';
import { TerminalSimulator } from 'tuiuiu.js/testing';
import { NativeOwnedProcesses } from '../src/cli/platform/processes.ts';
import { RuntimeCommands } from '../src/cli/runtime/commands.ts';
import { pickProfile } from '../src/cli/skill-profiles/tui.ts';

const root = path.dirname(import.meta.dirname);
const helper = path.join(root, 'dist/cli/native', process.platform === 'win32' ? 'gestalt-owned-process.exe' : 'gestalt-owned-process');
const codex = path.resolve(process.argv[2]);
const args = [codex, '--no-daemon', '-c', 'check_for_update_on_startup=false'];
const screen = { columns: 110, rows: 40 };
const mode = process.argv[3];
const streamWrite = (stream, bytes) => new Promise((resolve, reject) => stream.write(bytes, err => err ? reject(err) : resolve()));

if (mode === 'relay' || mode === 'picker') {
  if (mode === 'picker') assert.equal((await pickProfile({ profiles: [], warnings: [] }))?.kind, 'none');
  const runtime = new RuntimeCommands({ argv: [], cwd: process.cwd(), environment: process.env },
    { stdin: process.stdin, stdout: bytes => streamWrite(process.stdout, bytes), stderr: bytes => streamWrite(process.stderr, bytes) },
    path.join(root, 'dist/cli/gestalt.mjs'), undefined, {
      size: () => screen,
      enter: () => {
        const wasRaw = process.stdin.isRaw;
        process.stdin.setRawMode(true);
        return () => { process.stdin.setRawMode(wasRaw); process.stdin.pause(); };
      },
      onResize: () => () => {},
    });
  const lease = await runtime.launchTerminal(process.execPath, args);
  const result = await lease.result;
  await lease.stop();
  process.exitCode = result.kind === 'exit' ? result.code : 1;
} else {
  const cases = ['direct', 'relay', 'picker', ...(process.platform === 'win32' ? ['direct-win32', 'relay-win32', 'picker-win32'] : [])];
  console.log(process.platform, release(), process.version);
  const evidence = path.join(root, 'onboarding-evidence');
  await mkdir(evidence, { recursive: true });
  for (const kind of cases) {
    const [launch, encoding] = kind.split('-');
    const home = await mkdtemp(path.join(tmpdir(), 'gestalt-onboarding-'));
    const environment = Object.fromEntries(Object.entries(process.env)
      .filter(([name]) => !/^(?:CODEX|OPENAI|GESTALT_SESSION_TMP_CONTEXT|NODE_OPTIONS)/i.test(name)));
    environment.CODEX_HOME = home;
    await writeFile(path.join(home, 'config.toml'), 'cli_auth_credentials_store = "file"\n');
    const input = new PassThrough();
    const simulator = new TerminalSimulator(screen.columns, screen.rows);
    let tail = '', transcript = '', replies = 0;
    const lease = await new NativeOwnedProcesses(helper).launchTerminal(process.execPath, {
      cwd: home, environment,
      argv: launch === 'direct' ? args : [process.argv[1], codex, launch],
    }, { input, output: async bytes => {
      transcript += bytes.toString();
      simulator.write(bytes.toString());
      const query = tail + bytes.toString('latin1');
      for (const _ of query.matchAll(/\x1b\[6n/g)) if (replies++ < 10) input.write('\x1b[1;1R');
      tail = query.slice(-3);
    } }, screen);
    const visible = pattern => pattern.test(simulator.getScreenString());
    function press(key) {
      if (encoding !== 'win32') {
        input.write(key);
        return;
      }
      const [vk, scan, character, modifiers] = key === '\r' ? [13, 28, 13, 0] : [40, 80, 0, 256];
      input.write([1, 0].map(down => '\x1b[' + [vk, scan, character, down, modifiers, 1].join(';') + '_').join(''));
    }
    const wait = async (label, condition) => {
      for (let i = 0; i < 80; i++) {
        if (condition()) return;
        if (lease.claim().kind !== 'active') throw Error(label + ': terminal exited');
        await delay(100);
      }
      throw Error(label + ': timed out');
    };
    try {
      if (launch === 'picker') {
        await wait('profile picker', () => visible(/Choose a skill profile/));
        press('\r');
      }
      await wait('initial sign-in', () => visible(/Choose how you want to use Codex/));
      for (const [pattern, key] of [[/>\s*2\. Sign in with Device Code/, '\x1b[B'], [/>\s*3\. Sign in another way/, '\x1b[B'], [/Use an OpenAI API key/, '\r']]) {
        // The first paint can precede Codex's discard of stale startup keys.
        // Send only one Enter, once the new highlighted selection is visible.
        if (key !== '\r') await delay(500);
        press(key);
        await wait(String(pattern), () => visible(pattern));
      }
      console.log(kind + ': arrows and Enter passed');
    } catch (error) {
      console.error(kind + ': ' + error.message);
      console.log(simulator.getScreenString());
      process.exitCode = 1;
    } finally {
      await lease.stop();
      await lease.completed;
      input.destroy();
      await writeFile(path.join(evidence, kind + '.ansi'), transcript);
    }
  }
}
