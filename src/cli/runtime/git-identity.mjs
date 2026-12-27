// BEGIN SHARED git-identity
// The Configuration panel stores public identity data only. Private keys stay in GnuPG.
async function applyGitIdentity(environment) {
  const { open } = await import('node:fs/promises');
  const { constants } = await import('node:fs');
  const { join } = await import('node:path');
  const home = environment.HOME || environment.USERPROFILE || (await import('node:os')).homedir();
  const file = await open(join(home, '.codex-gestalt', 'gestalt-mobile', 'git.json'),
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK).catch(error => {
      if (error.code !== 'ENOENT') throw Error('Cannot read Gestalt Git settings');
    });
  if (!file) return;
  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.size > 4096 ||
        (process.getuid && (stat.uid !== process.getuid() || (stat.mode & 0o022)))) throw Error();
    const { name, email, fingerprint } = JSON.parse(await file.readFile('utf8'));
    if (name === '' && email === '' && fingerprint === '') return;
    if (typeof name !== 'string' || name.length > 128 || !name.trim() || /[\p{Cc}<>]/u.test(name) ||
        typeof email !== 'string' || email.length > 254 || !/^[^\s<>\p{Cc}@]+@[^\s<>\p{Cc}@]+$/u.test(email) ||
        typeof fingerprint !== 'string' || !/^(?:[A-F0-9]{40}|[A-F0-9]{64})?$/.test(fingerprint)) throw Error();
    let index = Number(environment.GIT_CONFIG_COUNT ?? 0);
    if (!Number.isSafeInteger(index) || index < 0 || index > 10000) throw Error();
    const config = { 'commit.gpgSign': String(Boolean(fingerprint)) };
    if (fingerprint) Object.assign(config, { 'gpg.format': 'openpgp', 'user.signingKey': fingerprint });
    for (const [key, value] of Object.entries(config)) {
      environment['GIT_CONFIG_KEY_' + index] = key;
      environment['GIT_CONFIG_VALUE_' + index++] = value;
    }
    Object.assign(environment, { GIT_AUTHOR_NAME: name, GIT_AUTHOR_EMAIL: email,
      GIT_COMMITTER_NAME: name, GIT_COMMITTER_EMAIL: email, GIT_CONFIG_COUNT: String(index) });
  } catch {
    throw Error('Invalid Gestalt Git settings. Check Configuration → Git and GPG → Git commits.');
  } finally { await file.close(); }
}
// END SHARED git-identity
export { applyGitIdentity };
