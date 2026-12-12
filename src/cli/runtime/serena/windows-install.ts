import { createHash, randomUUID } from 'node:crypto';
import { readFile, readdir, rm, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { parse } from 'smol-toml';
import type { NativePrivateStorage } from '../../platform/storage.ts';
import { optionalStat, type SetupContext } from '../../setup/context.ts';
import { acquireSetupGate, readProfile } from '../../setup/profile-files.ts';
import { probeSerena, serenaEnvironment } from './backend.ts';

export const defaultSerenaVersion = '1.7.0';
export const stableVersion = /^\d{1,8}\.\d{1,8}\.\d{1,8}$/;
const releaseName = /^release-\d{1,8}\.\d{1,8}\.\d{1,8}\.[0-9a-f]{32}$/;
const uvVersion = '0.12.23';
const uvUrl = `https://github.com/astral-sh/uv/releases/download/${uvVersion}/uv-x86_64-pc-windows-msvc.zip`;
const uvDigest = '75d05de6762778c31ee183398de7dd15093fad0ed90b1f236d8205ea5ec00c90';
const activeName = 'active.json';

export interface WindowsSerenaRelease {
  schemaVersion: 1;
  platform: 'windows-x64';
  version: string;
  release: string;
  pythonVersion?: string;
}

export function serenaReleasePaths(root: string, entry: WindowsSerenaRelease) {
  const directory = path.join(root, entry.release);
  return { directory, uv: path.join(directory, 'uv.exe'),
    python: path.join(directory, 'venv', 'Scripts', 'python.exe'),
    pythonInstallDir: path.join(directory, 'python') };
}

async function download(context: SetupContext, url: string, limit: number): Promise<Buffer> {
  const response = await fetch(url, { signal: AbortSignal.any([context.signal, AbortSignal.timeout(60000)]) });
  if (!response.ok || !response.body) throw new Error(`Downloads for Serena are unavailable (HTTP ${response.status})`);
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of response.body) {
    total += chunk.byteLength;
    if (total > limit) throw new Error('Serena download exceeds the supported size');
    chunks.push(Buffer.from(chunk));
  }
  return Buffer.concat(chunks, total);
}

export function latestStableSerena(data: unknown): string {
  const releases = (data as { releases?: Record<string, unknown> })?.releases;
  const available = Object.entries(releases ?? {}).filter(([version, files]) => stableVersion.test(version) &&
    Array.isArray(files) && files.some(file => file?.yanked === false))
    .map(([version]) => version).sort(new Intl.Collator('en', { numeric: true }).compare).at(-1);
  if (!available) throw new Error('No stable Serena release was found on PyPI');
  return available;
}

async function readSerenaManifest(manifest: string): Promise<WindowsSerenaRelease | null> {
  const info = await optionalStat(manifest);
  if (!info) return null;
  if (!info.isFile() || info.nlink !== 1 || info.size > 16384) throw new Error('Invalid Windows Serena installation metadata');
  const entry: Partial<WindowsSerenaRelease> = JSON.parse(await readFile(manifest, 'utf8'));
  if (entry?.schemaVersion !== 1 || entry.platform !== 'windows-x64' || typeof entry.version !== 'string' ||
      typeof entry.release !== 'string' || !stableVersion.test(entry.version) ||
      !releaseName.test(entry.release) || !entry.release.startsWith(`release-${entry.version}.`))
    throw new Error('Invalid Windows Serena installation metadata');
  const pythonVersion = typeof entry.pythonVersion === 'string' && /^3\.13\.\d+$/.test(entry.pythonVersion) ? entry.pythonVersion : undefined;
  return { schemaVersion: entry.schemaVersion, platform: entry.platform, version: entry.version, release: entry.release,
    ...(pythonVersion ? { pythonVersion } : {}) };
}

export async function activeWindowsSerena(storage: NativePrivateStorage): Promise<WindowsSerenaRelease | null> {
  const manifest = path.join(storage.root, activeName);
  if (!await optionalStat(manifest)) return null;
  await storage.assertPrivate(manifest, 'file');
  return readSerenaManifest(manifest);
}

