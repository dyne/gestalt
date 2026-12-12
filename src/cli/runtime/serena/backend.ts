import { opendir, realpath, stat } from 'node:fs/promises';
import path from 'node:path';
import type { Environment } from '../../contracts.ts';
import type { SetupContext } from '../../setup/context.ts';

declare const GESTALT_BUILD_SOURCE_EXCLUSIONS: string[];
const sharedExclusions = typeof GESTALT_BUILD_SOURCE_EXCLUSIONS === 'undefined' ? [] : GESTALT_BUILD_SOURCE_EXCLUSIONS;
const sourceExtensions = new Set('.py .js .jsx .ts .tsx .go .rs .c .cpp .cc .h .hpp .java .cs .rb .php .swift .kt .kts .scala .ex .exs .clj .dart .lua .sh'.split(' '));
const excludedDirectories = new Set(['.git', '.gestalt', '.serena', '.venv', 'node_modules', 'vendor', 'dist', 'build', 'venv',
  ...sharedExclusions.filter(name => !name.includes('/')).map(name => name.toLowerCase())]);
const excludedSuffixes = sharedExclusions.filter(name => name.includes('/')).map(name => '/' + name.toLowerCase());

export async function canonicalSerenaWorkspace(directory: string): Promise<string> {
  const workspace = await realpath(directory);
  if (!(await stat(workspace)).isDirectory()) throw new Error('Serena --cwd requires an existing directory');
  return workspace;
}

async function sourceFile(workspace: string): Promise<string | null> {
  const directories = [workspace];
  let budget = 1000;
  for (const directory of directories) {
    if (--budget < 0) break;
    for await (const entry of await opendir(directory)) {
      if (--budget < 0) return null;
      const file = path.join(directory, entry.name);
      if (entry.isFile() && sourceExtensions.has(path.extname(entry.name).toLowerCase()))
        return path.relative(workspace, file).split(path.sep).join('/');
      if (entry.isDirectory() && !excludedDirectories.has(entry.name.toLowerCase()) &&
          !excludedSuffixes.some(suffix => file.split(path.sep).join('/').toLowerCase().endsWith(suffix))) directories.push(file);
    }
  }
  return null;
}

// Use the Python entry point so Serena does not depend on a PATH lookup or on
// the generated console-script launcher. Serena 2 needs the tools interface.
const entrypoint = String.raw`
import sys
from importlib.metadata import entry_points
if sys.argv[1] == 'start-mcp-server':
    from serena.config.serena_config import SerenaConfig
    if hasattr(SerenaConfig, 'agent_interface'):
        sys.argv.extend(['--agent-interface', 'tools'])
sys.argv[0] = 'serena'
sys.exit(next(iter(entry_points(group='console_scripts', name='serena'))).load()())
`;

export function serenaArguments(...args: string[]): string[] {
  return ['-I', '-B', '-c', entrypoint, ...args];
}

function serverArguments(workspace: string | null): string[] {
  return ['start-mcp-server', '--context', 'codex', '--mode', 'editing',
    '--enable-web-dashboard', 'false', '--open-web-dashboard', 'false', '--enable-gui-log-window', 'false',
    ...(workspace ? ['--project', workspace] : [])];
}

export function mcpArguments(workspace: string): string[] {
  return serenaArguments(...serverArguments(workspace));
}

export function serenaEnvironment(environment: Environment, uv: string, pythonInstallDir: string, state: string): Environment {
  const originalPath = Object.entries(environment).find(([key]) => key.toUpperCase() === 'PATH')?.[1];
  const variables: Environment = {
    PATH: [path.dirname(uv), originalPath].filter(Boolean).join(path.delimiter),
    SERENA_HOME: path.join(state, 'home'),
    UV_CACHE_DIR: path.join(state, 'uv-cache'),
    UV_TOOL_DIR: path.join(state, 'uv-tools'),
    UV_TOOL_BIN_DIR: path.join(state, 'uv-bin'),
    UV_PYTHON_INSTALL_DIR: pythonInstallDir,
    UV_PYTHON_DOWNLOADS: 'never',
  };
  return { ...Object.fromEntries(Object.entries(environment).filter(([key]) => !Object.hasOwn(variables, key.toUpperCase()))), ...variables };
}

const probeProgram = String.raw`
import asyncio, json, os, sys
from mcp import ClientSession, StdioServerParameters
from mcp.client.stdio import stdio_client
args, workspace, target, timeout = json.loads(sys.argv[1])
report = dict(installed=True, connected=False, projectReady=False if workspace else None, reason='connection-failed')

async def probe():
    parameters = StdioServerParameters(command=sys.executable, args=args, cwd=workspace or None, env=dict(os.environ))
    async with stdio_client(parameters) as (reader, writer):
        async with ClientSession(reader, writer) as session:
            await session.initialize()
            catalog = {tool.name: tool.model_dump(by_alias=True).get('inputSchema') for tool in (await session.list_tools()).tools}
            if not all(isinstance(catalog.get(name), dict) for name in ('get_symbols_overview', 'find_symbol', 'replace_symbol_body')):
                report['reason'] = 'tool-catalog-incomplete'
                return
            report.update(connected=True, reason='connected')
            if not workspace:
                return
            if not target:
                report['reason'] = 'no-supported-source-within-probe-limit'
                return
            report['reason'] = 'language-service-failed'
            result = await session.call_tool('get_symbols_overview', arguments={'relative_path': target})
            if result.model_dump(by_alias=True).get('isError'):
                return
            for content in result.content:
                if getattr(content, 'type', None) != 'text':
                    continue
                try:
                    value = json.loads(content.text)
                except ValueError:
                    continue
                if isinstance(value, list) or isinstance(value, dict) and 'error' not in value:
                    report.update(projectReady=True, reason='ready')
                    break

try:
    asyncio.run(asyncio.wait_for(probe(), timeout / 1000))
except TimeoutError:
    report['reason'] = 'language-service-timeout' if report['connected'] else 'connection-timeout'
except Exception as error:
    print('Serena probe: ' + str(error), file=sys.stderr)
print(json.dumps(report), flush=True)
`;

export interface SerenaReport {
  installed: boolean;
  connected: boolean;
  projectReady: boolean | null;
  reason: string;
}

export async function probeSerena(context: SetupContext, python: string, environment: Environment,
  workspace: string | null): Promise<SerenaReport> {
  const timeout = Number(context.environment.GESTALT_SERENA_DOCTOR_TIMEOUT_MS ?? 30000);
  if (!Number.isInteger(timeout) || timeout < 100 || timeout > 60000) throw new Error('Serena doctor timeout must be 100..60000 ms');
  const target = workspace && await sourceFile(workspace);
  const options = [serenaArguments(...serverArguments(workspace)), workspace, target, timeout];
  const output = await context.run(python, ['-I', '-B', '-c', probeProgram, JSON.stringify(options)], {
    environment, capture: true, timeoutMs: timeout + 5000,
  });
  const report: Partial<SerenaReport> = JSON.parse(output.trim());
  if (!report || report.installed !== true || typeof report.connected !== 'boolean' ||
      (typeof report.projectReady !== 'boolean' && report.projectReady !== null) || typeof report.reason !== 'string')
    throw new Error('Serena returned an invalid health report');
  return { installed: true, connected: report.connected, projectReady: report.projectReady, reason: report.reason };
}
