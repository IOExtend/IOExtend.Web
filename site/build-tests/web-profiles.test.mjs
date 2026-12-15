import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const project = fileURLToPath(new URL('../IOExtend.Web.csproj', import.meta.url));
const cases = [
  ['default Debug', [], 'net11.0', '', ''],
  ['Release', ['-p:Configuration=Release'], 'net11.0', 'true', ''],
  ['Release with interpreter', ['-p:Configuration=Release', '-p:IOExtendAot=false'], 'net11.0', '', ''],
  ['threaded Release', ['-p:Configuration=Release', '-p:IOExtendThreaded=true'], 'net10.0', 'true', 'true'],
  ['fast reader Release', ['-p:Configuration=Release', '-p:IOExtendParallelReader=true'], 'net11.0', 'true', ''],
];

for (const [name, args, TargetFramework, RunAOTCompilation, WasmEnableThreads] of cases) {
  test(name, () => {
    const output = execFileSync('dotnet', [
      'msbuild', project, '-nologo',
      '-getProperty:TargetFramework,RunAOTCompilation,WasmEnableThreads',
      ...args,
    ], { encoding: 'utf8' });
    assert.deepEqual(JSON.parse(output).Properties, { TargetFramework, RunAOTCompilation, WasmEnableThreads });
  });
}
