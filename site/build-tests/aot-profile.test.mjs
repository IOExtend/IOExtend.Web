import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, sep } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const sourceProject = fileURLToPath(new URL('../IOExtend.Web.csproj', import.meta.url));
const profileName = 'rvtio-scene.aotprofile';

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'ioextend-aot-test-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const checkout = join(root, 'checkout,with comma');
  const profileDir = join(checkout, 'aot');
  const output = join(root, 'obj');
  const project = join(checkout, 'IOExtend.Web.csproj');
  mkdirSync(profileDir, { recursive: true });
  mkdirSync(output);
  copyFileSync(sourceProject, project);
  const profile = join(profileDir, profileName);
  const bitcode = join(output, 'aot-instances.dll.bc');
  const cache = join(output, 'aot_compiler_cache.json');
  const run = (...properties) => spawnSync('dotnet', [
    'msbuild', project, '-nologo', '-verbosity:quiet', '-t:PrepareRvtAotProfile',
    '-getItem:MonoAOTCompilerDefaultAotArguments', '-p:_WasmShouldAOT=true',
    '-p:WasmDedup=false', '-p:_WasmIntermediateOutputPath=' + output + sep, ...properties,
  ], { encoding: 'utf8' });
  const aotArguments = (...properties) => {
    const result = run(...properties);
    assert.equal(result.status, 0, result.stdout + result.stderr);
    return JSON.parse(result.stdout).Items.MonoAOTCompilerDefaultAotArguments.map(item => item.Identity);
  };
  return { profile, bitcode, cache, output, run, aotArguments };
}

test('stages the profile and invalidates AOT outputs only when the profile changes', t => {
  const { profile, bitcode, cache, output, aotArguments } = fixture(t);
  const stagedProfile = join(output, 'aot-in', profileName);
  writeFileSync(profile, 'one');
  assert.deepEqual(aotArguments(), ['profile=' + profileName]);
  assert.equal(readFileSync(stagedProfile, 'utf8'), 'one');

  writeFileSync(bitcode, 'previous bitcode');
  writeFileSync(cache, '{}');
  assert.deepEqual(aotArguments(), ['profile=' + profileName]);
  assert.equal(existsSync(bitcode), true);
  assert.equal(existsSync(cache), true);

  const { atime, mtime } = statSync(profile);
  writeFileSync(profile, 'two');
  utimesSync(profile, atime, mtime);
  assert.deepEqual(aotArguments(), ['profile=' + profileName]);
  assert.equal(readFileSync(stagedProfile, 'utf8'), 'two');
  assert.equal(existsSync(bitcode), false);
  assert.equal(existsSync(cache), false);

  writeFileSync(bitcode, 'profiled bitcode');
  assert.deepEqual(aotArguments('-p:IOExtendAotProfile=false'), []);
  assert.equal(existsSync(bitcode), false);

  writeFileSync(bitcode, 'unprofiled bitcode');
  assert.deepEqual(aotArguments(), ['profile=' + profileName]);
  assert.equal(existsSync(bitcode), false);
});

test('reports a missing enabled profile and permits a build with profiling disabled', t => {
  const { run, aotArguments } = fixture(t);
  const result = run();
  assert.notEqual(result.status, 0);
  assert.match(result.stdout + result.stderr, /rvtio-scene\.aotprofile/);
  assert.deepEqual(aotArguments('-p:IOExtendAotProfile=false'), []);
});
