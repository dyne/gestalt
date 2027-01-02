import { Box, Panel, Text, component, render, useApp, useInteraction, useShortcut, useState,
  useTerminalSize } from 'tuiuiu.js';
import type { AppHandle, ComponentKeyProps, ScreenMode } from 'tuiuiu.js';
import { PromptCancelledError } from 'tuiuiu.js/interaction';
import type { LaunchPreferences } from './store.ts';
import type { WindowsSandboxBackend } from '../runtime/sandbox.ts';
import { profileName, reconcileSkills } from './model.ts';
import type { CatalogSkill, SkillEntry, SkillProfile } from './model.ts';

export interface ProfileList { readonly profiles: SkillProfile[]; readonly warnings: string[] }
export interface Catalog { readonly skills: CatalogSkill[]; readonly warnings: string[] }
export interface EditorPorts {
  list(): Promise<ProfileList>;
  discover(): Promise<Catalog>;
  defaults(): Promise<SkillProfile | undefined>;
  fromDefault?(name: string): Promise<SkillProfile>;
  save(profile: SkillProfile): Promise<void>;
  delete(name: string): Promise<boolean>;
}

const accent = '#e47339';
const border = '#75695b';
const safeText = (value: string) => value.replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ');
const message = (error: unknown) => safeText(error instanceof Error ? error.message : String(error));
const instructions = (text: string) => Text({ dim: true, wrap: 'wrap' }, text);

/** Hand the original terminal back in paused mode before Codex borrows its input. */
async function runTui(view: Parameters<typeof render>[0], screen: ScreenMode, mounted?: (app: AppHandle) => void): Promise<void> {
  process.stdin.pause();
  const app = render(view, { screen, autoTabNavigation: false });
  mounted?.(app);
  try { await app.waitUntilExit(); }
  finally { process.stdin.pause(); }
}

type LaunchChoice = ({ kind: 'none' } | { kind: 'profile'; profile: SkillProfile }) & { windowsSandbox?: WindowsSandboxBackend };
export type PickerChoice = LaunchChoice | { kind: 'manage' } | { kind: 'account'; name: string };
interface Session extends LaunchPreferences { cwd: string; accounts: string[]; account: string; suggested: string; explicitSandbox: boolean }

type MenuRow = { value: string; label: string; group?: string; color?: string; disabled?: boolean; description?: string };
type MenuProps = ComponentKeyProps & { rows: readonly MenuRow[]; limit: number; enabled?: boolean; initial?: string;
  focus?: string; onFocus?(value: string): void;
  submit(value: string): void; space?(value: string): void; cancel(): void };

/** A windowed menu whose Enter action follows the highlighted row. */
const ProfileMenu = component('ProfileMenu', ({ rows, limit, enabled = true, initial, focus, onFocus, submit, space = submit, cancel }: MenuProps) => {
  const [highlight, setHighlight] = useState(initial);
  const activeRow = () => rows.find(row => row.value === (focus ?? highlight()) && !row.disabled) ?? rows.find(row => !row.disabled);
  const active = activeRow();
  const index = active ? rows.indexOf(active) : 0;
  function move(direction: -1 | 1): void {
    const current = activeRow(), start = current ? rows.indexOf(current) : 0;
    for (let next = start + direction; next >= 0 && next < rows.length; next += direction) {
      const row = rows[next]!;
      if (!row.disabled) { (onFocus ?? setHighlight)(row.value); return; }
    }
  }
  useInteraction(event => {
    if (event.type !== 'key' || event.key.phase === 'release') return false;
    const { name, modifiers, text } = event.key;
    if (modifiers.ctrl || modifiers.alt || modifiers.meta) return false;
    const current = activeRow();
    // The shortcut matcher trims Space from the key name. Use the actual text.
    if (text === ' ') { if (current) space(current.value); return true; }
    switch (name) {
      case 'arrowup': case 'k': move(-1); return true;
      case 'arrowdown': case 'j': move(1); return true;
      case 'tab': case 'home': case 'end': {
        if (name === 'tab' && !onFocus) return false;
        const target = name === 'end' ? rows.findLast(row => !row.disabled)
          : name === 'tab' && current?.value.startsWith('s:') ? rows.find(row => row.value === 'profile')
          : rows.find(row => !row.disabled);
        if (target) (onFocus ?? setHighlight)(target.value);
        return true;
      }
      case 'enter': if (current) submit(current.value); return true;
      case 'escape': cancel(); return true;
      default: return false;
    }
  }, undefined, enabled);
  const start = Math.max(0, Math.min(index - Math.floor(limit / 2), rows.length - limit));
  const visible = rows.slice(start, start + limit);
  return Box({ flexDirection: 'column' }, ...visible.flatMap((row, offset) => [
    ...(row.group && (offset === 0 || row.group !== visible[offset - 1]?.group)
      ? [Text({ color: accent, dim: true }, row.group)] : []),
    Text({ ...(row.color ? { color: row.color } : row === active ? { color: accent } : {}),
      bold: row === active, dim: row.disabled ?? false, wrap: 'truncate' }, row === active ? '› ' : '  ', row.label),
    ...(row === active && row.description ? [Text({ dim: true, wrap: 'truncate' }, `  ${row.description}`)] : []),
  ]), ...(rows.length > limit ? [instructions(`${index + 1} of ${rows.length}`)] : []));
});

