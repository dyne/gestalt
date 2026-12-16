import { readFile, writeFile } from 'node:fs/promises';

const file = new URL('../public/gestalt', import.meta.url);
const source = await readFile(new URL('../src/cli/runtime/skill-manifest.mjs', import.meta.url), 'utf8');
const manager = await readFile(file, 'utf8');
const begin = '// BEGIN GENERATED SKILL MANIFEST';
const end = '// END GENERATED SKILL MANIFEST';
const start = manager.indexOf(begin);
const stop = manager.indexOf(end);
if (start < 0 || stop < start || start !== manager.lastIndexOf(begin) || stop !== manager.lastIndexOf(end))
  throw new Error('Expected exactly one skill manifest block in public/gestalt');
const generated =
  manager.slice(0, start + begin.length) +
  '\n' +
  source.replace(/^export function /gm, 'function ') +
  manager.slice(stop);
if (generated !== manager) {
  if (process.argv.includes('--check'))
    throw new Error('Run npm run generate:manifest to refresh public/gestalt');
  await writeFile(file, generated);
}