export async function windowsSerenaInventory(gestaltHome: string) {
  const root = path.join(gestaltHome, 'serena');
  const info = await optionalStat(root);
  if (!info?.isDirectory()) return null;
  const entry = await readSerenaManifest(path.join(root, activeName));
  if (!entry) return null;
  const { directory, uv, python } = serenaReleasePaths(root, entry);
  if (!(await optionalStat(directory))?.isDirectory() || !(await optionalStat(uv))?.isFile() || !(await optionalStat(python))?.isFile())
    throw new Error('Windows Serena installation files are missing');
  return { version: entry.version, uv: uvVersion, python: entry.pythonVersion ?? '3.13' };
}

export async function installedWindowsSerena(context: SetupContext) {
  const root = path.join(context.paths.gestaltHome, 'serena');
  if (!await optionalStat(root)) return null;
  const storage = await context.storage(root);
  const active = await activeWindowsSerena(storage);
  return active && { storage, active, files: serenaReleasePaths(root, active) };
}

export async function verifyWindowsSerena(context: SetupContext, storage: NativePrivateStorage, entry: WindowsSerenaRelease) {
  const files = serenaReleasePaths(storage.root, entry);
  await storage.assertPrivate(files.python, 'file');
  await storage.assertPrivate(files.uv, 'file');
  await storage.assertPrivate(files.pythonInstallDir, 'directory');
  const metadata = await context.run(files.python, ['-I', '-B', '-c',
    'import importlib.metadata as m, json, platform; print(json.dumps([m.version("serena-agent"), platform.python_version()]))'],
  { capture: true, timeoutMs: 10000 });
  const [version, python] = JSON.parse(metadata) as [unknown, unknown];
  if (version !== entry.version || typeof python !== 'string' || !/^3\.13\.\d+$/.test(python))
    throw new Error('Installed Serena or Python version differs from the active release');
  const uv = (await context.run(files.uv, ['--version'], { capture: true, timeoutMs: 10000 })).trim();
  if (uv !== `uv ${uvVersion}` && !uv.startsWith(`uv ${uvVersion} (`)) throw new Error('Installed uv version differs from the supported release');
  return { ...files, version: entry.version, pythonVersion: python, uvVersion };
}

async function registerSerena(context: SetupContext): Promise<void> {
  const storage = await context.storage(context.paths.codexHome);
  const release = await acquireSetupGate(storage);
  try {
    const config = await readProfile(path.join(storage.root, 'config.toml'));
    const servers = parse(config?.bytes.toString('utf8') ?? '').mcp_servers;
    if (servers && typeof servers === 'object' && Object.hasOwn(servers, 'serena')) {
      await context.log('keeping the existing Codex MCP configuration for serena');
      return;
    }
    // This is a regular user-configured MCP server. Keep Codex's normal
    // approval behavior and preserve an existing user entry of the same name.
    await context.run('codex', ['mcp', 'add', 'serena', '--env', `CODEX_HOME=${storage.root}`, '--env',
      `GESTALT_HOME=${context.paths.gestaltHome}`, '--', process.execPath, context.paths.manager, 'serena', 'mcp', '--cwd', '.'],
      { timeoutMs: 30000 });
  } finally { if (context.canRollback()) await release(); }
}

