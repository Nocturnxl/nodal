// npm audit over the whole tree, failing on high and critical findings.
//
// The interface's packages are dev dependencies because they are bundled, so
// `--omit=dev` would skip code that ships. The one exception is a package that
// is reachable only through the packaging tools below: they run on the build
// machine, on archives the build fetches itself, and are never part of the app.
// tar sits there today: every tar 7 release has open advisories, and node-gyp,
// electron-builder and the Capacitor CLI do not work with tar 8 yet.
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';

const BUILD_TOOLS = new Set(['electron-builder', '@capacitor/cli']);
const FAIL = new Set(['high', 'critical']);

let report;
try {
  report = execFileSync('npm', ['audit', '--json'], { encoding: 'utf8', shell: process.platform === 'win32', maxBuffer: 64 << 20 });
} catch (e) {
  report = e.stdout; // npm audit exits non-zero whenever it finds anything
}
const { vulnerabilities = {} } = JSON.parse(report);

// Who depends on each package, by name, from the lockfile. By name, not by
// path, so it errs towards more dependents: a package is only let through when
// nothing but the packaging tools can reach it.
const lock = JSON.parse(readFileSync(new URL('../package-lock.json', import.meta.url), 'utf8'));
const root = lock.packages[''];
const direct = new Set(Object.keys({ ...root.dependencies, ...root.devDependencies, ...root.optionalDependencies }));
const dependents = new Map();
for (const [path, pkg] of Object.entries(lock.packages)) {
  if (!path) continue;
  const name = pkg.name ?? path.slice(path.lastIndexOf('node_modules/') + 13);
  for (const dep of Object.keys({ ...pkg.dependencies, ...pkg.optionalDependencies, ...pkg.peerDependencies })) {
    if (!dependents.has(dep)) dependents.set(dep, new Set());
    dependents.get(dep).add(name);
  }
}
function roots(name, seen = new Set()) {
  if (seen.has(name)) return [];
  seen.add(name);
  const up = [...(dependents.get(name) ?? [])].flatMap((d) => roots(d, seen));
  return direct.has(name) ? [name, ...up] : up;
}

const failing = [];
const allowed = [];
for (const [name, v] of Object.entries(vulnerabilities)) {
  if (!FAIL.has(v.severity)) continue;
  const via = roots(name);
  (via.length > 0 && via.every((r) => BUILD_TOOLS.has(r)) ? allowed : failing).push(`${name} (${v.severity}, through ${via.join(', ') || 'itself'})`);
}

if (allowed.length) console.log(`Allowed, build tools only:\n  ${allowed.join('\n  ')}`);
if (failing.length) {
  console.error(`High or critical findings in packages the app can reach:\n  ${failing.join('\n  ')}\nRun npm audit for details.`);
  process.exit(1);
}
console.log('No high or critical findings outside the build tools.');
