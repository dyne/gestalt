// Extracted from the existing manager setup boundary; pure TOML transformations.
import { parse, stringify } from 'smol-toml';

import { managedMcpApprovals } from '../runtime/approvals.mjs';

export function permissionConfiguration(source, homeReadRoots, temporaryRoot = '/tmp', cacheRoots = [], platform = process.platform) {
const config = parse(source); // Reject invalid input before any replacement is staged.
const newline = source.match(/\r\n|\n|\r/)?.[0] ?? '\n';
const windows = platform === 'win32';
let addMxcPreference = windows && config.windows?.sandbox === undefined && config.features?.prefer_mxc === undefined;
const readRoots = new Set(homeReadRoots);
if (!windows) for (const root of ['/usr', '/var/log', '/opt']) readRoots.add(root);
const retained = [];
let rootSection = true;
let removingSection = false;
let permissionsPosition;
let statement = '';
// Complete TOML statements keep multiline strings/arrays opaque. Retain raw
// comment, whitespace and unrelated statement bytes, including mixed newlines.
for (const line of source.match(/[^\r\n]*(?:\r\n|\n|\r|$)/g) ?? []) {
  if (!line) continue;
  statement += line;
  let parsed;
  try { parsed = parse(statement); } catch { continue; }
  let current = statement;
  statement = '';
  if (/^[ \t]*\[/.test(current)) {
    if (addMxcPreference && parsed.features && Object.keys(parsed.features).length === 0) {
      if (!/[\r\n]$/.test(current)) current += newline;
      current += 'prefer_mxc = true' + newline;
      addMxcPreference = false;
    }
    rootSection = false;
    removingSection = Boolean(parsed.sandbox_workspace_write || parsed.permissions?.['workspace-git']);
    if (removingSection) {
      permissionsPosition ??= retained.length;
      continue;
    }
  }
  if (removingSection && Object.keys(parsed).length) continue;
  if (rootSection && ['approval_policy', 'default_permissions', 'sandbox_mode'].some(key => Object.hasOwn(parsed, key))) continue;
  if (addMxcPreference && rootSection && parsed.features) {
    // An inline table cannot be extended by a later dotted assignment.
    const inline = /^([ \t]*(?:features|"features"|'features')[ \t]*=[ \t]*\{)/;
    if (inline.test(current)) {
      current = current.replace(inline, '$1 prefer_mxc = true' + (Object.keys(parsed.features).length ? ', ' : ' '));
      addMxcPreference = false;
    }
  }
  retained.push(current);
}
if (statement) throw new Error('Could not safely localize permissions configuration');

const root = [
  'approval_policy = "never"',
  'default_permissions = "workspace-git"',
  ...(addMxcPreference && config.features ? ['features.prefer_mxc = true'] : []),
];
const writeRoots = new Set([temporaryRoot, ...cacheRoots]);
for (const path of readRoots) writeRoots.delete(path);
const profile = [
  // Agents setup extends the shared features table with additional keys.
  ...(addMxcPreference && !config.features ? ['[features]', 'prefer_mxc = true'] : []),
  '[permissions.workspace-git]',
  'description = "Workspace and Git writable with local test support"',
  'extends = ":workspace"',
  '',
  '[permissions.workspace-git.network]',
  'enabled = true',
  'mode = "full"',
  'allow_local_binding = true',
  '',
  '[permissions.workspace-git.network.domains]',
  ...Object.entries(config.permissions?.['workspace-git']?.network?.domains ?? { '*': 'allow' })
    .map(([domain, rule]) => `${JSON.stringify(domain)} = ${JSON.stringify(rule)}`),
  '',
  '[permissions.workspace-git.filesystem]',
  '":root" = "deny"',
  '":minimal" = "read"',
  ...[...writeRoots].map((path) => `${JSON.stringify(path)} = "write"`),
  ...[...readRoots].map((path) => `${JSON.stringify(path)} = "read"`),
  '',
  '[permissions.workspace-git.filesystem.":workspace_roots"]',
  '"." = "write"',
  '".git" = "write"',
  '".agents" = "read"',
  '".codex" = "read"',
];
const position = permissionsPosition ?? retained.length;
let before = retained.slice(0, position).join('');
if (before && !/[\r\n]$/.test(before)) before += newline;
// Keep the replacement at the original owned-table boundary. Moving it past
// another setup writer's table would strand that writer's separator on repeats.
// Existing comments/blank lines stay intact; generated tables add no new gaps.
const output = root.join(newline) + newline + before +
  profile.filter(line => line !== '').join(newline) + newline + retained.slice(position).join('');
parse(output);
return output;

}

export function approvalConfiguration(source, managerPath, codexHome) {
const config = parse(source);
const expected = managedMcpApprovals(config, { manager: managerPath, codexHome });
const changes = [];
const changed = (before, after, path = []) => {
  for (const [key, value] of Object.entries(after ?? {})) {
    if (value && typeof value === 'object' && !Array.isArray(value)) changed(before?.[key], value, [...path,key]);
    else if (JSON.stringify(before?.[key]) !== JSON.stringify(value) && ['default_tools_approval_mode','approval_mode','env_vars'].includes(key)) changes.push([...path,key]);
  }
};
changed(config, expected);
if (!changes.length) return source;
// BEGIN SHARED configuration-tables
// Insert into ordinary tables without discarding comments or formatting.
// Inline and dotted table definitions fall back to semantic serialization.
let output = source;
for (const fullPath of changes) {
  const path = fullPath.slice(0,-1), key = fullPath.at(-1);
  const value = fullPath.reduce((item, key) => item[key], expected);
  const rendered = stringify({[key]: value}).trimEnd();
  const header = '[' + path.map(key => JSON.stringify(key)).join('.') + ']';
  let inserted = false;
  output = output.split(/(?=^[ \t]*\[)/m).map(section => {
    const line = section.split('\n')[0];
    if (inserted || line.trimStart().startsWith('[[')) return section;
    try {
      let table = parse(line + '\n__gestalt_marker = true');
      for (const key of path) table = table?.[key];
      if (table?.__gestalt_marker !== true) return section;
      inserted = true;
      const assignment = new RegExp('^[ \\t]*'+key+'[ \\t]*=[^\\n]*','m');
      const existing = assignment.exec(section);
      if (key === 'env_vars' && existing) {
        // Extend the actual TOML array in place, retaining multiline layout,
        // comments and the operator's existing environment names.
        let end = existing.index + existing[0].length, parsed;
        while (true) {
          try { parsed = parse(section.slice(existing.index, end))[key]; break; }
          catch { const next = section.indexOf('\n', end + 1); if (next < 0) throw new Error('Incomplete environment array'); end = next; }
        }
        const original = section.slice(existing.index, end);
        let close = original.indexOf(']');
        while (close >= 0) {
          try { if (JSON.stringify(parse(original.slice(0, close + 1))[key]) === JSON.stringify(parsed)) break; } catch {}
          close = original.indexOf(']', close + 1);
        }
        if (close < 0 || !Array.isArray(parsed)) throw new Error('Invalid environment array');
        const missing = value.filter(name => !parsed.includes(name));
        if (!missing.length) return section;
        let separator = '';
        if (parsed.length) try { parse(original.slice(0, close) + ',]'); separator = ','; } catch { /* Already has a trailing comma. */ }
        const additions = stringify({env_vars: missing}).trim().replace(/^env_vars\s*=\s*\[/, '').replace(/\]$/, '');
        const updated = original.slice(0, close) + separator + ' ' + additions + original.slice(close);
        return section.slice(0, existing.index) + updated + section.slice(end);
      }
      return existing ? section.replace(assignment, rendered) : line+'\n'+rendered+section.slice(line.length);
    } catch { return section; }
  }).join('');
  if (!inserted) output += '\n' + header + '\n'+rendered+'\n';
}
const canonical = value => JSON.stringify(value, (_key, item) =>
  item && typeof item === 'object' && !Array.isArray(item)
    ? Object.fromEntries(Object.keys(item).sort().map(key => [key, item[key]])) : item);
try {
  if (canonical(parse(output)) !== canonical(expected)) output = stringify(expected);
} catch { output = stringify(expected); }
// END SHARED configuration-tables
return output;
}
