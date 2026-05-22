import h5wasm, { Reference } from "./h5wasm/hdf5_hl.js";
import { installCreateLazyFile } from "./h5wasm/lazy_file.js";

const globalFiles = {}
const globalGroupCache = {}
const globalDatasetCache = {}

let lazyFileInstalled = false
let cachedModule = null

const initializeIfNeeded = async (url, chunkSize) => {
    if (globalFiles[url + '|' + chunkSize]) {
        return
    }
    // `h5wasm.ready` resolves to the Emscripten Module object (which carries
    // FS as a property). We install our adaptive-prefetcher createLazyFile
    // onto FS once per worker. Newer Emscripten (>=4) dead-code-eliminates
    // the upstream createLazyFile out of the build, so we provide our own.
    const Module = await h5wasm.ready
    cachedModule = Module
    if (!lazyFileInstalled) {
        installCreateLazyFile(Module)
        lazyFileInstalled = true
    }
    const FS = Module.FS

    const controller = new AbortController();
    const signal = controller.signal;
    const response = await fetch(url, { signal }) // this is the only reason we need this function to be async
    const headResponseHeaders = {
        "Content-length": response.headers.get("Content-length"),
        // "Accept-Ranges": response.headers.get("Accept-Ranges"),
        "Accept-Ranges": "bytes", // force this for now
        "Content-Encoding": response.headers.get("Content-Encoding"),
    }
    controller.abort();

    // compute hash of url + '|' + chunkSize
    const hash = (url + '|' + chunkSize).split('').reduce((a,b)=>{a=((a<<5)-a)+b.charCodeAt(0);return a&a},0)
    const fname = `${hash}.h5`
    FS.createLazyFile('/', fname, url, true, false, headResponseHeaders, chunkSize);

    const file = new h5wasm.File(fname);
    globalFiles[url + '|' + chunkSize] = file
}

const smallChunkSize = 1024 * 20

// ---------------------------------------------------------------------------
// HDF5 reference handling.
//
// The neurosift frontend already recognizes `{_REFERENCE: {path}}` markers as
// cross-table links (DynamicTable.tsx:565, valueToElement.tsx:38-39). That's
// the shape LINDI's JSON manifest delivers. Our job in the worker is to
// produce the same shape, so the rest of the stack doesn't have to know
// whether it's reading a LINDI sidecar or our wasm-worker path.
//
// HDF5 references appear in three places in NWB icephys (and elsewhere):
//   1. Attribute values (e.g. DynamicTableRegion.column.attrs.table).
//   2. Bare ref-dtype datasets (e.g. IRT.electrodes.electrode), where every
//      cell is one Reference token.
//   3. Compound dtype with a ref field (e.g. IRT.responses.response, whose
//      third member is a ref to a PatchClampSeries). Upstream h5wasm
//      v0.10.1's high-level wrapper has a bug here: process_data's H5T_REFERENCE
//      branch uses metadata.total_size, which is undefined for compound
//      member metadata, so the ref byte slice is dropped into []. We work
//      around by reading raw bytes via Module.get_dataset_data and parsing
//      each row by known member offsets.

// Duck-typed Reference test (the Reference class from named-export isn't on
// the default-exported h5wasm object, but every ref token carries
// `ref_data: Uint8Array(8)` for object refs).
const isRefLike = (v) => v && typeof v === 'object' && v.ref_data instanceof Uint8Array

// Dereference + wrap as the {_REFERENCE: {path}} shape the UI expects.
const refToWire = (file, ref) => {
    try {
        const target = file.dereference(ref)
        return { _REFERENCE: { path: target?.path || null } }
    } catch (e) {
        return { _REFERENCE: { path: null, error: String(e) } }
    }
}

// Used for attribute .value, which is wrapped in a length-1 array even for
// scalar attrs. Pass the file (for dereferencing) and the raw .value.
const resolveAttrValue = (file, value) => {
    if (value == null) return value
    if (Array.isArray(value)) {
        if (value.length === 1 && isRefLike(value[0])) {
            return refToWire(file, value[0])
        }
        if (value.some(isRefLike)) {
            return value.map(v => isRefLike(v) ? refToWire(file, v) : v)
        }
        return value
    }
    if (isRefLike(value)) return refToWire(file, value)
    return value
}

// Test if metadata describes a compound dtype with at least one ref field.
const isCompoundWithRef = (metadata) => {
    const members = metadata?.compound_type?.members
    if (!Array.isArray(members)) return false
    return members.some(m => m?.ref_type === 'object' || m?.type === 7)
}

