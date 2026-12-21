# RVT first-frame handoff for IOExtend.Web

The [cross-repository build matrix](https://github.com/IOExtend/RvtIO/blob/codex/rvt-first-frame-handoff/FIRST-FRAME.md) pins the matching kernel and viewer revisions. The goal is still open.

| Revision | Role |
|---|---|
| `8a4189fb0376a070583950b188011c51250ca720` | Baseline |
| `70757f9dfcff1eb8455b8cfd0eeb328d33ee6ad0` | Combined scripts for next and pair. Lend the existing scratch budget to a bounded RVT prefix during startup. Skip flushing discarded triangle pages on close. |
| `76a2e11949d190ed100d76cf271dde243b3d0cef` | Joint scripts. Defer decoder initialization until the GC profile decision and batch consecutive partition and IMS writes. |

The timed joint series used the **next kernel**, the baseline IOViewer and the existing separate operation runtimes. Preserve the normal GC retry, decoder fallback and integrity checks. A larger scratch cache reduced evictions but did not consistently reduce end-to-end latency. The extra memory is excluded.

## Reproduction

Use the [site build instructions](site/README.md) with Node 24 and .NET 11 WebAssembly tools. The measured viewer build used a local kernel and viewer checkout. For the viewer project, from `site` with absolute source directories and a fresh output directory, the relevant options are

```sh
dotnet publish IOExtend.Web.csproj -c Release -o "$PUBLISH" \
  "-p:RvtIOProgressSource=$RVTIO" "-p:IOViewerSource=$IOVIEWER" \
  -p:IOExtendAot=true -p:IOExtendPooledGc=true -p:IOExtendEarlyGeometry=true \
  -p:WasmEmitSymbolMap=true -p:CompressionEnabled=false
node --test *.test.mjs build-tests/*.test.mjs
```

Assemble the other operation and profile assets per the site instructions. Regenerate the versioned UI with `prepare-web-release.mjs` after changing scripts. Verify the module path actually used by index.html. Use isolated loopback static serving with COOP and COEP and a fresh Chromium profile on the same scratch volume as the native runner. Processing stays in the browser.

The joint scripts passed 132 JS tests and 11 build checks locally. The public browser checks covered the full package, rendering, element properties, HTML, GLB, OBJ, normalized IFC and downgrade with the reference omissions. Separate operation modules still import shared JS. Confirm those operations independently on the target workloads. An archive match alone does not prove a new browser run.

## Additional experiments

[Patch files](experiments/first-frame) are independent. Apply one at a time in a separate checkout of the specified base, using `git apply --check` first.

| Patch | Base | Scope |
|---|---|---|
| prefetch | Baseline | Prefix prefetch alone, already represented in combined. |
| batchread | Combined | Combine uncached full-page reads when eligible. |
| wake | Combined | Release decoder slots as jobs finish. |
| inputwalk | Joint | Overlap input caching with runtime startup. |

The first-frame clock stops at the main viewer showing the complete package. The early preview is excluded even when enabled. Track settled time separately.
