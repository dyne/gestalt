#!/usr/bin/env node
import { chmod, mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { build } from 'esbuild';
import { managerHelp, managerSourceExclusions, managerVersion } from './manager-metadata.mjs';

export async function buildCli(root, output = join(root, 'dist/cli/gestalt.mjs')) {
  const source = await readFile(join(root, 'public/gestalt'), 'utf8');
  const notices = await Promise.all(['tuiuiu.js', 'yaml'].map(async dependency => {
    const license = await readFile(join(root, 'node_modules', dependency, 'LICENSE'), 'utf8');
    return `/*! ${dependency}\n${license}*/`;
  }));
  // This is an unchanged Unix backend, distinct from the Node entry. Public
  // bin/npm cutover remains a later packaging gate.
  const legacy = join(dirname(output), 'legacy/gestalt');
  await mkdir(dirname(legacy), { recursive: true });
  await writeFile(legacy, source, { mode: 0o755 });
  await chmod(legacy, 0o755);
  await build({
    absWorkingDir: root,
    entryPoints: [join(root, 'src/cli/main.ts')], outfile: output,
    bundle: true, platform: 'node', target: 'node24', format: 'esm',
    // The YAML Node export uses CommonJS for its built-in process import.
    banner: { js: [`// GESTALT_CLI_VERSION='${managerVersion(source)}'`, `// GESTALT_UPDATED_MANAGER_API='1'`, ...notices,
      "import { createRequire as bundledCreateRequire } from 'node:module';",
      'const require = bundledCreateRequire(import.meta.url);'].join('\n') },
    define: { GESTALT_BUILD_VERSION: JSON.stringify(managerVersion(source)), GESTALT_BUILD_HELP: JSON.stringify(managerHelp(source)),
      GESTALT_BUILD_ORG_PLAN_GOAL: JSON.stringify(/^readonly GESTALT_ORG_PLAN_GOAL='([^']+)'$/m.exec(source)[1]),
      GESTALT_BUILD_SOURCE_EXCLUSIONS: JSON.stringify(managerSourceExclusions(source)) },
  });
  await chmod(output, 0o755);
  return output;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  buildCli(dirname(dirname(fileURLToPath(import.meta.url)))).then(output => console.log(output)).catch(error => {
    console.error(`build-cli: ${error.message}`); process.exitCode = 1;
  });
}
