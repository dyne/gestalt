import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { mcpArguments } from '../src/cli/runtime/serena/backend.ts';
import { latestStableSerena, serenaReleasePaths, windowsSerenaInventory } from '../src/cli/runtime/serena/windows-install.ts';
import { parseWindowsSerena } from '../src/cli/runtime/serena/windows.ts';

test('Windows Serena parses its operator commands and keeps MCP options fixed', () => {
  const project = 'C:\\Users\\a user\\project';
  for (const [argv, expected] of [
    [[], { kind: 'help' }],
    [['install'], { kind: 'install' }],
    [['update'], { kind: 'update', version: 'latest', prune: false }],
    [['update', '2.1.0', '--prune-offline'], { kind: 'update', version: '2.1.0', prune: true }],
    [['-V'], { kind: 'version' }],
    [['doctor', '--json', '--cwd', project], { kind: 'doctor', directory: project, json: true }],
    [['index', '--cwd', project], { kind: 'index', directory: project }],
    [['mcp', '--cwd', project], { kind: 'mcp', directory: project }],
  ]) assert.deepEqual(parseWindowsSerena(argv), expected);
  for (const argv of [['mcp'], ['install', '--cwd', project], ['update', '2.1.0beta'], ['index', '--json', '--cwd', project],
    ['mcp', '--cwd', project, '--mode', 'interactive'], ['doctor', '--cwd', '--json'], ['doctor', '--json', '--json']])
    assert.throws(() => parseWindowsSerena(argv), /Usage: gestalt serena/);
  assert.deepEqual(mcpArguments(project).slice(4), [
    'start-mcp-server', '--context', 'codex', '--mode', 'editing',
    '--enable-web-dashboard', 'false', '--open-web-dashboard', 'false', '--enable-gui-log-window', 'false',
    '--project', project,
  ]);
});

test('Windows Serena resolves the latest published stable version numerically', () => {
  assert.equal(latestStableSerena({ releases: {
    '2.9.9': [{ yanked: false }], '2.10.0': [{ yanked: false }], '2.11.0': [{ yanked: true }],
    '2.12.0rc1': [{ yanked: false }], '3.0.0': [],
  } }), '2.10.0');
  assert.throws(() => latestStableSerena({ releases: { '3.0.0': [{ yanked: true }] } }), /No stable Serena release/);
});

test('Windows Serena inventory follows only its active release and never executes it', async t => {
  const home = await mkdtemp(path.join(tmpdir(), 'gestalt-serena-inventory-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const root = path.join(home, 'serena'), manifest = path.join(root, 'active.json');
  assert.equal(await windowsSerenaInventory(home), null);
  const entry = { schemaVersion: 1, platform: 'windows-x64', version: '1.7.0', pythonVersion: '3.13.12',
    release: 'release-1.7.0.' + 'a'.repeat(32) };
  const files = serenaReleasePaths(root, entry);
  await mkdir(path.dirname(files.python), { recursive: true });
  await writeFile(manifest, JSON.stringify(entry));
  await assert.rejects(windowsSerenaInventory(home), /installation files are missing/);
  await writeFile(files.python, 'metadata only');
  await writeFile(files.uv, 'metadata only');
  assert.deepEqual(await windowsSerenaInventory(home), { version: '1.7.0', uv: '0.12.23', python: '3.13.12' });
  for (const release of ['../another-installation', 'release-2.0.0.' + 'a'.repeat(32)]) {
    await writeFile(manifest, JSON.stringify({ ...entry, release }));
    await assert.rejects(windowsSerenaInventory(home), /Invalid Windows Serena installation metadata/);
  }
});
