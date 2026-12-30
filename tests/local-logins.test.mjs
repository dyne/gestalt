import assert from 'node:assert/strict';
import test from 'node:test';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { buildCli } from '../scripts/build-cli.mjs';

test('npm and standalone share local logins, separate homes and reject stale selections', {
  skip: process.platform === 'win32',
}, async t => {
  const root = resolve(import.meta.dirname, '..');
  const home = await mkdtemp(join(tmpdir(), 'gestalt-logins-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const cli = await buildCli(root, join(home, 'lib/gestalt.mjs'));
  const standalone = join(root, 'public/gestalt');
  const base = join(home, '.codex-gestalt');
  const bin = join(home, 'bin');
  const runtime = join(home, '.gestalt/runtime/context-mode');
  for (const dir of [base, bin, runtime]) await mkdir(dir, { recursive: true });
  await writeFile(join(bin, 'package.json'), '{"type":"commonjs"}');
  await writeFile(join(base,'config.toml'), 'model="example"\n');
  await writeFile(join(base,'signed-in'), 'default');
  await writeFile(join(runtime,'.context-mode-prepared.json'), JSON.stringify({
    packageVersion:'1', nodeModulesAbi:process.versions.modules, platform:process.platform, arch:process.arch,
  }));
  for (const file of ['cli.bundle.mjs','server.bundle.mjs']) await writeFile(join(runtime,file),'');
  await writeFile(join(bin,'codex'), `#!/usr/bin/env node
const fs = require('node:fs');
const home = process.env.CODEX_HOME;
const [cmd,sub] = process.argv.slice(2);
if (cmd === 'plugin') console.log(JSON.stringify([{name:'gestalt',version:'1'},{name:'context-mode',version:'1',enabled:false}]));
else if (cmd === 'mcp') console.log(JSON.stringify({enabled:true,command:'node',args:[home+'/bin/context-mode-mcp.mjs']}));
else if (cmd === 'login' && sub === 'status') process.exitCode = fs.existsSync(home+'/signed-in') ? 0 : 1;
else if (cmd === 'login' && sub === '--device-auth') fs.writeFileSync(home+'/signed-in', 'work');
else if (cmd === 'logout') fs.unlinkSync(home+'/signed-in');
else if (cmd === '--version') console.log(home);
else process.exitCode = 2;
`,{mode:0o755});
  const env = { HOME:home, PATH:bin+':'+process.env.PATH };
  const run = async (entry,...args) => (await promisify(execFile)(entry,args,{env,cwd:home})).stdout.trim();
  assert.equal(await run(cli,'cli','--account','list'),'default\tactive');
  await run(cli,'cli','--account','work','login','--device-auth');
  const rows = JSON.parse(await run(standalone,'cli','--account','list','--json')).accounts;
  assert.deepEqual(rows.map(row=>[row.label,row.status]),[['default','active'],['work','active']]);
  const named = base+'.accounts/work';
  assert.equal(await run(cli,'cli','--account=work','--version'),named);
  assert.equal(await run(standalone,'cli','--account','work','--','--version'),named);
  assert.equal(await run(standalone,'__local-login','resolve','work',rows[1].accountRef),named);
  await assert.rejects(run(standalone,'__local-login','resolve','work','stale'));
  await assert.rejects(run(cli,'cli','--account','../outside','login'));
  await run(cli,'cli','--account','work','logout');
  await assert.rejects(run(cli,'cli','--account','work','--version'),/Signed out/);
  assert.equal(await readFile(join(base,'signed-in'),'utf8'),'default');
  await symlink(base,base+'.accounts/link');
  await assert.rejects(run(cli,'cli','--account','link','--version'));
  await mkdir(join(home,'.gestalt/account-management'));
  await writeFile(join(home,'.gestalt/account-management/configured'),'');
  await assert.rejects(run(cli,'cli','--account','list'),/DOWNGRADE_DENIED/);
});
