import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

// The publish step of the release workflow, run as it is on a shallow checkout of gh-pages.
const workflow = (await readFile(new URL('../.github/workflows/release.yml', import.meta.url), 'utf8')).replaceAll('\r', '');
const step = workflow.split('- name: Publish to gh-pages\n        run: |\n')[1].split('\n      - name:')[0];
// On Windows a bare "bash" may be the one of WSL.
const bash = process.platform === 'win32'
  ? join(execFileSync('git', ['--exec-path'], { encoding: 'utf8' }).trim(), '../../../bin/bash.exe') : 'bash';

test('preserves the custom domain on publish and refuses older tags after a gh-pages edit', async context => {
  const root = await mkdtemp(join(tmpdir(), 'publish-release-'));
  context.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(join(root, 'gitconfig'), '');
  const env = {
    ...process.env, GIT_CONFIG_GLOBAL: join(root, 'gitconfig'), GIT_CONFIG_NOSYSTEM: '1',
    GIT_AUTHOR_NAME: 'test', GIT_AUTHOR_EMAIL: 'test@example.com',
    GIT_COMMITTER_NAME: 'test', GIT_COMMITTER_EMAIL: 'test@example.com',
    GITHUB_REPOSITORY: 'owner/site',
  };
  const git = (folder, ...args) => execFileSync('git', ['-C', folder, ...args], { env, encoding: 'utf8', stdio: 'pipe' });
  const origin = join(root, 'origin.git');
  git(root, 'init', '--quiet', '--bare', '--initial-branch=gh-pages', origin);
  // A commit made on gh-pages by hand.
  async function commit(name, text, message) {
    const folder = await mkdtemp(join(root, 'edit-'));
    git(root, 'clone', '--quiet', origin, folder);
    await writeFile(join(folder, name), text);
    git(folder, 'add', '--all');
    git(folder, 'commit', '--quiet', '--message', message);
    git(folder, 'push', '--quiet', 'origin', 'HEAD:gh-pages');
  }
  async function publish(tag) {
    const work = await mkdtemp(join(root, 'work-'));
    await mkdir(join(work, 'web/site'), { recursive: true });
    await copyFile(fileURLToPath(new URL('./merge-pages.mjs', import.meta.url)), join(work, 'web/site/merge-pages.mjs'));
    await mkdir(join(work, 'site'));
    await writeFile(join(work, 'site/index.html'), tag);
    await writeFile(join(work, `site/${tag}.js`), tag);
    // A depth of one, as actions/checkout fetches it.
    git(root, 'clone', '--quiet', '--no-local', '--depth', '1', origin, join(work, 'pages'));
    await writeFile(join(work, 'publish.sh'), `gh() { :; }\n${step.replace(/^ {10}/gm, '')}\n`);
    return spawnSync(bash, ['-e', 'publish.sh'], { cwd: work, env: { ...env, GITHUB_REF_NAME: tag }, encoding: 'utf8' });
  }
  const published = async tag => {
    const result = await publish(tag);
    assert.equal(result.status, 0, result.stdout + result.stderr);
  };
  const refused = async (tag, deployed) => {
    const head = git(origin, 'rev-parse', 'gh-pages');
    const result = await publish(tag);
    assert.equal(result.status, 1, result.stdout + result.stderr);
    assert.match(result.stdout, new RegExp(`${tag} is older than the deployed ${deployed};`));
    assert.equal(git(origin, 'rev-parse', 'gh-pages'), head);
  };
  const deployedFiles = () => git(origin, 'ls-tree', '--name-only', 'gh-pages').split('\n').filter(Boolean);

  // The branch as it was published by hand, before any tag.
  await commit('index.html', 'by hand', 'Publish the site');
  await published('v1.2.0');
  await commit('CNAME', 'site.example', 'Create CNAME');
  await refused('v1.1.0', 'v1.2.0');
  await refused('v1.2.0-rc1', 'v1.2.0');

  // A newer tag keeps the branch's custom domain, and a retry keeps the previous release's files.
  await published('v1.3.0');
  assert.equal(git(origin, 'show', 'gh-pages:CNAME'), 'site.example');
  await published('v1.3.0');
  assert.equal(git(origin, 'show', 'gh-pages:CNAME'), 'site.example');
  assert(deployedFiles().includes('v1.2.0.js'), deployedFiles().join());
  assert.equal(git(origin, 'show', 'gh-pages:release-tag.txt'), 'v1.3.0\n');

  // Reverting a publish puts the previous tag back, so a newer tag than that one can be published.
  await published('v1.5.0');
  const folder = await mkdtemp(join(root, 'edit-'));
  git(root, 'clone', '--quiet', origin, folder);
  git(folder, 'revert', '--no-edit', 'HEAD');
  git(folder, 'push', '--quiet', 'origin', 'HEAD:gh-pages');
  await published('v1.4.0');
});
