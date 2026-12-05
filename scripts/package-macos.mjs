import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';

const run = promisify(execFile);

export async function packageMacOS(project) {
  if (process.platform !== 'darwin') throw new Error('macOS 应用必须在 macOS 上打包。');
  const { version } = JSON.parse(await readFile(path.join(project, 'package.json'), 'utf8'));
  if (!/^\d+\.\d+\.\d+(?:-[a-zA-Z0-9.-]+)?$/.test(version)) throw new Error('无效版本号');
  // Only bundle the freshly built application, never Application Support or a user's library.
  const app = path.join(project, 'src-tauri/target/release/bundle/macos/Rhine Music.app');
  for (const file of ['MacOS/rhine-music', 'Resources/web/index.html', 'Resources/web/licenses/rust-dependencies.txt']) {
    await stat(path.join(app, 'Contents', file));
  }
  await run('/usr/bin/codesign', ['--verify', '--deep', '--strict', app]);
  const release = path.join(project, 'release');
  await mkdir(release, { recursive: true });
  const name = `Rhine-Music-${version}-macos-${process.arch}.zip`;
  const archive = path.join(release, name);
  await run('/usr/bin/ditto', ['-c', '-k', '--sequesterRsrc', '--keepParent', app, archive]);
  const bytes = await readFile(archive);
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  await writeFile(path.join(release, `SHA256SUMS-macos-${process.arch}.txt`), `${sha256}  ${name}\n`);
  return { archive, sha256, bytes: bytes.length };
}
