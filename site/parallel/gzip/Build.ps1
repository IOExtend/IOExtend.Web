param(
    [Parameter(Mandatory)] [string] $ZlibHeaders,
    [Parameter(Mandatory)] [string] $Output,
    [string] $DotnetRoot = (Split-Path -Parent (Get-Command dotnet).Source),
    [string] $RuntimeVersion = '11.0.0'
)

$ErrorActionPreference = 'Stop'
$headers = (Resolve-Path -LiteralPath $ZlibHeaders).Path
foreach ($header in @('zlib.h', 'zconf.h')) {
    if (!(Test-Path -LiteralPath (Join-Path $headers $header) -PathType Leaf)) {
        throw "Missing $header in $headers."
    }
}

$packs = Join-Path $DotnetRoot 'packs'
$sdk = Join-Path $packs "Microsoft.NET.Runtime.Emscripten.6.0.2.Sdk.win-x64/$RuntimeVersion/tools"
$emscripten = Join-Path $sdk 'emscripten'
$cache = Join-Path $packs "Microsoft.NET.Runtime.Emscripten.6.0.2.Cache.win-x64/$RuntimeVersion/tools/emscripten/cache"
$node = Join-Path $packs "Microsoft.NET.Runtime.Emscripten.6.0.2.Node.win-x64/$RuntimeVersion/tools/bin/node.exe"
$python = Join-Path $packs "Microsoft.NET.Runtime.Emscripten.6.0.2.Python.win-x64/$RuntimeVersion/tools/python.exe"
$libz = Join-Path $packs "Microsoft.NETCore.App.Runtime.Mono.browser-wasm/$RuntimeVersion/runtimes/browser-wasm/native/libz.a"
$compiler = Join-Path $emscripten 'emcc.py'
foreach ($file in @($node, $python, $libz, $compiler)) {
    if (!(Test-Path -LiteralPath $file -PathType Leaf)) { throw "Missing workload file $file." }
}

$env:EM_CONFIG = Join-Path $emscripten '.emscripten'
$env:EM_CACHE = $cache
$env:DOTNET_EMSCRIPTEN_LLVM_ROOT = Join-Path $sdk 'bin'
$env:DOTNET_EMSCRIPTEN_BINARYEN_ROOT = $sdk
$env:DOTNET_EMSCRIPTEN_NODE_JS = $node
$source = Join-Path $PSScriptRoot 'compress-member.c'
$options = @(
    '-O3', '--no-entry', '-sSTANDALONE_WASM=1', '-sINITIAL_MEMORY=2097152', '-sALLOW_MEMORY_GROWTH=0',
    '-sEXPORTED_FUNCTIONS=_source_buffer,_output_buffer,_buffer_capacity,_encode_member'
)
& $python $compiler $source "-I$headers" $libz @options -o $Output
exit $LASTEXITCODE
