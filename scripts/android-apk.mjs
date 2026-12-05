// Builds the Android debug APK: the web bundle, `cap sync`, then Gradle.
// A script rather than an npm one-liner so it works the same in PowerShell, cmd and bash.
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';

const root = resolve(import.meta.dirname, '..');
const win = process.platform === 'win32';

function run(cmd, args, cwd = root) {
  const r = spawnSync(cmd, args, { cwd, stdio: 'inherit', shell: win });
  if (r.status !== 0) process.exit(r.status ?? 1);
}

run('npm', ['run', 'cap:sync']);
run(win ? 'gradlew.bat' : './gradlew', ['assembleDebug'], resolve(root, 'android'));

const apk = resolve(root, 'android/app/build/outputs/apk/debug/app-debug.apk');
console.log(existsSync(apk) ? `\nAPK: ${apk}` : '\nGradle finished, but the APK was not where it was expected.');
