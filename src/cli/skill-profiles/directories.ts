import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import path from 'node:path';
import { optionalStat } from '../setup/context.ts';

/** Missing profile storage is valid until the first profile is saved. */
export async function checkSkillProfileDirectories(gestaltHome: string, repairOwnedModes = false): Promise<void> {
  for (const directory of [gestaltHome, path.join(gestaltHome, 'skill-profiles')]) {
    const info = await optionalStat(directory);
    if (!info) continue;
    if (info.isSymbolicLink()) throw new Error(`Skill profiles require a directory, but ${directory} is a symbolic link.`);
    if (!info.isDirectory()) throw new Error(`Skill profiles require a directory at ${directory}.`);
    if (!process.getuid) continue;
    const uid = process.getuid();
    if (info.uid !== uid) throw new Error(`Skill profile directory ${directory} is owned by UID ${info.uid}, expected UID ${uid}.`);
    if (!(info.mode & 0o022)) continue;
    const mode = (info.mode & 0o7777).toString(8);
    const diagnostic = `Skill profile directory ${directory} has mode ${mode}. Remove group and other write access with chmod go-w on this directory.`;
    if (!repairOwnedModes) throw new Error(diagnostic);
    // Apply chmod to the inspected inode even if the name changes during startup.
    const handle = await open(directory, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
    try {
      const current = await handle.stat();
      if (current.dev !== info.dev || current.ino !== info.ino || current.uid !== uid)
        throw new Error(`Skill profile directory changed during startup: ${directory}`);
      await handle.chmod((current.mode & 0o7777) & ~0o022);
      const checked = await optionalStat(directory);
      if (!checked || checked.ino !== current.ino || checked.dev !== current.dev ||
          checked.uid !== uid || (checked.mode & 0o022)) throw new Error(diagnostic);
    } finally { await handle.close(); }
  }
}