async function provision(context: SetupContext, storage: NativePrivateStorage, entry: WindowsSerenaRelease): Promise<void> {
  const files = serenaReleasePaths(storage.root, entry);
  const archive = path.join(files.directory, 'uv.zip');
  const state = path.join(files.directory, 'prepare');
  const systemRoot = context.environment.SystemRoot ?? context.environment.SYSTEMROOT;
  if (!systemRoot || !path.isAbsolute(systemRoot)) throw new Error('Windows SystemRoot is unavailable');
  const tar = path.join(systemRoot, 'System32', 'tar.exe');
  await context.require(tar);
  await context.log(`downloading uv ${uvVersion} for Windows x64`);
  const bytes = await download(context, uvUrl, 32 * 1024 * 1024);
  if (createHash('sha256').update(bytes).digest('hex') !== uvDigest) throw new Error('Windows uv release checksum mismatch');
  await writeFile(archive, bytes, { flag: 'wx', mode: 0o600 });
  // Extract only the required tools from the pinned archive.
  await context.run(tar, ['-xf', archive, '-C', files.directory, 'uv.exe', 'uvx.exe'], { timeoutMs: 30000 });
  await unlink(archive);
  await storage.assertPrivate(files.uv, 'file');
  await storage.createDirectory(files.pythonInstallDir);
  await storage.createDirectory(state);
  const environment = serenaEnvironment(context.environment, files.uv, files.pythonInstallDir, state);
  const provisioning = { ...environment, UV_PYTHON_DOWNLOADS: undefined };
  await context.log(`installing Python 3.13 and Serena ${entry.version}`);
  await context.run(files.uv, ['--no-config', 'venv', '--python', '3.13', '--managed-python', path.join(files.directory, 'venv')],
    { environment: provisioning, timeoutMs: 120000 });
  await context.run(files.uv, ['--no-config', 'pip', 'install', '--python', files.python, '--link-mode', 'copy',
    '--index-url', 'https://pypi.org/simple', `serena-agent==${entry.version}`], { environment: provisioning, timeoutMs: 120000 });
  const runtime = await verifyWindowsSerena(context, storage, entry);
  const report = await probeSerena(context, files.python, environment, null);
  if (!report.connected) throw new Error(`Serena ${entry.version} did not pass the MCP probe (${report.reason})`);
  await rm(state, { recursive: true });
  entry.pythonVersion = runtime.pythonVersion;
}

export async function installWindowsSerena(context: SetupContext, requested: string | null, prune = false): Promise<void> {
  if (process.arch !== 'x64') throw new Error('Managed Windows Serena requires Windows x64');
  const root = path.join(context.paths.gestaltHome, 'serena');
  const storage = await context.storage(root);
  const lock = await storage.acquireLock(path.join(root, '.install.lock'));
  let candidate: string | undefined;
  try {
    let active = await activeWindowsSerena(storage);
    const version = requested === 'latest'
      ? latestStableSerena(JSON.parse((await download(context, 'https://pypi.org/pypi/serena-agent/json', 4 * 1024 * 1024)).toString()))
      : requested ?? active?.version ?? defaultSerenaVersion;
    if (active?.version === version) {
      try { await verifyWindowsSerena(context, storage, active); }
      catch (error) {
        if (!context.canRollback()) throw error;
        active = null;
      }
    }
    if (active?.version !== version) {
      const release = `release-${version}.${randomUUID().replaceAll('-', '')}`;
      const entry: WindowsSerenaRelease = { schemaVersion: 1, platform: 'windows-x64', version, release };
      await storage.createDirectory(path.join(root, release));
      candidate = path.join(root, release);
      await provision(context, storage, entry);
      context.check();
      // Publication can fail during lock cleanup after the rename has committed.
      // Keep the validated release once publication has been attempted.
      candidate = undefined;
      await storage.replaceFile(path.join(root, activeName), Buffer.from(JSON.stringify(entry) + '\n'));
      active = entry;
    }
    context.check();
    await registerSerena(context);
    if (prune) {
      for (const entry of await readdir(root, { withFileTypes: true })) {
        if (!entry.isDirectory() || !releaseName.test(entry.name) || entry.name === active.release) continue;
        context.check();
        const directory = path.join(root, entry.name);
        await storage.assertPrivate(directory, 'directory');
        await rm(directory, { recursive: true });
      }
    }
    await context.log(`Serena ${version} installed`);
  } finally {
    if (context.canRollback()) {
      try { if (candidate) await rm(candidate, { recursive: true }); }
      finally { await lock.release(); }
    }
  }
}
