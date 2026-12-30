import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { cp, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const site = fileURLToPath(new URL('..', import.meta.url));

test('a site with the native reader can be prepared again when the operations are added', async t => {
  const root = await mkdtemp(join(tmpdir(), 'ioextend-release-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await cp(join(site, 'wwwroot'), root, { recursive: true });
  await writeFile(join(root, 'reader-profile.js'), 'export const threaded = false;\nexport const nativeAot = true;\n');
  // The build adds these two from the packages of the reader.
  for (const name of ['partition-inflate.js', 'partition-inflate-worker.js']) await writeFile(join(root, name), 'export {};\n');
  await mkdir(join(root, '_framework'));
  await writeFile(join(root, '_framework/dotnet.js'), 'export const dotnet = {};\n');
  await writeFile(join(root, '_framework/dotnet.native.wasm'), Uint8Array.of(0, 97, 115, 109));

  const prepare = () => execFileSync(process.execPath, [join(site, 'prepare-web-release.mjs'), root], { stdio: 'pipe' });
  async function snapshot() {
    const [version, ...others] = await readdir(join(root, '_framework'));
    assert.deepEqual(others, []);
    const revision = /ui\/[0-9a-f]+/.exec(await readFile(join(root, 'index.html'), 'utf8'))[0];
    const reader = await readFile(join(root, revision, 'reader.js'), 'utf8');
    assert.ok(reader.includes(`'../../_framework/${version}/dotnet.js'`));
    return { version, revision, reader, files: (await readdir(join(root, '_framework', version))).sort() };
  }
  prepare();
  const first = await snapshot();
  assert.ok(first.files.includes('dotnet.native.wasm'));
  prepare();
  assert.deepEqual(await snapshot(), first);
});