/** Choose launch-only settings. Leaving the picker cancels the launch. */
export async function pickProfile(list: ProfileList, askWindowsSandbox = false, session?: Session): Promise<PickerChoice | undefined> {
  let choice: PickerChoice | undefined;
  const choices = new Map<string, LaunchChoice | { kind: 'manage' }>([
    ...list.profiles.map(profile => [profile.name, { kind: 'profile', profile }] as const),
    [':manage', { kind: 'manage' }], [':none', { kind: 'none' }]]);
  const Picker = component('SkillProfilePicker', () => {
    const { exit } = useApp();
    const { rows } = useTerminalSize();
    const [selected, setSelected] = useState<LaunchChoice | undefined>(undefined);
    const [accounts, setAccounts] = useState(false);
    const switchable = session && session.accounts.length > 1;
    useInteraction(event => {
      if (!switchable || event.type !== 'key' || event.key.phase === 'release' || event.key.name !== 'tab') return false;
      setAccounts(!accounts());
      return true;
    }, undefined, !selected());
    if (session && accounts()) return Panel({ title: 'Choose a local login', padding: 0 },
      ProfileMenu({ key: 'accounts', initial: session.accounts.includes(session.suggested) ? session.suggested : session.account, limit: Math.max(1, rows - 7),
        rows: session.accounts.map(value => ({ value, label: value })),
        submit: name => { choice = { kind: 'account', name }; exit(); }, cancel: () => setAccounts(false) }),
      instructions('Enter Select   Esc Back'));
    const profile = selected();
    if (profile) return Panel({ title: 'Choose a Windows sandbox', borderStyle: 'round', borderColor: border, paddingX: 1 },
      ProfileMenu({ key: 'windows-sandbox', limit: 2, initial: session?.sandbox ?? 'elevated', rows: [
        { value: 'elevated', label: 'Elevated (default)' },
        { value: 'mxc', label: 'MXC (experimental)', description: 'Requires MXC support on this Windows device' },
      ], submit: value => { choice = { ...profile, windowsSandbox: value === 'mxc' ? 'mxc' : 'elevated' }; exit(); },
      cancel: () => exit() }),
      instructions('Elevated grants broad filesystem reads for this session. Workspace write limits still apply.'),
      instructions('↑ ↓  Select    Enter  Start Codex    Esc  Cancel'));
    return Panel({ title: 'Choose a skill profile', borderStyle: 'round', borderColor: border, padding: 0, paddingX: 1 },
      ...(session ? [
        Text({ wrap: 'truncate' }, 'Workspace  ', safeText(session.cwd)),
        Text({ wrap: 'truncate' }, 'Account    ', safeText(session.account), switchable ? '   Tab Switch' : '',
          session.explicitSandbox ? '   Sandbox: CLI override' : askWindowsSandbox ? '   Sandbox: ' + (session.sandbox ?? 'elevated') : ''),
      ] : []),
      ...list.warnings.slice(0, 2).map(warning => Text({ color: 'yellow', wrap: 'truncate' }, safeText(warning))),
      ProfileMenu({ key: 'profiles', limit: Math.max(3, rows - 11), initial: session?.profile && session.profile !== ':manage' && choices.has(session.profile) ? session.profile : list.profiles[0]?.name ?? ':none',
        rows: [...choices].map(([value, item]) => ({ value, label: item.kind === 'none'
          ? 'None · mandatory skills only'
          : item.kind === 'profile' ? value + '   ' + item.profile.skills.filter(skill => skill.enabled).length + ' enabled'
          : 'Manage skill profiles…' })),
        submit: value => {
          const picked = choices.get(value);
          if (askWindowsSandbox && picked && picked.kind !== 'manage') setSelected(picked);
          else { choice = picked; exit(); }
        }, cancel: () => exit(),
      }), instructions('↑ ↓  Select    Enter  Continue    Esc  Cancel'));
  });
  await runTui(() => Picker({ key: 'picker' }), 'inline');
  return choice;
}

