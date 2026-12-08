import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {mkdir, writeFile} from 'node:fs/promises';
import {join} from 'node:path';

// Generate the exact preparation program with its shared source policy,
// without dispatching a manager command or starting a runtime.
export function serenaPreparation(source) {
  const entry = '\nmain "$@"\n';
  assert.ok(source.endsWith(entry));
  return execFileSync('bash', [], {
    input: source.slice(0, -entry.length) + '\nserena_workspace_prepare\n', encoding: 'utf8'
  });
}

export async function stubGitignoreParser(stubs) {
  const directory = join(stubs, 'serena/util');
  await mkdir(directory, {recursive: true});
  await writeFile(join(directory, 'file_system.py'), 'class GitignoreParser:\n    pass\n');
}
