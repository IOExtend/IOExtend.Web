import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const script = fileURLToPath(new URL('./merge-pages.mjs', import.meta.url));

test('keeps the files of the previous release and drops those of older ones', async context => {
  const root = await mkdtemp(join(tmpdir(), 'merge-pages-'));
  context.after(() => rm(root, { recursive: true, force: true }));
  const pages = join(root, 'pages');
  const write = async (folder, files) => {
    for (const [name, text] of Object.entries(files)) {
      await mkdir(dirname(join(folder, name)), { recursive: true });
      await writeFile(join(folder, name), text);
    }
  };
  const publish = async (name, files) => {
    await write(join(root, name), files);
    execFileSync(process.execPath, [script, join(root, name), pages], { stdio: 'pipe' });
  };
  const versions = async () => (await readdir(join(pages, 'ui'))).sort();

  await write(pages, { '.git/HEAD': 'ref', 'index.html': '0', 'ui/0/site.js': '0' });
  await publish('1', { 'index.html': '1', 'ui/1/site.js': '1' });
  assert.deepEqual((await versions()), ['0', '1']);
  // Git on Windows may check the list out with CRLF.
  const list = join(pages, 'release-files.txt');
  await writeFile(list, (await readFile(list, 'utf8')).replaceAll('\n', '\r\n'));
  await publish('2', { 'index.html': '2', 'ui/2/site.js': '2' });
  assert.deepEqual((await readdir(join(pages, 'ui'), { recursive: true })).filter(name => name.endsWith('.js')).length, 2);
  await assert.rejects(readFile(join(pages, 'ui/0/site.js')), { code: 'ENOENT' });
  assert.equal(await readFile(join(pages, 'ui/1/site.js'), 'utf8'), '1');
  assert.equal(await readFile(join(pages, 'index.html'), 'utf8'), '2');
  assert.equal(await readFile(join(pages, '.git/HEAD'), 'utf8'), 'ref');
  await publish('2', {});
  assert.equal(await readFile(join(pages, 'ui/2/site.js'), 'utf8'), '2');
  assert.throws(() => execFileSync(process.execPath, [script, join(pages, 'ui'), pages], { stdio: 'pipe' }), /no index\.html/);
});
