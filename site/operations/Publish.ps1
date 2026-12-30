param(
    [Parameter(Mandatory)] [string] $Site,
    [Parameter(Mandatory)] [string] $Build,
    [Parameter(Mandatory)] [string] $RvtIOProgressSource,
    [Parameter(Mandatory)] [string] $NwcIOSource,
    [Parameter(Mandatory)] [string] $DowngradeSource,
    [Alias('ExportLargeHeap')] [switch] $LargeHeap,
    [string] $IOViewerSource,
    [string] $DwgIOSource,
    [string] $IfcIOSource,
    [string] $PclIOSource,
    [string] $ParallelDowngradeGzipWasm,
    [switch] $ParallelDowngradeRecords,
    [string] $DowngradeInflateZlibHeaders,
    [switch] $DowngradePayloadCache,
    [bool] $RvtIOPartitionScratch = $true
)

$ErrorActionPreference = 'Stop'
$operations = Join-Path $PSScriptRoot 'IOExtend.Operations.csproj'
$siteRoot = (Resolve-Path -LiteralPath $Site).Path
if (!(Test-Path -LiteralPath (Join-Path $siteRoot 'index.html'))) {
    throw 'Site must point to the published wwwroot containing index.html.'
}
$Build = [IO.Path]::GetFullPath($Build)
if ($ParallelDowngradeGzipWasm) {
    if (!$LargeHeap) { throw 'Parallel downgrade compression requires the large-operation AOT build.' }
    $ParallelDowngradeGzipWasm = (Resolve-Path -LiteralPath $ParallelDowngradeGzipWasm).Path
    if (!(Test-Path -LiteralPath $ParallelDowngradeGzipWasm -PathType Leaf)) {
        throw 'ParallelDowngradeGzipWasm must point to a compiled compression module.'
    }
}
if ($DowngradeInflateZlibHeaders) {
    if (!$LargeHeap) { throw 'Native downgrade decompression requires the large-operation AOT build.' }
    $DowngradeInflateZlibHeaders = (Resolve-Path -LiteralPath $DowngradeInflateZlibHeaders).Path
    foreach ($header in @('zlib.h', 'zconf.h')) {
        if (!(Test-Path -LiteralPath (Join-Path $DowngradeInflateZlibHeaders $header) -PathType Leaf)) {
            throw "Missing $header in $DowngradeInflateZlibHeaders."
        }
    }
}

function Publish-Tool([string] $name, [string] $project, [string[]] $properties) {
    $folder = Join-Path $Build $name
    $output = Join-Path $folder 'publish'
    dotnet publish $project -c Release -m:1 -nodeReuse:false --artifacts-path (Join-Path $folder 'artifacts') -o $output @properties
    if ($LASTEXITCODE -ne 0) { throw "Could not build $name." }
    $destination = Join-Path $siteRoot $name
    New-Item -ItemType Directory -Path $destination -Force | Out-Null
    Copy-Item -Path (Join-Path $output 'wwwroot/*') -Destination $destination -Recurse -Force
}

Publish-Tool 'scene-reader' (Join-Path $PSScriptRoot '../scene-reader/IOExtend.SceneReader.csproj') @(
    "-p:NwcIOSource=$((Resolve-Path -LiteralPath $NwcIOSource).Path)"
    if ($DwgIOSource) { "-p:DwgIOSource=$((Resolve-Path -LiteralPath $DwgIOSource).Path)" }
    if ($IfcIOSource) { "-p:IfcIOSource=$((Resolve-Path -LiteralPath $IfcIOSource).Path)" }
    if ($IOViewerSource) { "-p:IOViewerSource=$((Resolve-Path -LiteralPath $IOViewerSource).Path)" }
    if ($PclIOSource) { "-p:PclIOSource=$((Resolve-Path -LiteralPath $PclIOSource).Path)" }
)
Publish-Tool 'model-export' $operations @(
    "-p:RvtIOProgressSource=$((Resolve-Path -LiteralPath $RvtIOProgressSource).Path)"
    "-p:NwcIOSource=$((Resolve-Path -LiteralPath $NwcIOSource).Path)"
    "-p:CustomAfterMicrosoftCommonTargets=$(Join-Path $PSScriptRoot 'compat/BrowserRvt.targets')"
    "-p:IOExtendLargeOperationHeap=$($LargeHeap.IsPresent.ToString().ToLowerInvariant())"
    "-p:RvtIOPartitionScratch=$($RvtIOPartitionScratch.ToString().ToLowerInvariant())"
    if ($IOViewerSource) { "-p:IOViewerSource=$((Resolve-Path -LiteralPath $IOViewerSource).Path)" }
)
Publish-Tool 'revit-downgrade' $operations @(
    "-p:DowngradeSource=$((Resolve-Path -LiteralPath $DowngradeSource).Path)"
    "-p:IOExtendLargeOperationHeap=$($LargeHeap.IsPresent.ToString().ToLowerInvariant())"
    if ($ParallelDowngradeGzipWasm) { '-p:IOExtendParallelDowngradeGzip=true' }
    if ($ParallelDowngradeRecords.IsPresent) { '-p:IOExtendParallelDowngradeRecords=true' }
    if ($DowngradeInflateZlibHeaders) { "-p:RvtIOExactZlibHeaders=$DowngradeInflateZlibHeaders" }
    if ($DowngradePayloadCache.IsPresent) { '-p:IOExtendDowngradePayloadCache=true' }
)
if ($ParallelDowngradeGzipWasm) {
    $gzipFolder = Join-Path $siteRoot 'parallel-gzip'
    $gzipSource = Join-Path $PSScriptRoot '../parallel/gzip'
    New-Item -ItemType Directory -Path $gzipFolder -Force | Out-Null
    foreach ($script in @('compress-worker.js', 'downgrade-gzip-pool.mjs')) {
        Copy-Item -LiteralPath (Join-Path $gzipSource $script) -Destination $gzipFolder -Force
    }
    Copy-Item -LiteralPath $ParallelDowngradeGzipWasm -Destination (Join-Path $gzipFolder 'compress-member.wasm') -Force
}
if ($ParallelDowngradeRecords.IsPresent) {
    foreach ($script in @('downgrade-record-worker.js', 'downgrade-record-pool.js')) {
        Copy-Item -LiteralPath (Join-Path $PSScriptRoot "../parallel/records/$script") -Destination $siteRoot -Force
    }
}

node (Join-Path $PSScriptRoot '../prepare-web-release.mjs') $siteRoot
if ($LASTEXITCODE -ne 0) { throw 'Could not prepare the site release.' }
