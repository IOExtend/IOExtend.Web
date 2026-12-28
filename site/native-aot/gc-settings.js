// The collector reads its settings from the environment before managed code starts, so the loader's
// withEnvironmentVariable comes too late for it. The page's workers leave the settings in this global.
Module['preRun'] = [].concat(Module['preRun'] ?? [], () => Object.assign(ENV, globalThis.IOEXTEND_GC_SETTINGS));
