import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { chmod, lstat, mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Writable } from 'node:stream';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { TerminalSimulator } from 'tuiuiu.js/testing';
import { setupPaths } from '../src/cli/setup/context.ts';
import { checkSkillProfileDirectories } from '../src/cli/skill-profiles/directories.ts';
import { FileSkillProfiles } from '../src/cli/skill-profiles/store.ts';
import { installedActivation, skillCatalog } from '../src/cli/skill-profiles/catalog.ts';
import { skillLaunchOptions } from '../src/cli/skill-profiles/launch-options.ts';
import { profileSkillRules, reconcileSkills } from '../src/cli/skill-profiles/model.ts';
import { editProfiles, pickProfile } from '../src/cli/skill-profiles/tui.ts';
import { parseProfileYaml, serializeProfileYaml } from '../src/cli/skill-profiles/yaml.ts';

test('activation follows each installed Agents release and cannot grant host capabilities', async t => {
  const home = await mkdtemp(path.join(tmpdir(), 'gestalt-activation-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const root = path.join(home, 'plugins/cache/dyne-gestalt-agents/gestalt/3.0.0');
  await mkdir(root, { recursive: true });
  const entry = (base, name) => ({ name: 'gestalt:' + name, path: path.join(base, 'skills', name, 'SKILL.md'), enabled: true });
  const catalog = { warnings: [], skills: [entry(root, 'future'), entry(root, 'serena'), entry(home, 'coding')] };
  const enabled = async () => profileSkillRules((await installedActivation(home, catalog)).skills).rules.map(r => r.enabled);
  assert.deepEqual(await enabled(), [true, false, true]);
  const file = path.join(root, 'skill-activation.json');
  await writeFile(file, JSON.stringify({ schemaVersion: 1, conditional: ['gestalt:future', 'gestalt:coding'] }));
  assert.deepEqual(await enabled(), [false, false, true]);
  await writeFile(file, JSON.stringify({ schemaVersion: 1, conditional: ['gestalt:future', 'gestalt:future'] }));
  await assert.rejects(enabled, /Invalid Gestalt activation/);
});

function mockTerminal(t, columns, rows) {
  const terminal = new TerminalSimulator(columns, rows);
  const stdin = Object.assign(new EventEmitter(), { isTTY: true, isRaw: false,
    setRawMode(value) { this.isRaw = value; return this; }, pause() {}, resume() {}, setEncoding() {} });
  const stdout = Object.assign(new Writable({ write(bytes, _encoding, done) {
    terminal.write(bytes.toString());
    done();
  } }), { columns, rows, isTTY: true, getColorDepth: () => 24, hasColors: () => true });
  t.mock.getter(process, 'stdin', () => stdin);
  t.mock.getter(process, 'stdout', () => stdout);
  const press = key => stdin.emit('data', Buffer.from(key));
  async function frame(pattern) {
    for (let attempt = 0; attempt < 50; attempt++) {
      const screen = terminal.getScreenString();
      if (pattern.test(screen)) return screen;
      await delay(20);
    }
    assert.match(terminal.getScreenString(), pattern);
  }
  return { press, frame };
}

for (const [columns, rows] of [[112, 28], [80, 24], [52, 16]]) test(`the skill editor toggles, filters, and saves profiles at ${columns}×${rows}`, { timeout: 8000 }, async t => {
  const { press, frame } = mockTerminal(t, columns, rows);
  const profiles = new Map();
  const skills = [
    { name: 'Atlas', path: path.resolve('atlas/SKILL.md'), enabled: false },
    { name: 'Compass', path: path.resolve('compass/SKILL.md'), enabled: true },
  ];
  const editor = editProfiles({ list: async () => ({ profiles: [...profiles.values()], warnings: [] }),
    discover: async () => ({ skills, warnings: [] }), defaults: async () => undefined,
    save: async profile => { profiles.set(profile.name, profile); }, delete: async name => profiles.delete(name) });
  try {
    await frame(/› \[ \] Atlas/);
    if (columns >= 90) {
      await frame(/Atlas · Disabled/);
      press('\t');
      await frame(/› Open or create a profile/);
      press('\t');
      await frame(/› \[ \] Atlas/);
    }
    press(' ');
    await frame(/› \[x\] Atlas/);
    press('\x1b[B');
    await frame(/› \[x\] Compass/);
    press(' ');
    await frame(/› \[ \] Compass/);
    assert.equal(profiles.size, 0);

    press('/');
    await frame(/Filter skills/);
    press('compass');
    press('\r');
    assert.doesNotMatch(await frame(/Filter: compass/), /Atlas/);
    press('\x13');
    await frame(/Save as/);
    press('team');
    press('\r');
    assert.match(await frame(/Saved team\./), /Space Toggle/);
    assert.deepEqual(profiles.get('team').skills, [{ ...skills[0], enabled: true }, { ...skills[1], enabled: false }]);

    press('\x1b');
    await frame(/› \[x\] Atlas/);
    press('\x0f');
    await frame(/› team/);
    press('\x1b[A');
    await frame(/› New profile/);
    press('\r');
    await frame(/› \[ \] Atlas/);
    press('\x0f');
    await frame(/› New profile/);
    press('\x1b[B');
    await frame(/› team/);
    press('\r');
    await frame(/› \[x\] Atlas/);
    press(' ');
    await frame(/› \[ \] Atlas/);
    press('\x13');
    await frame(/Saved team\./);
    assert.deepEqual(profiles.get('team').skills.map(skill => skill.enabled), [false, false]);
    press('\x1b');
    await editor;
  } finally { press('\x03'); }
});

test('a custom home imports a named profile only as a draft until explicitly saved', { timeout: 8000 }, async t => {
  const { press, frame } = mockTerminal(t, 80, 24);
  const skill = { name: 'Atlas', path: path.resolve('atlas/SKILL.md'), enabled: true };
  const writes = [], reads = [];
  const editor = editProfiles({
    list: async () => ({ profiles: [], warnings: [] }),
    defaults: async () => undefined,
    discover: async () => ({ skills: [{ ...skill, enabled: false }], warnings: [] }),
    fromDefault: async name => { reads.push(name); return { name, skills: [skill], browser: true }; },
    save: async profile => { writes.push(profile); }, delete: async () => false,
  });
  try {
    await frame(/Empty home/);
    assert.deepEqual(reads, []);
    press('\x0f');
    await frame(/› New profile/);
    press('\x1b[B');
    await frame(/› Import from/);
    press('\r');
    await frame(/Profile in/);
    press('source');
    press('\r');
    await frame(/Imported source as a draft/);
    assert.deepEqual(reads, ['source']);
    assert.deepEqual(writes, []);
    press('\x13');
    await frame(/Save as/);
    press('destination');
    press('\r');
    await frame(/Saved destination/);
    assert.deepEqual(writes, [{ name: 'destination', skills: [skill], browser: true }]);
    press('\x1b');
    await editor;
  } finally { press('\x03'); }
});

for (const sandbox of ['elevated', 'mxc', 'cancel']) test(`the Windows profile picker handles ${sandbox}`, { timeout: 8000 }, async t => {
  const { press, frame } = mockTerminal(t, 52, 16);
  const profile = { name: 'work', skills: [] };
  const picker = pickProfile({ profiles: [profile], warnings: [] }, true);
  try {
    await frame(/› work/);
    press('\r');
    assert.match(await frame(/› Elevated \(default\)/), /broad filesystem reads/);
    if (sandbox === 'mxc') {
      press('\x1b[B');
      await frame(/› MXC \(experimental\)/);
    }
    press(sandbox === 'cancel' ? '\x1b' : '\r');
    assert.deepEqual(await picker, sandbox === 'cancel' ? undefined : { kind: 'profile', profile, windowsSandbox: sandbox });
  } finally { press('\x03'); }
});

test('Mobile v1 and v2 YAML round-trip without losing browser consent or disabled skills', () => {
  const skill = { name: 'calendar', path: path.resolve('skills/calendar/SKILL.md'), enabled: false };
  for (const browser of [undefined, false, true]) {
    const capabilities = browser === undefined ? '' : `capabilities:\n  playwright:\n    enabled: ${browser}\n`;
    const source = `version: ${browser === undefined ? 1 : 2}\nname: work\nskills:\n` +
      `  - name: calendar\n    path: ${JSON.stringify(skill.path)}\n    enabled: false\n${capabilities}`;
    const expected = { name: 'work', skills: [skill], ...(browser === undefined ? {} : { browser }) };
    assert.deepEqual(parseProfileYaml(source), expected);
    assert.deepEqual(parseProfileYaml(serializeProfileYaml(expected)), expected);
    assert.throws(() => parseProfileYaml(`${source}name: second\n`), /Invalid skill profile YAML/);
  }
});

test('profiles rebind updated plugin skills, retain missing entries, and leave managed capabilities alone', () => {
  const skill = (name, file, enabled = false) => ({ name, path: path.resolve(file), enabled });
  const old = skill('writing', 'plugins/cache/example/writing/1/skills/writing/SKILL.md', true);
  const current = skill('writing', 'plugins/cache/example/writing/2/skills/writing/SKILL.md');
  const missing = skill('missing', 'skills/absent/SKILL.md', true);
  const fresh = skill('fresh', 'skills/fresh/SKILL.md', true);
  const fixed = skill('gestalt:using-gestalt', 'skills/gestalt/SKILL.md');
  const browser = skill('gestalt:playwright', 'skills/playwright/SKILL.md');
  const discovered = [current, fresh, fixed, browser];
  const reconciled = reconcileSkills(discovered, [old, missing]);
  assert.deepEqual(reconciled.skills, [{ ...current, enabled: true }, { ...fresh, enabled: false }]);
  assert.deepEqual(reconciled.missing, [{ ...missing, enabled: false }]);
  assert.deepEqual(profileSkillRules(discovered, [old, missing]).rules, [
    { path: current.path, enabled: true }, { path: fresh.path, enabled: false }, { path: fixed.path, enabled: true },
  ]);
  assert.deepEqual(profileSkillRules(discovered), {
    rules: discovered.map(({ path }) => ({ path, enabled: path === fixed.path })), missing: [],
  });
});

test('plugin upgrades reserve exact matches and reject competing stale choices', () => {
  const skill = (version, enabled) => ({ name: 'editor', enabled,
    path: path.resolve(`plugins/cache/example/pkg/${version}/skills/editor/SKILL.md`) });
  const a = skill('1', true), b = skill('2', false), current = skill('3', true);
  for (const stale of [[a, b], [b, a]]) {
    const { skills, missing } = reconcileSkills([current], stale);
    assert.deepEqual(skills, [skill('3', false)]);
    assert.equal(missing.length, 2);
  }
  assert.deepEqual(reconcileSkills([b], [a, b]), { skills: [b], missing: [skill('1', false)] });
  assert.equal(reconcileSkills([b, current], [a]).skills.some(s => s.enabled), false);
});

test('launch strips Gestalt options and keeps native workspace, config and command boundaries', () => {
  const cwd = path.resolve('workspace');
  const nativeArgs = ['--', '-C', 'sub', '-p', 'codex', '-c', 'model="custom"', 'resume', '--', 'literal'];
  const prepared = skillLaunchOptions(['--skill-profile=work', ...nativeArgs], cwd);
  assert.equal(prepared.profile, 'work');
  assert.equal(prepared.cwd, path.join(cwd, 'sub'));
  assert.deepEqual(prepared.discovery, ['--profile', 'codex', '-c', 'model="custom"']);
  assert.deepEqual(prepared.argv, nativeArgs);
  for (const options of [['exec'], ['--help'], ['--remote', 'ws://localhost:1234'], ['--no-skill-profile'], ['-c', 'skills.config=[]']])
    assert.equal(skillLaunchOptions(options, cwd).prompt, false);
  assert.equal(skillLaunchOptions([], cwd).prompt, true);
  for (const options of [['-c', 'windows.sandbox=mxc'], ['--config=windows={sandbox="elevated"}'],
    ['-c', 'features.prefer_mxc=false'], ['--enable=prefer_mxc'], ['--disable', 'prefer_mxc'],
    ['-c', 'permissions.workspace-git.filesystem.:root=deny'], ['--permissions=operator']]) {
    const result = skillLaunchOptions(options, cwd);
    assert.equal(result.prompt, true);
    assert.equal(result.explicitWindowsSandbox, true);
    assert.deepEqual(result.argv, options);
  }
  assert.equal(skillLaunchOptions(['--', '--', '-c', 'windows.sandbox=mxc'], cwd).explicitWindowsSandbox, false);
  assert.throws(() => skillLaunchOptions(['--skill-profile', 'work', '-c', 'skills.config=[]'], cwd), /another skill override/);
});

test('the first separator preserves Codex arguments and leaves later separators intact', () => {
  const cwd = path.resolve('workspace');
  const input = ['--', 'resume', '--add-dir', String.raw`D:\libwinsearch-fixture`, '--cwd', 'sub',
    '--skill-profile=literal', '--no-skill-profile', '--', 'prompt with spaces', ''];
  const prepared = skillLaunchOptions(input, cwd);
  assert.deepEqual(prepared.argv, input);
  assert.equal(prepared.cwd, cwd);
  assert.equal(prepared.profile, undefined);
  assert.equal(prepared.prompt, true);
  assert.deepEqual(skillLaunchOptions(['--no-skill-profile', ...input], cwd).argv, input);
  assert.equal(skillLaunchOptions(['--no-skill-profile', ...input], cwd).prompt, false);
});

test('overlapping enabled providers are reported without changing the catalog', () => {
  const cwd = path.resolve('workspace');
  const skills = ['gestalt:org-plan', 'org-plan:org-plan'].map(name =>
    ({ name, enabled: true, path: path.join(cwd, name.split(':')[0], 'SKILL.md') }));
  const catalog = () => skillCatalog({data:[{cwd,skills}]}, cwd);
  assert.match(catalog().warnings[0], /gestalt:org-plan, org-plan:org-plan/);
  assert.ok(catalog().skills.every(skill => skill.enabled));
  skills[1].enabled = false;
  assert.deepEqual(catalog().warnings, []);
});

test('native catalog preserves names, descriptions, dependency metadata and discovery warnings', () => {
  const cwd = path.resolve('workspace'), file = path.join(cwd, 'skills', 'calendar', 'SKILL.md');
  const catalog = skillCatalog({ data: [{ cwd, errors: [{ message: 'Limited discovery' }], skills: [{
    path: file, name: 'calendar', enabled: true, description: 'Schedule', interface: { displayName: 'Calendar' },
    dependencies: { tools: [{ type: 'mcp', value: 'reminders', description: 'Reminders' }] },
  }] }] }, cwd);
  assert.deepEqual(catalog, { skills: [{ path: file, name: 'calendar', enabled: true, description: 'Schedule', displayName: 'Calendar',
    dependencies: [{ type: 'mcp', value: 'reminders', description: 'Reminders' }] }], warnings: ['Limited discovery'] });
});

test('cli --cwd selects the profile workspace and forwards the native Codex option', () => {
  const cwd = path.resolve('workspace');
  for (const [input, expected] of [[['--cwd', 'sub'], ['--cd', 'sub']], [['--cwd=sub'], ['--cd=sub']]]) {
    const result = skillLaunchOptions(input, cwd);
    assert.equal(result.cwd, path.join(cwd, 'sub'));
    assert.deepEqual(result.argv, expected);
  }
  for (const input of [['exec', '--cwd=sub'], ['--model', '--cwd=sub'], ['prompt', '--', '--cwd=sub']])
    assert.deepEqual(skillLaunchOptions(input, cwd).argv, input);
});

test('profile launch repairs only owned default directories and doctor can inspect them read-only',
  { skip: process.platform === 'win32' }, async t => {
    const home = await realpath(await mkdtemp(path.join(tmpdir(), 'gestalt-profile-mode-')));
    t.after(() => rm(home, { recursive: true, force: true }));
    const environment = { HOME: home };
    const paths = await setupPaths(environment);
    const store = new FileSkillProfiles({ paths, invocation: { environment } });
    const root = paths.gestaltHome, profiles = path.join(root, 'skill-profiles');
    const mode = async directory => (await lstat(directory)).mode & 0o7777;
    assert.deepEqual(await store.list(), { profiles: [], warnings: [] });
    await assert.rejects(lstat(root), { code: 'ENOENT' });
    await mkdir(profiles, { recursive: true });
    await chmod(root, 0o775);
    await chmod(profiles, 0o707);
    await assert.rejects(checkSkillProfileDirectories(root), /mode 775.*chmod go-w/);
    assert.equal(await mode(root), 0o775);
    const uid = process.getuid();
    const otherAccount = t.mock.method(process, 'getuid', () => uid + 1);
    try { await assert.rejects(store.list(), /owned by UID.*expected UID/); }
    finally { otherAccount.mock.restore(); }
    assert.equal(await mode(root), 0o775);
    await Promise.all([store.list(), store.list()]);
    assert.equal(await mode(root), 0o755);
    assert.equal(await mode(profiles), 0o705);
    await checkSkillProfileDirectories(root);

    const custom = path.join(home, 'shared');
    await mkdir(custom);
    await chmod(custom, 0o775);
    const customEnvironment = { ...environment, GESTALT_HOME: custom };
    const customStore = new FileSkillProfiles({ paths: await setupPaths(customEnvironment), invocation: { environment: customEnvironment } });
    await assert.rejects(customStore.list(), /mode 775/);
    await rm(profiles, { recursive: true });
    await symlink(custom, profiles);
    await assert.rejects(store.list(), /symbolic link/);
    await rm(root, { recursive: true });
    await symlink(custom, root);
    const redirected = new FileSkillProfiles({ paths: await setupPaths(environment), invocation: { environment } });
    await assert.rejects(redirected.list(), /mode 775/);
    assert.equal(await mode(custom), 0o775);
    await rm(root);
    await writeFile(root, 'ordinary file');
    await assert.rejects(store.list(), /require a directory/);
  });

test('Windows profiles stay private under a sandbox-writable Gestalt home', { skip: process.platform !== 'win32' }, async t => {
  const { homedir } = await import('node:os');
  const { execFileSync } = await import('node:child_process');
  const { SetupContext } = await import('../src/cli/setup/context.ts');
  const { windowsSystem } = await import('../src/cli/platform/windows-system.ts');
  const directory = await mkdtemp(path.join(homedir(), 'gestalt-profiles-'));
  const gestaltHome = path.join(directory, '.gestalt');
  t.after(() => rm(directory, { recursive: true, force: true }));
  const system = path.join(process.env.SystemRoot, 'System32');
  const group = process.env.COMPUTERNAME + '\\CodexSandboxUsers';
  try { execFileSync(path.join(system, 'net.exe'), ['localgroup', 'CodexSandboxUsers'], { stdio: 'ignore' }); }
  catch { return t.skip('Requires the local CodexSandboxUsers group'); }
  const grant = dir => execFileSync(path.join(system, 'icacls.exe'), [dir, '/grant', group + ':(OI)(CI)(M)']);
  await windowsSystem({ operation: 'create-directory', path: gestaltHome });
  grant(gestaltHome);
  // Codex can also leave a second, unmapped SID with the same explicit grant.
  execFileSync(path.join(system, 'WindowsPowerShell/v1.0/powershell.exe'), ['-NoProfile', '-NonInteractive', '-Command', `
    $ErrorActionPreference = 'Stop'
    $acl = [IO.Directory]::GetAccessControl($env:PROFILE_FIXTURE)
    $id = New-Object Security.Principal.SecurityIdentifier('S-1-5-21-111111111-222222222-333333333-4444')
    $acl.AddAccessRule((New-Object Security.AccessControl.FileSystemAccessRule($id,'Modify','ContainerInherit,ObjectInherit','None','Allow')))
    [IO.Directory]::SetAccessControl($env:PROFILE_FIXTURE, $acl)
  `], { env: { ...process.env, PROFILE_FIXTURE: gestaltHome } });
  const environment = { USERPROFILE: homedir(), GESTALT_HOME: gestaltHome };
  const store = new FileSkillProfiles(new SetupContext({ environment }, {}, await setupPaths(environment), '1'));
  const profile = { name: 'work', skills: [] };
  await store.save(profile);
  await store.save({ ...profile, browser: false });
  assert.deepEqual((await store.list()).profiles, [{ ...profile, browser: false }]);
  const root = path.join(gestaltHome, 'skill-profiles');
  await windowsSystem({ operation: 'assert-private', path: path.join(root, 'work.yml') });
  assert.equal(await store.delete('work'), true);
  assert.deepEqual((await store.list()).profiles, []);
  const preferences = { profile: 'work', sandbox: 'mxc', account: 'default' };
  await store.remember(directory, preferences);
  assert.deepEqual(await store.preferences(directory), preferences);
  assert.deepEqual(await store.preferences(gestaltHome), {});
  assert.deepEqual(await store.list(), { profiles: [], warnings: [] });
  grant(root);
  await assert.rejects(store.save(profile), /ACL permits another principal/);
});

test('launcher shows workspace, remembered selection and explicit account switching', async t => {
  const { press, frame } = mockTerminal(t, 80, 24);
  const picker = pickProfile({ profiles: [{ name: 'work', skills: [] }], warnings: [] }, false,
    { cwd: 'project', account: 'default', accounts: ['default', 'team'], suggested: 'team', profile: ':none', explicitSandbox: false });
  try {
    assert.match(await frame(/› None/), /project/);
    press('\t');
    await frame(/› team/);
    press('\r');
    assert.deepEqual(await picker, { kind: 'account', name: 'team' });
  } finally { press('\x03'); }
});

test('read-only commands preserve malformed diagnostics and compare enabled states by path', async () => {
  const { inspectProfiles } = await import('../src/cli/skill-profiles/inspect.ts');
  const skill = { name: 'alpha', path: path.resolve('alpha/SKILL.md'), enabled: true };
  const profiles = [{ name: 'work', skills: [skill] }, { name: 'home', skills: [{ ...skill, enabled: false }] }];
  let discoveries = 0;
  const ports = { list: async () => ({ profiles, warnings: ['bad.yml: Invalid skill profile YAML.'] }),
    discover: async () => { discoveries++; return { skills: [], warnings: [] }; } };
  async function run(...args) {
    let output = '';
    const status = await inspectProfiles([...args, '--json'], ports, { stdout: async bytes => { output += bytes; } });
    return { status, data: JSON.parse(output) };
  }
  assert.equal((await run('list')).data.profiles[0].enabled, 1);
  assert.deepEqual((await run('show', 'work')).data, profiles[0]);
  assert.equal((await run('diff', 'work', 'home')).data.changes[0].after.enabled, false);
  assert.match((await run('show', 'bad')).data.error, /Invalid skill profile YAML/);
  assert.match((await run('show', 'unknown')).data.error, /skill-profiles list/);
  assert.equal(discoveries, 0);
  assert.equal((await run('validate', 'work')).status, 1);
  assert.equal(discoveries, 1);
});
