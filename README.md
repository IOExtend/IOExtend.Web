# IOExtend.Web

Browser tools of IOExtend: view Revit (RVT, RFA) and Navisworks (NWC) models, export them to other formats and save RVT and RFA files for earlier Revit versions. RvtIO and NwcIO read the models in the browser on .NET WebAssembly, and IOViewer renders the scene. The model file stays in the browser.

- [`site/`](site/) is the web application. Building, running and checking it are described in [site/README.md](site/README.md) (in Russian).
- [`tools/NativeHtmlExport/`](tools/NativeHtmlExport/) is a native console exporter used as the reference when comparing the browser output.

The site builds against source checkouts of [RvtIO](https://github.com/IOExtend/RvtIO) and, optionally, [IOViewer](https://github.com/IOExtend/IOViewer), passed with `-p:RvtIOProgressSource` and `-p:IOViewerSource`. NwcIO comes as a NuGet package.

Pushing a `v*` tag builds the site and publishes it to [GitHub Pages](https://ioextend.github.io/IOExtend.Web/).

This code moved here, with its history, from the [IOExtend/.github](https://github.com/IOExtend/.github) repository.

## License

[MIT](LICENSE)
