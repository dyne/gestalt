import { parse } from 'smol-toml';

const name = 'dyne-gestalt-agents';
const source = 'https://github.com/dyne/gestalt-agents.git';
const sha = /^[a-f0-9]{40}$/;

// This code also ships inside the standalone Unix manager's TOML bundle.
export async function planAgentsPin({ marketplace, marketplaceName, config, mode, readProvenance, git, installedGitDir, windowsRevision }) {
  if (marketplace !== 'dyne/gestalt-agents' || marketplaceName !== name) return null;
  const entry = parse(config).marketplaces?.[name];
  if (entry && (entry.source_type !== 'git' || entry.source !== source)) return null;
  if (entry?.ref !== undefined) {
    const provenance = await readProvenance();
    let owned;
    try { owned = JSON.parse(provenance ?? 'null')?.managedAgentsRef; }
    catch (error) { if (!(error instanceof SyntaxError)) throw error; }
    if (entry.ref !== owned) return null;
  }

  let ref;
  if (entry && mode === 'install' && (entry.ref || installedGitDir)) {
    ref = entry.ref ?? (await git(['--git-dir', installedGitDir, 'rev-parse', '--verify', 'HEAD^{commit}'])).trim();
  } else if (windowsRevision) {
    ref = windowsRevision;
  } else {
    // Match stable release tags only. Git also advertises the peeled commit of annotated tags.
    const tags = await git(['ls-remote', '--tags', '--sort=-version:refname', source, 'refs/tags/v*']);
    const releases = new Map();
    for (const row of tags.split(/\r?\n/)) {
      const match = /^([a-f0-9]{40})\s+refs\/tags\/(v\d+\.\d+\.\d+)(\^\{\})?$/.exec(row);
      if (match && (match[3] || !releases.has(match[2]))) releases.set(match[2], match[1]);
    }
    ref = releases.values().next().value;
  }
  if (!sha.test(ref ?? '')) throw new Error('Cannot determine an immutable Gestalt Agents release commit');
  return { ref, fresh: !entry, changing: entry?.ref !== ref };
}

export function verifyAgentsPin(text, revision, ref) {
  const entry = parse(text).marketplaces?.[name];
  if (entry?.source_type !== 'git' || entry.source !== source || entry.ref !== ref || revision.trim() !== ref)
    throw new Error('Codex did not activate the selected Gestalt Agents commit and ref');
}

// Preserve formatting and comments, including dotted and inline TOML tables. Accept an
// edit only when parsing proves that exactly the intended setting changed.
export function setAgentsRef(text, ref, same) {
  const expected = parse(text);
  const entry = expected.marketplaces[name];
  if (entry.ref === ref) return text;
  const old = entry.ref;
  entry.ref = ref;
  function accepts(candidate) {
    try { return same(parse(candidate), expected); } catch { return false; }
  }
  if (old !== undefined) {
    for (const match of text.matchAll(/(["'])([a-f0-9]{40})\1/g)) {
      if (match[2] !== old) continue;
      const start = match.index + 1;
      const candidate = text.slice(0, start) + ref + text.slice(start + old.length);
      if (accepts(candidate)) return candidate;
    }
  } else {
    const newline = text.includes('\r\n') ? '\r\n' : '\n';
    for (const match of text.matchAll(/(?:["']source_type["']|\bsource_type)\s*=\s*(?:"git"|'git')/g)) {
      const end = match.index + match[0].length;
      const lineEnd = text.indexOf('\n', end);
      const next = lineEnd < 0 ? text.length : lineEnd + 1;
      for (const prefix of ['', name + '.', 'marketplaces.' + name + '.']) {
        const assignment = prefix + 'ref = "' + ref + '"';
        const inline = text.slice(0, end) + ', ' + assignment + text.slice(end);
        if (accepts(inline)) return inline;
        const line = text.slice(0, next) + (lineEnd < 0 ? newline : '') + assignment + newline + text.slice(next);
        if (accepts(line)) return line;
      }
    }
  }
  throw new Error('Cannot record the Gestalt Agents ref without changing other Codex settings');
}
