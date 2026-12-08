/** The standalone manager carries the source-walk policy in its single-file distribution. */
export function managerSourceExclusions(source) {
  const match = /^readonly GESTALT_SOURCE_DIRECTORY_EXCLUSIONS='(\[[^']*\])'$/m.exec(source);
  if (!match) throw new Error('missing source directory exclusions');
  return JSON.parse(match[1]);
}

/** The released manager owns version identity until the native CLI cuts over. */
export function managerVersion(source) {
  const versions = [...source.replaceAll('\r\n', '\n').matchAll(/^readonly GESTALT_CLI_VERSION='([^']*)'$/gm)];
  if (versions.length !== 1 || !/^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)$/.test(versions[0][1]))
    throw new Error('expected exactly one strict manager version');
  return versions[0][1];
}

export function managerHelp(source) {
  const blocks = [...source.replaceAll('\r\n', '\n').matchAll(/^usage\(\) \{\n  cat <<'EOF'\n([\s\S]*?)^EOF\n\}/gm)];
  if (blocks.length !== 1) throw new Error('expected exactly one manager usage block');
  return blocks[0][1];
}
