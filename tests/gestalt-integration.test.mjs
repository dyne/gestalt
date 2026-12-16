// Run from the manager with the other three checkouts alongside it.
// Everything installed by this test lives in a disposable, unverified local home.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { setupPaths } from '../src/cli/setup/context.ts';
import { FileSkillProfiles } from '../src/cli/skill-profiles/store.ts';
import { installedActivation } from '../src/cli/skill-profiles/catalog.ts';
import { profileSkillRules, reconcileSkills } from '../src/cli/skill-profiles/model.ts';
import { parseManifest, validateManifest } from '../src/cli/runtime/skill-manifest.mjs';
import { supervisionCompatibility } from '../src/cli/runtime/diagnostics.ts';

const manager = resolve(import.meta.dirname, '..');
const parent = resolve(manager, '..');
const agents = join(parent, 'gestalt-agents/plugins/gestalt');
const skills = join(parent, 'gestalt-skills');
const mobile = join(parent, 'gestalt-mobile');
const built = join(mobile, 'dist/server');
const packaged = process.env.GESTALT_TEST_NPM_PACKAGE === '1';
const cli = join(manager, packaged ? 'dist/npm/bin/gestalt' : 'dist/cli/gestalt.mjs');
const backend = join(manager, packaged ? 'dist/npm/lib' : 'dist/cli');
const load = (path) => import(pathToFileURL(path).href);
const json = async (path) => JSON.parse(await readFile(path, 'utf8'));
const revision = (cwd) => execFileSync('git', ['rev-parse', 'HEAD'], { cwd, encoding: 'utf8' }).trim();
const digest = (bytes) => createHash('sha256').update(bytes).digest('hex');
const app = await load(join(built, 'server/features/skills/model/skill-profile.js'));
const org = join(agents, 'skills/org-plan/scripts');

test('record revisions and check distributed contracts', async (t) => {
  for (const [component, cwd] of Object.entries({ manager, agents, mobile, skills }))
    t.diagnostic(component + ' ' + revision(cwd));
  for (const file of [
    cli,
    ...(packaged ? [join(backend, 'gestalt.mjs'), join(backend, 'native/gestalt-owned-process.exe')] : []),
    join(backend, 'legacy/gestalt'),
    join(built, 'server/features/skills/model/skill-profile.js'),
    join(agents, 'skill-activation.json'),
    join(skills, 'manifest.json'),
  ])
    t.diagnostic(digest(await readFile(file)) + '  ' + file.slice(parent.length + 1));
  assert.deepEqual(
    await readFile(join(manager, 'public/gestalt')),
    await readFile(join(backend, 'legacy/gestalt')),
  );
  const a = await json(join(agents, 'gestalt-supervision-capabilities.json'));
  const m = await json(join(mobile, 'gestalt-supervision-capabilities.json'));
  assert.equal(supervisionCompatibility(a, m).ready, true);
  assert.equal(
    supervisionCompatibility(a, {
      ...m,
      capabilities: m.capabilities.filter((c) => c !== 'checkpoint-tool'),
    }).ready,
    false,
  );
});