// Compound-with-ref workaround: read raw bytes from the wasm side and parse
// rows manually by member offset. Returns an array of plain JS objects with
// member-name keys. Ref fields are replaced with `{_REFERENCE: {path}}`.
// `slice` is the optional [[start, stop]] format the worker already accepts.
const readCompoundWithRefs = (file, dataset, slice) => {
    if (!cachedModule) throw new Error('Module not initialized')
    const Module = cachedModule
    const meta = dataset.metadata
    const rowSize = meta.size
    const totalRows = slice ? (slice[0][1] - slice[0][0]) : meta.total_size
    const startOffset = slice ? BigInt(slice[0][0]) : 0n
    if (totalRows <= 0) return []
    const nbytes = rowSize * totalRows
    const dataPtr = Module._malloc(nbytes)
    try {
        Module.get_dataset_data(
            dataset.file_id,
            dataset.path,
            [BigInt(totalRows)],
            [startOffset],
            [1n],
            BigInt(dataPtr),
        )
        const rawBytes = Module.HEAPU8.slice(dataPtr, dataPtr + nbytes)
        const rows = []
        // LINDI emits compound rows as positional arrays
        // ([idx_start, count, {_REFERENCE:{path}}]), and neurosift's
        // chainHelpers.extractCompoundRow indexes by [0], [1], [2]. We
        // match that shape, not a named-field object.
        for (let i = 0; i < totalRows; i++) {
            const rowOffset = i * rowSize
            const view = new DataView(
                rawBytes.buffer,
                rawBytes.byteOffset + rowOffset,
                rowSize,
            )
            const row = []
            for (const member of meta.compound_type.members) {
                const memberSlice = rawBytes.slice(
                    rowOffset + member.offset,
                    rowOffset + member.offset + member.size,
                )
                if (member.ref_type === 'object' || member.type === 7) {
                    row.push(refToWire(file, new Reference(memberSlice)))
                } else {
                    row.push(parseScalarMember(view, member))
                }
            }
            rows.push(row)
        }
        return rows
    } finally {
        Module._free(dataPtr)
    }
}

// Parse one scalar compound member from the row's DataView, using its
// declared (size, signed, littleEndian) metadata. Covers int/uint 1/2/4/8
// and float 4/8 — enough for the icephys IRT compound and most other NWB
// compound members. Throws on anything more exotic so we notice and extend.
const parseScalarMember = (view, member) => {
    const le = member.littleEndian !== false
    const size = member.size
    const signed = !!member.signed
    if (member.type === 1) {
        // H5T_FLOAT
        if (size === 4) return view.getFloat32(member.offset, le)
        if (size === 8) return view.getFloat64(member.offset, le)
    }
    if (member.type === 0) {
        // H5T_INTEGER
        if (size === 1) return signed ? view.getInt8(member.offset) : view.getUint8(member.offset)
        if (size === 2) return signed ? view.getInt16(member.offset, le) : view.getUint16(member.offset, le)
        if (size === 4) return signed ? view.getInt32(member.offset, le) : view.getUint32(member.offset, le)
        if (size === 8) return signed ? view.getBigInt64(member.offset, le) : view.getBigUint64(member.offset, le)
    }
    throw new Error(`Unsupported compound member type (type=${member.type}, size=${size}, signed=${signed})`)
}

const getGroup = async (url, path, chunkSize) => {
    const kk = `${url}|${path}`
    if (globalGroupCache[kk]) {
        return globalGroupCache[kk]
    }
    await initializeIfNeeded(url, chunkSize)
    const file = globalFiles[url + '|' + chunkSize]
    if (!file) {
        throw new Error('unexpected: file not initialized')
    }
    const group = file.get(path)
    if (!group) {
        return undefined
    }
    const subgroups = []
    const datasets = []
    for (const item of group.items()) {
        const subName = item[0]
        const x = item[1]
        if (x.type === 'Group') {
            const subgroupAttrs = {}
            for (let attributeKey in x.attrs) {
                subgroupAttrs[attributeKey] = resolveAttrValue(file, x.attrs[attributeKey].value)
            }
            subgroups.push({
                name: subName,
                path: x.path,
                attrs: subgroupAttrs
            })
        }
        else if (x.type === 'Dataset') {
            const datasetAttrs = {}
            for (let attributeKey in x.attrs) {
                datasetAttrs[attributeKey] = resolveAttrValue(file, x.attrs[attributeKey].value)
            }
            datasets.push({
                name: subName,
                path: x.path,
                shape: x.shape,
                dtype: x.dtype,
                attrs: datasetAttrs
            })
        }
    }
    const attrs = {}
    for (let attributeKey in group.attrs) {
        attrs[attributeKey] = resolveAttrValue(file, group.attrs[attributeKey].value)
    }
    const group0 = {
        path,
        subgroups,
        datasets,
        attrs
    }
    globalGroupCache[kk] = group0
    return group0
}

