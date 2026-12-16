/*
 * Copyright (C) 2026 Dyne.org foundation
 * Designed by Denis Roio <jaromil@dyne.org>
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

// Maintained in gestalt-mobile/src/shared/plugin-skill-paths.ts. The manager
// takes a checked snapshot so either application can build independently.
export function pathKey(path: string) {
  // A browser can edit profiles on a host with a different operating system.
  return /^(?:[a-z]:\\|\\\\)/i.test(path) ? path.toLowerCase() : path;
}

/**
 * Return the durable identity of a skill inside Codex's versioned plugin cache.
 * The concrete version directory is installation state, while marketplace,
 * plugin, and skill-relative path remain stable across plugin upgrades.
 */
function versionNeutralPluginSkillPath(value: string): string | undefined {
  const match = value.match(
    /^(.*[\\/]plugins[\\/]cache[\\/][^\\/]+[\\/][^\\/]+)[\\/][^\\/]+([\\/]skills[\\/].+[\\/]SKILL\.md)$/i,
  );
  return match ? `${match[1]}${match[2]}` : undefined;
}

export function rebindPluginSkills<T extends { path: string }>(
  discovered: readonly { path: string }[],
  selection: readonly T[],
): T[] {
  const current = new Map(discovered.map((s) => [pathKey(s.path), s.path]));
  const saved = new Set(selection.map((s) => pathKey(s.path)));
  // A cache upgrade must be one-to-one. Never let a stale path override an explicit choice.
  const targets = new Map<string, string | undefined>();
  for (const { path } of discovered) {
    const id = versionNeutralPluginSkillPath(pathKey(path));
    if (id) targets.set(id, targets.has(id) || saved.has(pathKey(path)) ? undefined : path);
  }
  const sources = new Set<string>();
  for (const { path } of selection) {
    if (current.has(pathKey(path))) continue;
    const id = versionNeutralPluginSkillPath(pathKey(path));
    if (!id) continue;
    if (sources.has(id)) targets.delete(id);
    sources.add(id);
  }
  return selection.map((entry) => {
    const key = pathKey(entry.path);
    const id = versionNeutralPluginSkillPath(key);
    const path = current.get(key) ?? (id && targets.get(id));
    return path ? { ...entry, path } : entry;
  });
}
