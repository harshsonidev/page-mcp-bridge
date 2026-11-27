// Builds the Chrome Web Store package: store/dist/page-mcp-bridge-<version>.zip
//
// The store build is the extension minus everything between
// "@store-strip-start" and "@store-strip-end" markers (evaluate_js and its
// popup toggle), because store policy does not allow running code that isn't
// shipped in the package. A marker with no matching end strips to the end of
// the file. Usage: node store/build.mjs
import { execFileSync } from 'node:child_process';
import { cpSync, existsSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const src = join(root, 'extension');
const dist = join(root, 'store', 'dist');
const out = join(dist, 'extension');

rmSync(dist, { recursive: true, force: true });
cpSync(src, out, { recursive: true, filter: (p) => !p.endsWith('.DS_Store') });

const files = (dir) => readdirSync(dir).flatMap((name) => {
  const p = join(dir, name);
  return statSync(p).isDirectory() ? files(p) : [p];
});

// Removes every line from a start marker through its end marker (inclusive).
function strip(text) {
  const lines = text.split('\n');
  const kept = [];
  let skipping = false;
  for (const line of lines) {
    if (line.includes('@store-strip-start')) { skipping = true; continue; }
    if (line.includes('@store-strip-end')) { skipping = false; continue; }
    if (!skipping) kept.push(line);
  }
  return kept.join('\n');
}

const problems = [];
for (const file of files(out)) {
  if (!/\.(js|html)$/.test(file)) continue;
  const before = readFileSync(file, 'utf8');
  const after = strip(before);
  if (after !== before) writeFileSync(file, after);
  const name = relative(out, file);
  // Things store review flags as running code from outside the package.
  for (const [re, what] of [
    [/\beval\s*\(/, 'eval('],
    [/new\s+(Async)?Function\s*\(/, 'new Function('],
    [/AsyncFunction/, 'AsyncFunction'],
    [/evalInPage/, 'evalInPage'],
    [/allowScripts"/, 'the allowScripts checkbox'],
    [/@store-strip/, 'a leftover marker'],
  ]) {
    if (re.test(after)) problems.push(`${name}: still contains ${what}`);
  }
  if (file.endsWith('.js')) {
    try {
      execFileSync(process.execPath, ['--experimental-default-type=module', '--check', file], { stdio: 'pipe' });
    } catch (err) {
      problems.push(`${name}: does not parse after stripping:\n${err.stderr}`);
    }
  }
}

const manifest = JSON.parse(readFileSync(join(out, 'manifest.json'), 'utf8'));
if (manifest.description.length > 132) {
  problems.push(`manifest description is ${manifest.description.length} characters; the store allows 132`);
}
for (const size of ['16', '48', '128']) {
  if (!existsSync(join(out, manifest.icons[size]))) problems.push(`missing icon ${manifest.icons[size]}`);
}

if (problems.length) {
  console.error(`Store build failed:\n- ${problems.join('\n- ')}`);
  process.exit(1);
}

const zip = join(dist, `page-mcp-bridge-${manifest.version}.zip`);
execFileSync('zip', ['-qr', zip, '.'], { cwd: out });
console.log(`Built ${relative(root, zip)}`);
