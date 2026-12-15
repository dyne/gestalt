import path from 'node:path';
import type { Environment } from '../contracts.ts';

export function codexNpmBin(gestaltHome: string): string {
  return path.join(gestaltHome, 'codex-cli', 'node_modules', '.bin');
}

/** Match the PATH and homes that Gestalt passes to interactive Codex. */
export function codexLaunchEnvironment(environment: Environment, { codexHome, gestaltHome }: {
  codexHome: string; gestaltHome: string;
}): Environment {
  const inherited = { ...environment };
  const keys = Object.keys(inherited).filter(key => process.platform === 'win32' ? key.toUpperCase() === 'PATH' : key === 'PATH');
  if (keys.length > 1) throw new Error('Ambiguous case aliases for PATH');
  const operatorPath = keys[0] ? inherited[keys[0]] : undefined;
  for (const key of keys) delete inherited[key];
  const prefix = [...(process.platform === 'win32' && environment.SystemRoot ? [path.join(environment.SystemRoot, 'System32/WindowsPowerShell/v1.0')] : []),
    codexNpmBin(gestaltHome), path.join(gestaltHome, 'bin'), path.join(codexHome, 'bin')].join(path.delimiter);
  const selected = operatorPath === prefix || operatorPath?.startsWith(prefix + path.delimiter)
    ? operatorPath : operatorPath ? prefix + path.delimiter + operatorPath : prefix;
  return { ...inherited, CODEX_HOME: codexHome, GESTALT_HOME: gestaltHome, PATH: selected };
}
