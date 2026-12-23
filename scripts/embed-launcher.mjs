// Maintain the single-file distribution without a runtime dependency on src/.
// Only annotated common code is copied. Each platform supplies its own adapters.
import { readFile, writeFile } from 'node:fs/promises';

const file = new URL('../public/gestalt', import.meta.url);
const source = (name) => readFile(new URL('../src/cli/' + name + '.mjs', import.meta.url), 'utf8');
const parts = new Map([
  ['skill-manifest', (await source('runtime/skill-manifest')).replace(/^export function /gm, 'function ')],
]);

for (const name of [
  'runtime/scratch-owner',
  'runtime/skills-owner',
  'runtime/capabilities',
  'runtime/git-identity',
  'runtime/approvals',
  'setup/configuration',
  'setup/retirement',
]) {
  const code = await source(name);
  const blocks = [...code.matchAll(/^\/\/ BEGIN SHARED ([\w-]+)\n([\s\S]*?)^\/\/ END SHARED \1$/gm)];
  if (!blocks.length || code.match(/^\/\/ (?:BEGIN|END) SHARED /gm)?.length !== blocks.length * 2)
    throw Error('Unpaired shared regions in ' + name);
  for (const [, id, body] of blocks) {
    if (parts.has(id)) throw Error('Duplicate shared region ' + id);
    parts.set(id, body);
  }
}

const launcher = await readFile(file, 'utf8');
if (launcher.match(/^\/\/ (?:BEGIN|END) GENERATED /gm)?.length !== parts.size * 2)
  throw Error('Unexpected generated region count in public/gestalt');
const generated = launcher.replace(
  /^(\/\/ BEGIN GENERATED ([\w-]+)\n)[\s\S]*?^(\/\/ END GENERATED \2)$/gm,
  (_, start, id, end) => {
    const body = parts.get(id);
    if (!body) throw Error('Unknown or repeated generated region ' + id);
    parts.delete(id);
    return start + body + end;
  },
);
if (parts.size) throw Error('Missing generated regions: ' + [...parts.keys()].join(', '));
if (generated !== launcher) {
  if (process.argv.includes('--check'))
    throw Error('Run npm run generate:launcher to refresh public/gestalt');
  await writeFile(file, generated);
}
