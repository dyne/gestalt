// Source for the native manager and the embedded standalone validator.
// Keep this module free of imports so the generated block runs in either launcher.
function manifestError(message) { throw new Error(message); }
function relativeFile(file) {
  return typeof file === 'string' && file.length <= 1024 && !/[\x00-\x1f\x7f\\]/.test(file)
    && !file.startsWith('/') && file.split('/').every(p => p && p !== '.' && p !== '..');
}
function exactFields(value, fields) {
  if (!value || typeof value !== 'object' || Array.isArray(value)
      || JSON.stringify(Object.keys(value).sort()) !== JSON.stringify([...fields].sort())) manifestError(`invalid manifest object fields; expected ${fields.join(', ')}`);
}
export function parseManifest(bytes) {
  // JSON.parse alone discards duplicate keys. Walk the already syntax-checked
  // document, comparing decoded keys in each object (including escaped aliases).
  const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  const result = JSON.parse(text);
  let offset = 0;
  const space = () => { while (offset < text.length && /[\t\n\r ]/.test(text[offset])) offset++; };
  function string() {
    const start = offset++;
    while (text[offset] !== '"') { if (text[offset] === '\\') offset++; offset++; }
    return JSON.parse(text.slice(start, ++offset));
  }
  function value(depth) {
    if (depth > 64) manifestError('manifest nesting exceeds supported depth');
    space();
    if (text[offset] === '{') {
      offset++; space(); const keys = new Set();
      while (text[offset] !== '}') {
        const key = string();
        if (keys.has(key)) manifestError(`duplicate JSON key in manifest: ${key}`);
        keys.add(key); space(); offset++; space();
        const start = offset; value(depth + 1);
        if (depth === 0 && key === 'schemaVersion' && text.slice(start, offset) !== '1') manifestError('manifest schemaVersion must be integer 1');
        space();
        if (text[offset] !== ',') break;
        offset++; space();
      }
      offset++;
    } else if (text[offset] === '[') {
      offset++; space();
      while (text[offset] !== ']') { value(depth + 1); space(); if (text[offset] !== ',') break; offset++; }
      offset++;
    } else if (text[offset] === '"') string();
    else while (offset < text.length && !/[,\]}\s]/.test(text[offset])) offset++;
  }
  value(0);
  return result;
}
export function validateManifest(manifest) {
  exactFields(manifest, ['schemaVersion', 'repository', 'source', 'version', 'skills']);
  if (manifest.schemaVersion !== 1 || manifest.repository !== 'dyne/gestalt-skills' || manifest.source !== 'https://github.com/dyne/gestalt-skills'
      || typeof manifest.version !== 'string' || !/^(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)$/.test(manifest.version)
      || !Array.isArray(manifest.skills) || !manifest.skills.length || manifest.skills.length > 256) manifestError('unsupported collection manifest');
  const names = new Set(), files = new Set();
  let previousName;
  for (const skill of manifest.skills) {
    exactFields(skill, ['name', 'entry', 'files']);
    if (typeof skill.name !== 'string' || skill.name.length >= 64 || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(skill.name) || names.has(skill.name)
        || skill.entry !== `skills/${skill.name}/SKILL.md` || !Array.isArray(skill.files) || !skill.files.length) manifestError('invalid or duplicate skill in manifest');
    if (previousName !== undefined && previousName >= skill.name) manifestError('manifest skills must be sorted by name');
    names.add(skill.name); previousName = skill.name;
    let previousPath;
    for (const file of skill.files) {
      exactFields(file, ['path', 'sha256']);
      if (!relativeFile(file.path) || !file.path.startsWith(`skills/${skill.name}/`) || files.has(file.path)
          || typeof file.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(file.sha256)) manifestError('invalid, escaping or duplicate manifest file');
      if (previousPath !== undefined && previousPath >= file.path) manifestError('manifest files must be sorted by path');
      previousPath = file.path;
      files.add(file.path);
      if (files.size > 4096) manifestError('collection has too many files');
    }
    if (!skill.files.some(file => file.path === skill.entry)) manifestError('skill entry is absent from its file inventory');
  }
  return files;
}
