The files in this directory are a vendored snapshot of h5wasm
https://github.com/usnistgov/h5wasm

Bumped to upstream v0.10.1 (2026-05-22, by h-mayorquin) to pick up HDF5
object-reference support, which is needed to traverse the cross-table refs
in NWB icephys files (IntracellularRecordingsTable's electrodes.electrode
and responses.response / stimuli.stimulus compound columns, plus the
DynamicTableRegion `table` attributes).

Files:
  hdf5_hl.js         - v0.10.1 TS-compiled JS layer, with the only patch
                       being the import path: changed
                         import ModuleFactory from './hdf5_util.js';
                       to
                         import ModuleFactory from './hdf5_util_jfm.js';
                       so it picks up the renamed bundled glue.

  hdf5_util_jfm.js   - v0.10.1 Emscripten-generated JS+wasm glue (compiled
                       with Emscripten 4.0.23 against libhdf5-wasm
                       v0.6.0_4.0.23). The wasm binary is embedded as base64
                       inline (-s SINGLE_FILE), so there is no separate
                       wasmBinaryFile.js any more (the original split was
                       to keep git diffs small; here we no longer commit
                       multiple versions so the split adds no value).

  lazy_file.js       - Standalone module providing createLazyFile + the
                       adaptive prefetcher. Installed onto Module.FS at
                       runtime in RemoteH5Worker.js. Newer Emscripten
                       (>=4.0) aggressively dead-code-eliminates the
                       upstream FS.createLazyFile during link, so we
                       provide our own. Content was extracted from the
                       previous magland snapshot of hdf5_util_jfm.js
                       (jfm-patched) and rewritten as an ES module that
                       takes the Module object as a parameter.

  h5wasm_license.txt - MIT license from usnistgov/h5wasm, kept verbatim.
