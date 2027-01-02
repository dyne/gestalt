import type { CommandStreams } from '../contracts.ts';
import { profileName, reconcileSkills, skillKey, type SkillProfile } from './model.ts';
import type { EditorPorts, ProfileList } from './tui.ts';

export const cliHelp = `Usage: gestalt cli [options] [--] [Codex arguments]

  --cwd PATH             Choose the workspace
  --skill-profile NAME   Use a saved selection without the picker
  --no-skill-profile     Skip the picker and keep Codex defaults
  --account NAME         Select a local login first (Linux and macOS)
  --account list         List local logins (Linux and macOS)

Run gestalt cli to choose a profile. None keeps only mandatory skills.
Run gestalt skill-profiles to edit profiles or gestalt cli -- --help for Codex help.
Example: gestalt cli --cwd . --skill-profile development
`;

export const profileHelp = `Usage: gestalt skill-profiles [command] [--json]

  list                  List saved profiles and enabled counts
  show NAME             Print saved skills and Mobile browser consent
  validate NAME         Check saved paths against the current workspace
  diff LEFT RIGHT       Compare skills by path and browser consent

Without a command, open the editor. Space toggles a skill, / filters, Ctrl+S saves.
Use --json with any command. Validation exits 1 for missing skills or discovery warnings.
Example: gestalt cli --skill-profile development
`;

const clean = (text: string) => text.replace(/[\x00-\x1f\x7f-\x9f]/g, ' ');

/** Preserve the named parse diagnostic when a saved document is unreadable. */
export function requireProfile(list: ProfileList, value: string): SkillProfile {
  const name = profileName(value);
  const profile = list.profiles.find(item => item.name === name);
  if (profile) return profile;
  const warning = list.warnings.find(item => item.startsWith(name + '.yml:'));
  throw new Error(warning ? clean(warning) + ' Fix the YAML before retrying.'
    : `Unknown skill profile: ${name}. Run gestalt skill-profiles list.`);
}

/** Read-only commands share a single snapshot. Only validation starts discovery. */
export async function inspectProfiles(argv: readonly string[], ports: EditorPorts, streams: CommandStreams): Promise<number> {
  const json = argv.includes('--json');
  const [command, ...args] = argv.filter(arg => arg !== '--json');
  const print = async (data: unknown, lines: string[], status = 0) => {
    await streams.stdout(Buffer.from((json ? JSON.stringify(data) : lines.map(clean).join('\n')) + '\n'));
    return status;
  };
  try {
    const count = command === 'list' ? 0 : command === 'diff' ? 2 : command === 'show' || command === 'validate' ? 1 : -1;
    if (args.length !== count || argv.length !== count + 1 + Number(json)) throw new Error('Run gestalt skill-profiles --help for usage.');
    const list = await ports.list();
    if (command === 'list') {
      const profiles = list.profiles.map(({ name, skills }) => ({ name, enabled: skills.filter(s => s.enabled).length, total: skills.length }));
      const lines = profiles.map(p => `${p.name}  ${p.enabled}/${p.total} enabled`);
      if (!lines.length) lines.push('No saved profiles. Run gestalt skill-profiles to create one.');
      return print({ profiles, warnings: list.warnings }, [...lines, ...list.warnings]);
    }
    const left = requireProfile(list, args[0]!);
    const browser = (p: SkillProfile) => p.browser === undefined ? 'unspecified' : p.browser ? 'on' : 'off';
    if (command === 'show') return print(left, [left.name, 'Mobile browser access: ' + browser(left),
      ...left.skills.map(skill => `[${skill.enabled ? 'x' : ' '}] ${skill.name}  ${skill.path}`)]);
    if (command === 'validate') {
      const catalog = await ports.discover();
      const { missing } = reconcileSkills(catalog.skills, left.skills);
      const valid = !missing.length && !catalog.warnings.length;
      return print({ name: left.name, valid, missing, warnings: catalog.warnings },
        [left.name + (valid ? ' is valid.' : ' needs attention.'), ...missing.map(s => 'Missing: ' + s.path), ...catalog.warnings], valid ? 0 : 1);
    }
    const right = requireProfile(list, args[1]!);
    const index = (profile: SkillProfile) => new Map(profile.skills.map(s => [skillKey(s.path), s]));
    const a = index(left), b = index(right);
    const changes = [];
    for (const key of new Set([...a.keys(), ...b.keys()])) {
      const before = a.get(key), after = b.get(key);
      if (before?.enabled !== after?.enabled || before?.name !== after?.name)
        changes.push({ before: before ?? null, after: after ?? null });
    }
    const label = (s: SkillProfile['skills'][number] | null) => s ? s.name + (s.enabled ? ' on' : ' off') : 'absent';
    const lines = changes.map(c => `${label(c.before)} → ${label(c.after)}  ${c.before?.path ?? c.after?.path}`);
    if (left.browser !== right.browser) lines.push(`Mobile browser access: ${browser(left)} → ${browser(right)}`);
    return print({ left: left.name, right: right.name, changes, browser: [browser(left), browser(right)] }, lines.length ? lines : ['No differences.']);
  } catch (error) {
    const message = clean(error instanceof Error ? error.message : String(error));
    if (json) return print({ error: message }, [], 1);
    throw new Error(message);
  }
}