const getDataset = async (url, path, chunkSize) => {
    const kk = `${url}|${path}|${chunkSize}`
    if (globalDatasetCache[kk]) {
        return globalDatasetCache[kk]
    }
    await initializeIfNeeded(url, chunkSize)
    const file = globalFiles[url + '|' + chunkSize]
    if (!file) {
        throw new Error('unexpected: file not initialized')
    }
    const dataset = file.get(path)
    if (!dataset) {
        throw new Error(`Dataset not found: ${path}`)
    }
    globalDatasetCache[kk] = dataset
    return dataset
}


self.onmessage = function (e) {
    const d = e.data
    const handleRequest = async (d) => {
        const req = d.request
        const sendResponse = (response) => {
            self.postMessage({
                type: 'response',
                requestId: d.requestId,
                response
            })
        }
        if (req.type === 'getGroup') {
            let group
            try {
                group = await getGroup(req.url, req.path, req.chunkSize || smallChunkSize)
            }
            catch (e) {
                sendResponse({
                    success: false,
                    error: e.message
                })
                return
            }
            if (!group) {
                sendResponse({
                    success: false,
                    error: `Group not found ***: ${req.path || '<undefined>'}`
                })
                return
            }
            sendResponse({
                success: true,
                group
            })
        }
        else if (req.type === 'getDataset') {
            let dataset
            try {
                dataset = await getDataset(req.url, req.path, req.chunkSize || smallChunkSize)
            }
            catch (e) {
                sendResponse({
                    success: false,
                    error: e.message
                })
                return
            }
            const file = globalFiles[req.url + '|' + (req.chunkSize || smallChunkSize)]
            const attrs = {}
            for (let attributeKey in dataset.attrs) {
                attrs[attributeKey] = resolveAttrValue(file, dataset.attrs[attributeKey].value)
            }
            const ds0 = {
                path: req.path,
                attrs,
                dtype: dataset.dtype,
                shape: dataset.shape
            }
            sendResponse({
                success: true,
                dataset: ds0
            })
        }
        else if (req.type === 'getDatasetData') {
            let data
            try {
                const dataset = await getDataset(req.url, req.path, req.chunkSize || smallChunkSize)
                const file = globalFiles[req.url + '|' + (req.chunkSize || smallChunkSize)]
                const meta = dataset.metadata
                const isBareRef = (meta?.type === 7) && (!meta.compound_type)
                if (isCompoundWithRef(meta)) {
                    // Workaround: upstream's compound-row deserializer drops
                    // ref fields. Read raw bytes and parse manually.
                    data = readCompoundWithRefs(file, dataset, req.slice)
                } else if (isBareRef) {
                    const cells = req.slice ? dataset.slice(req.slice) : dataset.value
                    data = (cells || []).map(c => isRefLike(c) ? refToWire(file, c) : c)
                } else if (req.slice) {
                    data = dataset.slice(req.slice)
                } else {
                    data = dataset.value
                }
            }
            catch (e) {
                sendResponse({
                    success: false,
                    error: e.message
                })
                return
            }
            sendResponse({
                success: true,
                data
            })
        }
    }
    if (d.type === 'request') {
        handleRequest(d)
    }
}

// const read_slice_one_column_at_a_time = (dataset, slice) => {
//     const columns = []
//     for (let c = slice[1][0]; c < slice[1][1]; c++) {
//         const slice0 = [slice[0], [c, c + 1]]
//         const data = dataset.slice(slice0)
//         columns.push(data)
//     }
//     // concatenate columns, each is of type Float32Array | Float64Array | Int8Array | Int16Array | Int32Array | Uint8Array | Uint16Array | Uint32Array
//     const dtype = columns[0].constructor
//     const n = columns[0].length
//     const data = new dtype(n * columns.length)
//     for (let ic = 0; ic < columns.length; ic++) {
//         const column = columns[ic]
//         for (let i = 0; i < n; i++) {
//             data[ic + i * columns.length] = column[i]
//         }
//     }
//     return data
// }
