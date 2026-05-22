/**
 * Lazy-loaded virtual file for the Emscripten FS that streams chunks over
 * HTTP range requests, with an adaptive prefetcher that batches up to ~15 MB
 * of contiguous chunks when sequential access is detected.
 *
 * Extracted from magland/remote-h5-worker's vendored hdf5_util_jfm.js (the
 * patched Emscripten output), which itself was a modification of Emscripten's
 * stock library_fs.js createLazyFile. Adapted here as a standalone module
 * because newer Emscripten (>=4.0) aggressively dead-code-eliminates the
 * createLazyFile method during link unless it's referenced — which made
 * bundling it into the rebuilt h5wasm fragile. Installing it onto FS at
 * runtime (after h5wasm.ready) avoids the DCE problem entirely.
 *
 * Usage:
 *   import h5wasm from "./h5wasm/hdf5_hl.js";
 *   import { installCreateLazyFile } from "./h5wasm/lazy_file.js";
 *   await h5wasm.ready;
 *   installCreateLazyFile(h5wasm.Module);
 *   // now FS.createLazyFile(parent, name, url, canRead, canWrite,
 *   //                       headResponseHeaders, chunkSize) is available
 */

export function installCreateLazyFile(Module) {
  const FS = Module.FS;
  const HEAP8 = Module.HEAP8;
  // Tiny fallbacks for Emscripten internals we don't get exported.
  const out = (typeof Module.out === "function") ? Module.out : (s) => console.log(s);
  const mmapAlloc =
    typeof Module._mmapAlloc === "function" ? Module._mmapAlloc :
    typeof Module.mmapAlloc === "function" ? Module.mmapAlloc :
    (length) => {
      // Fallback: regular malloc. libhdf5 doesn't call mmap so this branch is
      // never exercised in our use case; included for completeness.
      return Module._malloc ? Module._malloc(length) : 0;
    };
  const intArrayFromString = (str) => {
    // Minimal ASCII helper used only on the (rare) responseText fallback
    // path. Modern browsers return ArrayBuffer so this is unused.
    const out = new Uint8Array(str.length);
    for (let i = 0; i < str.length; i++) out[i] = str.charCodeAt(i) & 0xff;
    return out;
  };
  // The original code checks `if (typeof XMLHttpRequest != 'undefined')` and
  // `ENVIRONMENT_IS_WORKER`. We assume we're in a Web Worker context (that's
  // the only place createLazyFile works because it uses synchronous XHR).
  const ENVIRONMENT_IS_WORKER = true;

  FS.createLazyFile = function createLazyFile(parent, name, url, canRead, canWrite, headResponseHeaders, chunkSize) {
    // Adaptive prefetcher: tracks sequential reads and batches up.
    let smartLastChunkNum = -99;
    let smartNumChunksInString = 1;
    const smartDetermineChunkRangeToLoad = (chunkNum, datalength) => {
      if (chunkNum === smartLastChunkNum + 1) {
        smartNumChunksInString = Math.ceil(smartNumChunksInString * 1.5);
        smartNumChunksInString = Math.min(smartNumChunksInString, Math.ceil(15 * 1024 * 1024 / chunkSize));
      } else {
        smartNumChunksInString = Math.floor(smartNumChunksInString / 1.5);
        smartNumChunksInString = Math.max(smartNumChunksInString, 1);
      }
      const ret = [chunkNum, chunkNum + smartNumChunksInString];
      ret[1] = Math.min(ret[1], Math.floor(datalength / chunkSize) + 1);
      smartLastChunkNum = ret[1] - 1;
      return ret;
    };

    function LazyUint8Array() {
      this.lengthKnown = false;
      this.chunks = {};
    }
    LazyUint8Array.prototype.get = function LazyUint8Array_get(idx) {
      if (idx > this.length - 1 || idx < 0) {
        return undefined;
      }
      const chunkOffset = idx % this.chunkSize;
      const chunkNum = idx / this.chunkSize | 0;
      return this.getter(chunkNum)[chunkOffset];
    };
    LazyUint8Array.prototype.setDataGetter = function LazyUint8Array_setDataGetter(getter) {
      this.getter = getter;
    };
    LazyUint8Array.prototype.cacheLength = function LazyUint8Array_cacheLength() {
      // Use pre-fetched response headers (skipping a HEAD round-trip; DANDI's
      // S3 bucket doesn't allow HEAD over CORS).
      const datalength = Number(headResponseHeaders["Content-length"]);
      let header;
      const hasByteServing = (header = headResponseHeaders["Accept-Ranges"]) && header === "bytes";
      const usesGzip = (header = headResponseHeaders["Content-Encoding"]) && header === "gzip";
      if (!hasByteServing) {
        throw new Error("We are not going to support hasByteServing = false");
      }
      if (!hasByteServing) chunkSize = datalength;

      const doXHR = (from, to) => {
        if (from > to) throw new Error("invalid range (" + from + ", " + to + ") or no bytes requested!");
        if (to > datalength - 1) throw new Error("only " + datalength + " bytes available! programmer error!");
        const xhr = new XMLHttpRequest();
        xhr.open("GET", url, false);
        if (datalength !== chunkSize) {
          xhr.setRequestHeader("Range", "bytes=" + from + "-" + to);
        }
        xhr.responseType = "arraybuffer";
        if (xhr.overrideMimeType) {
          xhr.overrideMimeType("text/plain; charset=x-user-defined");
        }
        xhr.send(null);
        if (!(xhr.status >= 200 && xhr.status < 300 || xhr.status === 304)) {
          throw new Error("Couldn't load " + url + ". Status: " + xhr.status);
        }
        if (xhr.response !== undefined) {
          return new Uint8Array(xhr.response || []);
        }
        return intArrayFromString(xhr.responseText || "");
      };

      const lazyArray = this;
      lazyArray.setDataGetter((chunkNum) => {
        if (typeof lazyArray.chunks[chunkNum] === "undefined") {
          const chunkRangeToLoad = smartDetermineChunkRangeToLoad(chunkNum, datalength);
          let start = chunkRangeToLoad[0] * chunkSize;
          let end = chunkRangeToLoad[1] * chunkSize - 1;
          end = Math.min(end, datalength - 1);
          const concatenatedData = doXHR(start, end);
          if (chunkRangeToLoad[1] - chunkRangeToLoad[0] === 1) {
            lazyArray.chunks[chunkRangeToLoad[0]] = concatenatedData;
          } else {
            for (let num = chunkRangeToLoad[0]; num < chunkRangeToLoad[1]; num++) {
              lazyArray.chunks[num] = concatenatedData.subarray(
                (num - chunkRangeToLoad[0]) * chunkSize,
                (num - chunkRangeToLoad[0] + 1) * chunkSize,
              );
            }
          }
        }
        if (typeof lazyArray.chunks[chunkNum] === "undefined") {
          throw new Error("doXHR failed!");
        }
        return lazyArray.chunks[chunkNum];
      });

      if (usesGzip || !datalength) {
        chunkSize = 1;
        const firstChunk = this.getter(0);
        this._length = firstChunk.length;
        this._chunkSize = firstChunk.length;
        out("LazyFiles on gzip forces download of the whole file when length is accessed");
      } else {
        this._length = datalength;
        this._chunkSize = chunkSize;
      }
      this.lengthKnown = true;
    };

    let properties;
    if (typeof XMLHttpRequest !== "undefined") {
      if (!ENVIRONMENT_IS_WORKER) {
        throw new Error("Cannot do synchronous binary XHRs outside webworkers in modern browsers. Use --embed-file or --preload-file in emcc");
      }
      const lazyArray = new LazyUint8Array();
      Object.defineProperties(lazyArray, {
        length: {
          get: function () {
            if (!this.lengthKnown) this.cacheLength();
            return this._length;
          },
        },
        chunkSize: {
          get: function () {
            if (!this.lengthKnown) this.cacheLength();
            return this._chunkSize;
          },
        },
      });
      properties = { isDevice: false, contents: lazyArray };
    } else {
      properties = { isDevice: false, url: url };
    }

    const node = FS.createFile(parent, name, properties, canRead, canWrite);
    if (properties.contents) {
      node.contents = properties.contents;
    } else if (properties.url) {
      node.contents = null;
      node.url = properties.url;
    }
    Object.defineProperties(node, {
      usedBytes: {
        get: function () {
          return this.contents.length;
        },
      },
    });

    const stream_ops = {};
    const keys = Object.keys(node.stream_ops);
    keys.forEach((key) => {
      const fn = node.stream_ops[key];
      stream_ops[key] = function forceLoadLazyFile() {
        FS.forceLoadFile(node);
        return fn.apply(null, arguments);
      };
    });

    function writeChunks(stream, buffer, offset, length, position) {
      const contents = stream.node.contents;
      if (position >= contents.length) return 0;
      const size = Math.min(contents.length - position, length);
      if (contents.slice) {
        for (let i = 0; i < size; i++) {
          buffer[offset + i] = contents[position + i];
        }
      } else {
        for (let i = 0; i < size; i++) {
          buffer[offset + i] = contents.get(position + i);
        }
      }
      return size;
    }
    stream_ops.read = (stream, buffer, offset, length, position) => {
      FS.forceLoadFile(node);
      return writeChunks(stream, buffer, offset, length, position);
    };
    stream_ops.mmap = (stream, length, position, prot, flags) => {
      FS.forceLoadFile(node);
      const ptr = mmapAlloc(length);
      if (!ptr) {
        throw new FS.ErrnoError(48);
      }
      writeChunks(stream, HEAP8, ptr, length, position);
      return { ptr: ptr, allocated: true };
    };
    node.stream_ops = stream_ops;
    return node;
  };
}