type Draft = {
  selected: string;
  empty: boolean;
  skills: ReturnType<typeof reconcileSkills>['skills'];
  missing: SkillEntry[];
  browser: boolean | undefined;
};

function draftFor(catalog: Catalog, profile?: SkillProfile, selected = '', empty = false): Draft {
  return { selected, empty, ...reconcileSkills(catalog.skills, empty ? [] : profile?.skills), browser: empty ? undefined : profile?.browser };
}

/** Edit the complete skill selection with the same fields and actions as Mobile. */
export async function editProfiles(ports: EditorPorts): Promise<void> {
  let [list, catalog, defaults] = await Promise.all([ports.list(), ports.discover(), ports.defaults()]);
  let app: AppHandle;
  const Editor = component('SkillProfileEditor', () => {
    const { exit } = useApp();
    const { columns, rows } = useTerminalSize();
    const [draft, setDraft] = useState(draftFor(catalog, defaults));
    const [status, setStatus] = useState('');
    const [filter, setFilter] = useState('');
    const [focus, setFocus] = useState('');
    const [expanded, setExpanded] = useState(false);
    const [changed, setChanged] = useState(false);
    const [busy, setBusy] = useState(false);
    const [dialog, setDialog] = useState<{ title: string; choices: readonly string[]; initial: string;
      resolve(value: string | undefined): void } | undefined>(undefined);
    const choose = (title: string, choices: readonly string[], initial = choices[0]!) => new Promise<string | undefined>(resolve => {
      setDialog({ title, choices, initial, resolve(value) { setDialog(undefined); resolve(value); } });
    });
    const confirm = async (title: string) => await choose(title, ['Cancel', 'Confirm']) === 'Confirm';
    const current = draft();
    function updateDraft(next: Draft) {
      setDraft(next);
      setChanged(true);
      setStatus('');
    }
    function toggle(value: string) {
      if (busy()) return;
      const active = draft();
      if (value === 'browser') {
        updateDraft({ ...active, browser: !active.browser });
      } else if (value.startsWith('s:')) {
        const path = value.slice(2);
        updateDraft({ ...active, skills: active.skills.map(skill =>
          skill.path === path ? { ...skill, enabled: !skill.enabled } : skill) });
      }
    }
    async function action(value: string) {
      if (busy()) return;
      if (value === 'browser') { toggle(value); return; }
      if (value.startsWith('s:')) {
        setExpanded(!expanded());
        return;
      }
      setBusy(true);
      const active = draft();
      try {
        switch (value) {
          case 'exit':
            if (!changed() || await confirm('Discard unsaved changes?')) exit();
            break;
          case 'profile': {
            const emptyProfile = 'Start with no skills';
            const importProfile = 'Import from ~/.gestalt…';
            const choice = await choose('Open or create a profile', ['New profile', ...list.profiles.map(profile => profile.name),
              ...(ports.fromDefault ? [importProfile] : []), emptyProfile],
              active.selected || (active.empty ? emptyProfile : 'New profile'));
            if (!choice) return;
            if (choice === importProfile && ports.fromDefault) {
              const name = await app.prompts.input('Profile in ~/.gestalt/skill-profiles');
              const source = await ports.fromDefault(name);
              if (changed() && !await confirm('Discard edits and preview imported profile?')) return;
              updateDraft(draftFor(catalog, source));
              setFilter('');
              setFocus('');
              setStatus(`Imported ${source.name} as a draft. Ctrl+S to save.`);
              return;
            }
            const selected = list.profiles.find(profile => profile.name === choice);
            if (selected && selected.name === active.selected) return;
            if (changed() && !await confirm('Discard unsaved changes?')) return;
            setDraft(draftFor(catalog, selected ?? defaults, selected?.name, choice === emptyProfile));
            setFocus('');
            setFilter('');
            setChanged(false);
            setStatus('');
            break;
          }
          case 'filter': {
            const query = await app.prompts.input('Filter skills', { default: filter() });
            setFilter(query.trim());
            setFocus('');
            break;
          }
          case 'save-as': case 'save': {
            const name = value === 'save' && active.selected ? active.selected : profileName(await app.prompts.input('Save as', { default: active.selected, validate: value => {
              try { profileName(value); return true; } catch (error) { return message(error); }
            } }));
            if (name !== active.selected && list.profiles.some(profile => profile.name === name) &&
                !await confirm(`Replace ${name}?`)) return;
            await ports.save({ name, skills: [...active.skills, ...active.missing],
              ...(active.browser !== undefined ? { browser: active.browser } : {}) });
            list = await ports.list();
            setDraft({ ...active, selected: name, empty: false });
            setChanged(false);
            setStatus(`Saved ${name}.`);
            break;
          }
          case 'delete':
            if (active.selected && await confirm(`Delete ${active.selected}? Existing sessions keep their skills.`)) {
              if (!await ports.delete(active.selected)) throw new Error('The saved skill profile disappeared.');
              list = await ports.list();
              setDraft(draftFor(catalog, defaults));
              setFocus('');
              setFilter('');
              setChanged(false);
              setStatus(`Deleted ${active.selected}.`);
            }
            break;
          case 'refresh': {
            const next = await ports.discover();
            const baseline = draftFor(catalog, defaults);
            const selection = active.selected || active.skills.some((skill, index) =>
              skill.enabled !== baseline.skills[index]?.enabled) || active.missing.length !== baseline.missing.length
              ? [...active.skills, ...active.missing] : active.empty ? [] : defaults?.skills;
            catalog = next;
            setDraft({ ...active, ...reconcileSkills(next.skills, selection) });
            setStatus('Refreshed skills.');
            break;
          }
          default:
            if (value.startsWith('m:')) updateDraft({ ...active,
              missing: active.missing.filter((_skill, index) => index !== Number(value.slice(2))) });
        }
      } catch (error) {
        if (!(error instanceof PromptCancelledError)) {
          const reason = message(error);
          setStatus(/ACL|EACCES|EPERM|namespace parent/.test(reason)
            ? 'Access denied. Edits retained. Run gestalt doctor. ' + reason : reason);
        }
      } finally { setBusy(false); }
    }
    useShortcut('ctrl+s', () => action('save'));
    useShortcut('ctrl+o', () => action('profile'));
    useShortcut('ctrl+r', () => action('refresh'));
    useShortcut('/', () => action('filter'));
    const wide = columns >= 90 && rows >= 16;
    const query = filter().toLowerCase();
    const skillRows = current.skills.flatMap((skill): MenuRow[] => {
      if (query && ![skill.name, skill.displayName, skill.shortDescription, skill.description]
        .some(value => value?.toLowerCase().includes(query))) return [];
      const summary = skill.shortDescription || skill.description;
      return [{ value: `s:${skill.path}`, group: 'Skills',
        label: `${skill.enabled ? '[x]' : '[ ]'} ${safeText(skill.displayName ?? skill.name)}${skill.verified ? ' · Gestalt verified' : ''}`,
        ...(!wide && (!expanded() || rows < 20) && summary
          ? { description: safeText(summary) } : {}),
      }];
    });
    const warning = [...list.warnings, ...catalog.warnings][0] ??
      (ports.fromDefault && !list.profiles.length ? 'Empty home. Ctrl+O to import from ~/.gestalt.' : undefined);
    const currentDialog = dialog();
    const active = !focus() || (focus().startsWith('s:') && !skillRows.some(row => row.value === focus()))
      ? skillRows[0]?.value : focus();
    const selected = current.skills.find(skill => 's:' + skill.path === active);
    const showDetail = selected && !currentDialog && (wide || (expanded() && rows >= 20));
    const rowsBelow = showDetail && !wide ? 17 : 12;
    const profileLabel = current.selected || (current.empty ? 'Empty profile' : 'New profile');
    return Panel({ title: 'Manage skill profiles', borderStyle: 'round', borderColor: border, padding: 0, paddingX: 1 },
      Text({ bold: true, wrap: 'truncate' }, `${profileLabel} · ${current.skills.filter(skill => skill.enabled).length} of ${current.skills.length} skills enabled${changed() ? ' · Unsaved changes' : ''}`),
      currentDialog ? Panel({ title: currentDialog.title, borderStyle: 'single', borderColor: accent, paddingX: 1 },
        ProfileMenu({ key: 'dialog', initial: currentDialog.initial, limit: Math.max(2, rows - 17),
          rows: currentDialog.choices.map(value => ({ value, label: value })),
          submit: value => currentDialog.resolve(value), cancel: () => currentDialog.resolve(undefined) }))
      : Box({ flexDirection: wide ? 'row' : 'column' },
        Box({ flexDirection: 'column', width: wide && selected ? Math.floor(columns * 0.45) : Math.max(1, columns - 6) },
        ProfileMenu({ focus: focus(), onFocus: setFocus, key: `editor-controls:${current.selected}:${filter()}`, enabled: !busy(), limit: Math.max(2, rows - rowsBelow),
        rows: [
          ...skillRows,
          ...(skillRows.length ? [] : [{ value: ':no-skills', label: query ? 'No matching skills' : 'No skills found', group: 'Skills', disabled: true }]),
          ...current.missing.map((skill, index) => ({ value: `m:${index}`, label: `Remove ${safeText(skill.name)} · missing`,
            group: 'Missing skills', color: 'yellow', description: safeText(skill.path) })),
          { value: 'profile', label: 'Open or create a profile', group: 'Profile actions' },
          ...(current.selected ? [{ value: 'save-as', label: 'Save as…' }] : []),
          { value: 'browser', label: `${current.browser ? '[x]' : '[ ]'} Mobile browser access (Playwright)`,
            description: current.browser ? 'Mobile consent saved · CLI uses the Codex --profile setting' : 'Off' },
          { value: 'save', label: current.selected ? 'Save changes' : 'Save new profile' },
          { value: 'delete', label: 'Delete profile', disabled: !current.selected },
          { value: 'refresh', label: 'Refresh skills' },
        ],
        submit: value => { void action(value); }, space: toggle,
        cancel: () => { if (filter()) { setFilter(''); setFocus(''); } else void action('exit'); },
      })),
      ...(showDetail ? [Box({ flexDirection: 'column', ...(wide ? { width: Math.floor(columns * 0.55) - 6, paddingLeft: 2 } : {}) },
        Text({ bold: true, wrap: 'truncate' }, safeText(selected.displayName ?? selected.name), selected.enabled ? ' · Enabled' : ' · Disabled'),
        Box({ height: wide ? Math.min(rows - 12, expanded() ? 10 : 4) : 1, overflow: 'hidden' },
          Text({ wrap: wide ? 'wrap' : 'truncate' }, safeText(selected.description || selected.shortDescription || ''))),
        ...(selected.shortDescription && selected.description ? [Text({ wrap: 'truncate' }, safeText(selected.shortDescription))] : []),
        Text({ dim: true, wrap: 'truncate' }, safeText(selected.path)),
        ...(selected.dependencies?.length ? [Text({ wrap: 'truncate' }, safeText(selected.dependencies.map(tool =>
          `${tool.type}: ${tool.value}${tool.description ? ` – ${tool.description}` : ''}`).join(' · ')))] : []))] : [])),
      ...(filter() && !currentDialog ? [Text({ dim: true, wrap: 'truncate' },
        `Filter: ${safeText(filter())} · ${skillRows.length} ${skillRows.length === 1 ? 'match' : 'matches'}`)] : []),
      ...(status() || warning ? [Text({ color: warning && !status() ? 'yellow' : accent, wrap: 'truncate' }, status() || safeText(warning!))] : []),
      ...(currentDialog ? [instructions('↑ ↓ Move   Enter Choose   Esc Cancel')] : [
        instructions(columns >= 76 ? '↑↓ Move   Space Toggle   Enter Details   Tab Jump   / Filter' : columns >= 57 ? '↑ ↓ Move   Space Toggle   Enter Open   / Filter' : '↑ ↓ Move   Space Toggle   / Filter'),
        instructions(`Ctrl+S Save   Ctrl+O Profiles   Esc ${filter() ? 'Clear filter' : changed() ? 'Discard' : 'Back'}`),
      ]));
  });
  await runTui(() => Editor({ key: 'editor' }), 'alternate', mounted => { app = mounted; });
}