test('both consumers apply the installed Agents activation policy', async (t) => {
  const { applyInstalledActivation } = await load(join(built, 'server/platform/skills/codex-skill-catalog.js'));
  const home = await mkdtemp(join(tmpdir(), 'gestalt-activation-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const plugin = join(home, 'plugins/cache/market/gestalt/3.0.0');
  await mkdir(plugin, { recursive: true });
  const activation = await json(join(agents, 'skill-activation.json'));
  await writeFile(join(plugin, 'skill-activation.json'), JSON.stringify(activation));
  const names = [...activation.conditional, 'gestalt:coding'];
  const skills = names.map(name => ({
    name, enabled: true, path: join(plugin, 'skills', name.split(':')[1], 'SKILL.md'),
  }));
  const expected = skills.map(({ name, path }) => ({ path, enabled: !activation.conditional.includes(name) }));
  const catalog = await installedActivation(home, { skills, warnings: [] });
  assert.deepEqual(profileSkillRules(catalog.skills).rules, expected);
  await applyInstalledActivation(home, skills);
  assert.deepEqual(app.compileSkillOverride({ discovered: skills, mandatorySkillsOnly: true }).skillsConfig, expected);
});

test('both consumers preserve saved choices across plugin updates', async () => {
  const cases = await json(join(mobile, 'test/skill-profile-cases.json'));
  assert.ok(cases.length >= 6);
  for (const { label, available, saved, enabled, missing } of cases) {
    const skill = (version, enabled = true) => ({
      name: 'example',
      enabled,
      path: resolve('plugins/cache/market/pkg', version, 'skills/example/SKILL.md'),
    });
    for (const apply of [reconcileSkills, app.reconcileSkillSelectionSnapshot]) {
      const result = apply(
        available.map((v) => skill(v)),
        saved.map((s) => skill(s.version, s.enabled)),
      );
      assert.deepEqual(
        result.skills.map((s) => s.enabled),
        enabled,
        label,
      );
      assert.deepEqual(
        result.missing,
        missing.map((v) => skill(v, false)),
        label,
      );
    }
  }
});

test('manager upgrades a released collection and exchanges v1/v2 profiles with Mobile', async (t) => {
  const { FilesystemSkillProfileStore } = await load(
    join(built, 'server/platform/skills/filesystem-skill-profile-store.js'),
  );
  const { ManagedSkillProvenance } = await load(
    join(built, 'server/platform/skills/managed-skill-provenance.js'),
  );
  const home = await mkdtemp(join(tmpdir(), 'gestalt-cross-client-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const environment = {
    ...process.env,
    HOME: home,
    GESTALT_HOME: join(home, 'selected home'),
    CODEX_HOME: join(home, 'codex'),
    GESTALT_SKILLS_SOURCE: skills,
    GESTALT_SKILLS_REF: revision(skills),
  };
  const manifestBytes = await readFile(join(skills, 'manifest.json'));
  const manifest = parseManifest(manifestBytes);
  const files = validateManifest(manifest);
  const command = (...args) =>
    execFileSync(process.execPath, [cli, 'skills', ...args], {
      env: environment,
      cwd: home,
      encoding: 'utf8',
    });
  const tags = execFileSync('git', ['tag', '--merged', 'HEAD', '--sort=-version:refname'], {
    cwd: skills, encoding: 'utf8',
  });
  const baseline = tags.split('\n').find(tag => /^v\d+\.\d+\.\d+$/.test(tag) && tag !== 'v' + manifest.version);
  assert.ok(baseline, 'Fetch the Skills release tags and history to test upgrades');
  const candidate = environment.GESTALT_SKILLS_REF;
  environment.GESTALT_SKILLS_REF = execFileSync('git', ['rev-parse', baseline + '^{commit}'], {
    cwd: skills, encoding: 'utf8',
  }).trim();
  assert.notEqual(environment.GESTALT_SKILLS_REF, candidate);
  command('install');
  const root = join(environment.CODEX_HOME, 'gestalt-skills');
  const links = join(environment.CODEX_HOME, 'skills');
  const previous = await json(join(root, 'receipt.json'));
  assert.equal('v' + previous.version, baseline);
  assert.equal(previous.revision, environment.GESTALT_SKILLS_REF);
  const asEntries = (collection) => collection.skills.map((s) => ({
    name: s.name,
    path: join(environment.CODEX_HOME, s.entry),
    enabled: true,
  }));
  const before = asEntries(previous);
  const entries = asEntries(manifest);
  const oldNames = new Set(before.map(s => s.name));
  const names = new Set(entries.map(s => s.name));
  const removed = [...oldNames].filter(name => !names.has(name));
  const addedNames = [...names].filter(name => !oldNames.has(name));
  await writeFile(join(links, 'mine.txt'), 'unrelated');
  environment.GESTALT_SKILLS_REF = candidate;
  command('update');
  const receipt = await json(join(root, 'receipt.json'));
  assert.equal(receipt.version, manifest.version);
  assert.equal(receipt.revision, candidate);
  assert.equal(receipt.manifestSha256, digest(manifestBytes));
  assert.equal(receipt.verifiedSource, false);
  assert.deepEqual(receipt.skills, manifest.skills);
  assert.deepEqual((await readdir(links)).sort(), [...names, 'mine.txt'].sort());
  assert.equal(await readFile(join(links, 'mine.txt'), 'utf8'), 'unrelated');
  for (const { path, name } of entries)
    assert.equal(await realpath(path), await realpath(join(root, 'skills', name, 'SKILL.md')));
  for (const apply of [reconcileSkills, app.reconcileSkillSelectionSnapshot]) {
    const updated = apply(entries, before);
    assert.deepEqual(updated.missing.map(s => s.name).sort(), removed.slice().sort());
    assert.deepEqual(updated.skills.filter(s => !s.enabled).map(s => s.name).sort(), addedNames.slice().sort());
    assert.equal(updated.skills.length, entries.length);
  }
  t.diagnostic(baseline + ' to ' + manifest.version + ' removed ' + removed + ' and added ' + addedNames);
  const verify = new ManagedSkillProvenance(environment.CODEX_HOME);
  assert.equal((await verify.verify(entries.map((s) => s.path))).size, 0);
  const paths = await setupPaths(environment);
  const desktop = new FileSkillProfiles({ paths, invocation: { environment } });
  const relay = new FilesystemSkillProfileStore(home, paths.gestaltHome);
  const selected = { ...entries[0], enabled: false };
  const original = new FilesystemSkillProfileStore(home);
  await original.replaceGlobalProfile(app.createSkillProfile({ name: 'old', skills: [selected] }));
  assert.deepEqual((await desktop.list()).profiles, []);
  assert.deepEqual(await desktop.fromDefault('old'), { name: 'old', skills: [selected] });
  assert.deepEqual(await relay.listGlobalProfileNames(), []);
  await assert.rejects(() => desktop.fromDefault('../old'));
  assert.deepEqual(await original.listGlobalProfileNames(), ['old']);
  await relay.replaceGlobalProfile(
    app.createSkillProfile({
      name: 'demo',
      skills: [selected],
      capabilities: { playwright: { enabled: true } },
    }),
  );
  const listed = await desktop.list();
  assert.deepEqual(listed.warnings, []);
  assert.deepEqual(listed.profiles, [{ name: 'demo', skills: [selected], browser: true }]);
  await desktop.save({ ...listed.profiles[0], browser: false });
  assert.equal((await relay.readGlobalProfile('demo')).capabilities.playwright.enabled, false);
  await desktop.save({ name: 'legacy', skills: [selected] });
  assert.equal((await relay.readGlobalProfile('legacy')).version, 1);
  assert.match(command('update'), /unchanged/);
  assert.equal(JSON.parse(command('status', '--json')).status, 'ready');
  const saved = await relay.readGlobalProfile('demo');
  const added = { name: 'new', path: join(home, 'added', 'SKILL.md'), enabled: true };
  const catalog = [...entries, added];
  assert.ok(!reconcileSkills(catalog, saved.skills).skills.some((s) => s.enabled));
  assert.ok(!app.reconcileSkillSelectionSnapshot(catalog, saved.skills).skills.some((s) => s.enabled));
  await rm(join(root, 'receipt.json'));
  assert.equal((await verify.verify(entries.map((s) => s.path))).size, 0);
  t.diagnostic(
    'collection ' + manifest.version + ', ' + entries.length + ' skills, ' + files.size + ' files',
  );
});

test('Agents and Mobile agree on model aliases, exact IDs and policy boundaries', async () => {
  const { resolvePolicyModel: fromAgents } = await load(join(org, 'org-plan-model-policy.mjs'));
  const { resolvePolicyModel: fromMobile } = await load(join(built, 'shared/model-class.js'));
  const examples = await json(
    join(parent, 'gestalt-agents/tests/plugins/gestalt/fixtures/model-policy-cases.json'),
  );
  const models = examples.models.map((id) => ({ id }));
  for (const [name, expected] of examples.resolution)
    for (const resolveModel of [fromAgents, fromMobile])
      assert.equal(resolveModel(name, models)?.id ?? null, expected);
  const { parseModelPolicy: a } = await load(join(org, 'org-plan-model-schema.mjs'));
  const { parseModelPolicy: m } = await load(
    join(built, 'server/features/plans/application/parse-model-policy.js'),
  );
  const cases = [
    ...examples.cases,
    { set: { MODEL_RATIONALE: 'é'.repeat(513) }, valid: false },
    { set: { MODEL_RATIONALE: 'é'.repeat(512) }, valid: true },
  ];
  for (const { set, valid, level = 1, version = 1, empty = false } of cases) {
    const properties = new Map(Object.entries(empty ? {} : { ...examples.base, ...set }));
    const parseA = () => a({ properties, level, id: 'item', line: 0 }, version);
    const parseM = () => m(properties, level, version ?? undefined);
    if (valid) assert.deepEqual(parseA(), parseM() ?? null);
    else {
      assert.throws(parseA);
      assert.throws(parseM);
    }
  }
});

test('runtime catalog checks accept the default effort and reject an unsupported one', async () => {
  const { validateModelSelection } = await load(join(org, 'org-plan-model-policy.mjs'));
  const { ExecutorLaunchValidationReader } = await load(
    join(built, 'server/features/plans/application/executor-launch-validation.js'),
  );
  const { parseModelPolicy } = await load(
    join(built, 'server/features/plans/application/parse-model-policy.js'),
  );
  const { base } = await json(
    join(parent, 'gestalt-agents/tests/plugins/gestalt/fixtures/model-policy-cases.json'),
  );
  const scores = { ambiguity: 1, scope: 0, coupling: 0, correctnessRisk: 0, testWeakness: 0 };
  const catalog = {
    source: 'runtime',
    revision: 'local',
    models: [{ id: 'gpt-6.2-sol', reasoningEfforts: ['medium'] }],
  };
  for (const effort of [undefined, 'unsupported']) {
    const selection = validateModelSelection(
      {
        scores,
        scoreReasons: Object.fromEntries(Object.keys(scores).map((k) => [k, 'test'])),
        rationale: 'test',
        escalationTrigger: 'test',
        model: base.MODEL,
        fallbacks: [],
        effort,
      },
      catalog,
    );
    const properties = new Map(Object.entries(base));
    if (effort) properties.set('REASONING_EFFORT', effort);
    const modelPolicy = parseModelPolicy(properties, 1, 1);
    const context = {
      sessionId: 's',
      rootThreadId: 'root',
      provider: 'codex',
      planIdentity: 'plan',
      plan: {
        modelPolicyVersion: 1,
        currentStepId: 'work',
        steps: [{ id: 'work', state: 'TODO', level: 1, children: [], modelPolicy }],
      },
    };
    const reader = new ExecutorLaunchValidationReader(() => context, {
      read: async () => ({
        kind: 'observed',
        source: 'runtime-model-list',
        observedAt: '2026-01-01T00:00:00Z',
        catalog,
      }),
    });
    const check = await reader.read('s');
    assert.equal(check.validated, selection.ok);
    if (effort) {
      assert.equal(selection.code, 'MODEL_EFFORT_UNSUPPORTED');
      assert.equal(check.code, 'EFFORT_UNSUPPORTED');
    } else {
      assert.equal(selection.effort, 'medium');
      assert.equal(check.resolvedModel, selection.resolvedModel);
      assert.equal(check.code, 'CATALOG_MATCH');
    }
  }
});
