// Inlines lib/*.js into n8n Code nodes. The same function is used by the
// tests, so the code under test is byte-for-byte what runs in n8n.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = path.resolve(HERE, '..', '..');
const EXPORT_MARKER = '// --- exports (stripped when inlined into n8n) ---';

export function libSource(name) {
  const src = fs.readFileSync(path.join(HERE, 'lib', `${name}.js`), 'utf8');
  const i = src.indexOf(EXPORT_MARKER);
  return (i === -1 ? src : src.slice(0, i)).trim();
}

export function readAsset(rel) {
  return fs.readFileSync(path.join(REPO_ROOT, rel), 'utf8');
}

// Libraries are concatenated in dependency order; common always comes first.
export function inlineLibs(names) {
  const ordered = ['common', ...names.filter((n) => n !== 'common')];
  return ordered.map((n) => `// ---- lib/${n}.js ----\n${libSource(n)}`).join('\n\n');
}

// For tests: evaluate inlined libs and return the named functions.
export function loadLibs(names, exportNames) {
  const src = `${inlineLibs(names)}\nreturn { ${exportNames.join(', ')} };`;
  return new Function(src)();
}
