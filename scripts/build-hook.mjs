// 9단계: Rust Hook(native/hook)을 빌드해 bin/에 넣는다. 확장은 이 기기용 파일이 있으면 그것을, 없으면 Node Hook을 쓴다.
// 지금은 macOS arm64만 만든다. cargo가 없으면 경고만 하고 넘어간다(그래도 확장은 Node Hook으로 동작한다).
// --require: cargo가 없거나 빌드가 실패하면 실패로 끝낸다(배포 패키지를 만들 때).

import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

const require = process.argv.includes('--require');
const fail = (msg) => {
  if (require) {
    console.error(`build-hook: ${msg}`);
    process.exit(1);
  }
  console.warn(`build-hook: ${msg} — the extension will use the Node hook.`);
  process.exit(0);
};

if (process.platform !== 'darwin' || process.arch !== 'arm64') fail(`no Rust hook for ${process.platform}-${process.arch} yet`);

const cargo = [process.env.CARGO, 'cargo', path.join(os.homedir(), '.cargo', 'bin', 'cargo')].find(
  (c) => c && spawnSync(c, ['--version'], { stdio: 'ignore' }).status === 0,
);
if (!cargo) fail('cargo was not found');

const crate = path.resolve('native', 'hook');
const built = spawnSync(cargo, ['build', '--release', '--locked'], { cwd: crate, stdio: 'inherit' });
if (built.status !== 0) fail('cargo build failed');

const out = path.join(crate, 'target', 'release', 'agent-board-hook');
if (!existsSync(out)) fail(`${out} is missing`);
mkdirSync('bin', { recursive: true });
const dest = path.join('bin', `agent-board-hook-${process.platform}-${process.arch}`);
copyFileSync(out, dest);
console.log(`build-hook: ${dest}`);
