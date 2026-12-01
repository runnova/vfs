/**
 * Runnova OPFS VFS virtual file system
 * Author: darkdot, https://runnova.github.io
 */

const LAYOUT_VERSION = 1
const LOCK_NAME = "ozone-vfs"
const NODE_CACHE_MAX = 2000
const MAX_IDX_NAME = 180

function safeEmit() {
  return 0
}

function tryParseJSON(text) {
  try { return JSON.parse(text) } catch { return null }
}

function norm(p) {
  if (!p) return "/"
  const out = []
  for (const seg of String(p).split("/")) {
    if (!seg || seg === ".") continue
    if (seg === "..") out.pop()
    else out.push(seg)
  }
  return "/" + out.join("/")
}

function partsOf(path) {
  return norm(path).split("/").filter(Boolean)
}

function parentOf(path) {
  path = norm(path)
  if (path === "/") return null
  const i = path.lastIndexOf("/")
  return i === 0 ? "/" : path.slice(0, i)
}

function isNotFound(e) {
  return e?.name === "NotFoundError"
}

function viewToBuffer(view) {
  return view.buffer.slice(view.byteOffset, view.byteOffset + view.byteLength)
}

async function sha256hex(data) {
  const digest = await crypto.subtle.digest("SHA-256", data)
  return Array.from(new Uint8Array(digest))
    .map(b => b.toString(16).padStart(2, "0"))
    .join("")
}

async function toBuffer(data) {
  if (data instanceof ArrayBuffer) return data
  if (ArrayBuffer.isView(data)) return viewToBuffer(data)
  if (data instanceof Blob) return data.arrayBuffer()
  if (typeof data === "string") return viewToBuffer(new TextEncoder().encode(data))
  if (data && typeof data.getReader === "function") {
    const reader = data.getReader()
    const chunks = []
    let total = 0
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      const bytes = typeof value === "string"
        ? new TextEncoder().encode(value)
        : ArrayBuffer.isView(value)
          ? new Uint8Array(value.buffer, value.byteOffset, value.byteLength)
          : value instanceof ArrayBuffer
            ? new Uint8Array(value)
            : null
      if (!bytes) throw new TypeError("Unsupported stream chunk type")
      chunks.push(bytes)
      total += bytes.byteLength
    }
    const merged = new Uint8Array(total)
    let off = 0
    for (const c of chunks) { merged.set(c, off); off += c.byteLength }
    return merged.buffer
  }
  throw new TypeError("Unsupported data type for writeFile")
}

let _chain = Promise.resolve()

function withLock(fn, mode = "exclusive") {
  if (typeof navigator !== "undefined" && navigator.locks) {
    return navigator.locks.request(LOCK_NAME, { mode }, fn)
  }
  const p = _chain.then(() => fn())
  _chain = p.catch(() => { })
  return p
}

let _root = null
export async function opfsRoot() {
  if (!_root) _root = await navigator.storage.getDirectory()
  return _root
}

async function writeToHandle(fh, data) {
  if (typeof fh.createWritable === "function") {
    const w = await fh.createWritable()
    try {
      await w.write(data)
      await w.close()
    } catch (e) {
      try { await w.abort() } catch { }
      throw e
    }
    return
  }
  if (typeof fh.createSyncAccessHandle === "function") {
    const bytes = typeof data === "string"
      ? new TextEncoder().encode(data)
      : new Uint8Array(data)
    const h = await fh.createSyncAccessHandle()
    try {
      h.truncate(0)
      h.write(bytes, { at: 0 })
      h.flush()
    } finally {
      h.close()
    }
    return
  }
  throw new Error("OPFS writes are not supported in this context")
}

async function opfsRead(dir, name) {
  try {
    const fh = await dir.getFileHandle(name)
    return await (await fh.getFile()).text()
  } catch (e) {
    if (isNotFound(e)) return null
    throw e
  }
}

async function opfsFile(dir, name) {
  try {
    const fh = await dir.getFileHandle(name)
    return await fh.getFile()
  } catch (e) {
    if (isNotFound(e)) return null
    throw e
  }
}

async function opfsWrite(dir, name, data) {
  const fh = await dir.getFileHandle(name, { create: true })
  await writeToHandle(fh, data)
}

async function opfsDelete(dir, name, recursive = false) {
  try {
    await dir.removeEntry(name, { recursive })
  } catch (e) {
    if (!isNotFound(e)) throw e
  }
}

let _dirs = null
let _dirsPromise = null

async function dirs() {
  if (_dirs) return _dirs
  if (_dirsPromise) return _dirsPromise
  _dirsPromise = (async () => {
    const root = await opfsRoot()
    const vfs = await root.getDirectoryHandle("vfs", { create: true })
    const [nodes, content, idx, metaDir] = await Promise.all([
      vfs.getDirectoryHandle("nodes", { create: true }),
      vfs.getDirectoryHandle("content", { create: true }),
      vfs.getDirectoryHandle("idx", { create: true }),
      vfs.getDirectoryHandle("meta", { create: true }),
    ])
    _dirs = { nodes, content, idx, metaDir }
    return _dirs
  })().catch(e => { _dirsPromise = null; throw e })
  return _dirsPromise
}

const NODE_CACHE = new Map()
let _gen = null

function cacheGet(id) {
  const n = NODE_CACHE.get(id)
  if (n) { NODE_CACHE.delete(id); NODE_CACHE.set(id, n) }
  return n
}

function cacheSet(node) {
  NODE_CACHE.delete(node.id)
  NODE_CACHE.set(node.id, Object.freeze({ ...node, meta: Object.freeze({ ...node.meta }) }))
  if (NODE_CACHE.size > NODE_CACHE_MAX) {
    NODE_CACHE.delete(NODE_CACHE.keys().next().value)
  }
}

async function syncCache() {
  const { metaDir } = await dirs()
  const g = await opfsRead(metaDir, "gen")
  if (g !== _gen) {
    NODE_CACHE.clear()
    _gen = g
  }
}

async function bumpGen() {
  const { metaDir } = await dirs()
  const g = crypto.randomUUID()
  await opfsWrite(metaDir, "gen", g)
  _gen = g
}


function makeNode(type, name, parent, extra = {}) {
  const now = Date.now()
  return {
    id: crypto.randomUUID(), name, parent, type, ...extra,
    meta: { created: now, modified: now }
  }
}

function pub(node) {
  return { ...node, meta: { ...node.meta } }
}

async function readNode(id) {
  const hit = cacheGet(id)
  if (hit) return hit
  const { nodes } = await dirs()
  const text = await opfsRead(nodes, id)
  if (text === null) return null
  const node = tryParseJSON(text)
  if (!node) return null
  cacheSet(node)
  return cacheGet(id)
}

async function idxFile(name) {
  const enc = encodeURIComponent(name)
  if (enc.length <= MAX_IDX_NAME) return "n" + enc
  return "h" + await sha256hex(new TextEncoder().encode(name))
}

async function idxDir(parentId, create = false) {
  const { idx } = await dirs()
  try {
    return await idx.getDirectoryHandle(parentId, { create })
  } catch (e) {
    if (isNotFound(e) && !create) return null
    throw e
  }
}

async function putIdx(parentId, name, nodeId) {
  const dir = await idxDir(parentId, true)
  await opfsWrite(dir, await idxFile(name), nodeId)
}

async function deleteIdx(parentId, name) {
  const dir = await idxDir(parentId, false)
  if (dir) await opfsDelete(dir, await idxFile(name))
}

async function putNodeFile(node) {
  const { nodes } = await dirs()
  await opfsWrite(nodes, node.id, JSON.stringify(node))
  cacheSet(node)
}

async function writeNode(node) {
  await putNodeFile(node)
  if (node.parent !== null) await putIdx(node.parent, node.name, node.id)
}

async function deleteNode(node) {
  const { nodes, idx } = await dirs()
  if (node.parent !== null) await deleteIdx(node.parent, node.name)
  await opfsDelete(nodes, node.id)
  NODE_CACHE.delete(node.id)
  if (node.type === "folder") await opfsDelete(idx, node.id, true)
}

async function lookupChild(parentId, name) {
  const dir = await idxDir(parentId, false)
  if (!dir) return null
  const nodeId = await opfsRead(dir, await idxFile(name))
  if (!nodeId) return null
  const node = await readNode(nodeId.trim())
  if (!node || node.parent !== parentId || node.name !== name) return null
  return node
}

async function listChildren(parentId) {
  const dir = await idxDir(parentId, false)
  if (!dir) return []
  const names = []
  for await (const [name, h] of dir.entries()) {
    if (h.kind === "file") names.push(name)
  }
  const ids = await Promise.all(names.map(n => opfsRead(dir, n)))
  const nodes = await Promise.all(
    ids.map(i => i?.trim()).filter(Boolean).map(i => readNode(i))
  )
  return nodes.filter(n => n && n.parent === parentId)
}

async function readRc(contentId) {
  const { content } = await dirs()
  const txt = await opfsRead(content, contentId + ".rc")
  return txt === null ? null : (parseInt(txt, 10) || 0)
}

async function putBlob(buf, id) {
  const { content } = await dirs()
  const existing = await opfsFile(content, id)
  if (!existing || existing.size !== buf.byteLength) {
    await opfsWrite(content, id, buf)
  }
  const rc = (await readRc(id)) ?? 0
  await opfsWrite(content, id + ".rc", String(rc + 1))
}

async function retainBlob(contentId) {
  const { content } = await dirs()
  const rc = (await readRc(contentId)) ?? 0
  await opfsWrite(content, contentId + ".rc", String(rc + 1))
}

async function releaseBlob(contentId) {
  if (!contentId) return
  const { content } = await dirs()
  const rc = await readRc(contentId)
  if (rc === null) return
  if (rc <= 1) {
    await opfsDelete(content, contentId)
    await opfsDelete(content, contentId + ".rc")
  } else {
    await opfsWrite(content, contentId + ".rc", String(rc - 1))
  }
}

async function readBlob(contentId) {
  const file = await streamBlob(contentId)
  return file ? file.arrayBuffer() : null
}

async function streamBlob(contentId) {
  const { content } = await dirs()
  return opfsFile(content, contentId)
}

let _rootId = null

async function walk(parts) {
  let cur = await readNode(_rootId)
  for (const part of parts) {
    if (!cur || cur.type !== "folder") return null
    cur = await lookupChild(cur.id, part)
    if (!cur) return null
  }
  return cur
}

async function resolveParent(path) {
  const parts = partsOf(path)
  if (!parts.length) throw new Error("root has no parent")
  const name = parts.pop()
  const parent = await walk(parts)
  if (!parent || parent.type !== "folder") {
    throw new Error(`Parent directory not found: /${parts.join("/")}`)
  }
  return { parent, name }
}

async function _mkdirp(parts) {
  let cur = await readNode(_rootId)
  let curPath = ""
  for (const part of parts) {
    curPath += "/" + part
    const child = await lookupChild(cur.id, part)
    if (child) {
      if (child.type !== "folder") throw new Error(`Not a directory: ${curPath}`)
      cur = child
    } else {
      const node = makeNode("folder", part, cur.id)
      await writeNode(node)
      safeEmit("mkdir", curPath)
      cur = node
    }
  }
  return cur
}

async function _ensureRoot() {
  const { metaDir } = await dirs()
  let rootId = tryParseJSON((await opfsRead(metaDir, "root")) ?? "")?.rootId
  if (!rootId) {
    rootId = crypto.randomUUID()
    await opfsWrite(metaDir, "root", JSON.stringify({ rootId }))
  }
  if (!(await readNode(rootId))) {
    const now = Date.now()
    await putNodeFile({
      id: rootId, name: "", parent: null, type: "folder",
      meta: { created: now, modified: now }
    })
  }
  _rootId = rootId
}

async function _init() {
  const { metaDir } = await dirs()
  await withLock(async () => {
    await syncCache()
    await _ensureRoot()
    const ver = await opfsRead(metaDir, "version")
    if (ver?.trim() !== String(LAYOUT_VERSION)) {
      await bumpGen()
      await _fsck({ repair: true })
      await opfsWrite(metaDir, "version", String(LAYOUT_VERSION))
    }
  })
}

let _ready = null
function init() {
  return (_ready ??= _init().catch(e => { _ready = null; throw e }))
}

async function inRead(fn) {
  await init()
  return withLock(async () => {
    await syncCache()
    return fn()
  }, "shared")
}

async function inWrite(fn) {
  await init()
  return withLock(async () => {
    await syncCache()
    await bumpGen()
    return fn()
  })
}

// api
async function ensureRoot() {
  await init()
  return _rootId
}

async function resolvePath(path) {
  return inRead(async () => {
    const node = await walk(partsOf(path))
    return node ? pub(node) : null
  })
}

async function exists(path) {
  return !!(await resolvePath(path))
}

async function stat(path) {
  path = norm(path)
  return inRead(async () => {
    const node = await walk(partsOf(path))
    if (!node) return null
    const out = { ...pub(node), path }
    if (node.type === "file") {
      const file = await streamBlob(node.contentId)
      out.size = file ? file.size : null
    }
    return out
  })
}

async function list(path = "/") {
  path = norm(path)
  return inRead(async () => {
    const node = await walk(partsOf(path))
    if (!node || node.type !== "folder") return []
    const children = await listChildren(node.id)
    return children
      .map(c => ({ ...pub(c), path: path === "/" ? `/${c.name}` : `${path}/${c.name}` }))
      .sort((a, b) => a.name.localeCompare(b.name))
  })
}

async function readdir(path = "/") {
  return (await list(path)).map(c => c.name)
}

async function readFile(path) {
  path = norm(path)
  return inRead(async () => {
    const node = await walk(partsOf(path))
    if (!node || node.type !== "file") return null
    const data = await readBlob(node.contentId)
    if (data === null) throw new Error(`Corrupt file (content blob missing): ${path}`)
    return { ...pub(node), data }
  })
}

async function streamFile(path) {
  path = norm(path)
  return inRead(async () => {
    const node = await walk(partsOf(path))
    if (!node || node.type !== "file") return null
    const file = await streamBlob(node.contentId)
    if (!file) throw new Error(`Corrupt file (content blob missing): ${path}`)
    return { ...pub(node), file }
  })
}

async function readRange(path, start = 0, end) {
  path = norm(path)
  return inRead(async () => {
    const node = await walk(partsOf(path))
    if (!node || node.type !== "file") return null
    const file = await streamBlob(node.contentId)
    if (!file) throw new Error(`Corrupt file (content blob missing): ${path}`)
    return file.slice(start, end).arrayBuffer()
  })
}

async function mkdir(path) {
  path = norm(path)
  return inWrite(async () => {
    if (path === "/") throw new Error("Already exists: /")
    const { parent, name } = await resolveParent(path)
    if (await lookupChild(parent.id, name)) throw new Error(`Already exists: ${path}`)
    await writeNode(makeNode("folder", name, parent.id))
    safeEmit("mkdir", path)
  })
}

async function mkdirp(path) {
  path = norm(path)
  if (path === "/") return
  return inWrite(async () => {
    await _mkdirp(partsOf(path))
  })
}

async function writeFile(path, data) {
  path = norm(path)
  if (path === "/") throw new Error("Is a directory: /")

  const buf = await toBuffer(data)
  const contentId = await sha256hex(buf)

  return inWrite(async () => {
    const parts = partsOf(path)
    const name = parts.pop()
    const parent = await _mkdirp(parts)
    const existing = await lookupChild(parent.id, name)
    if (existing?.type === "folder") throw new Error(`Is a directory: ${path}`)

    const now = Date.now()
    if (existing) {
      if (existing.contentId === contentId) {
        await putNodeFile({ ...existing, meta: { ...existing.meta, modified: now } })
      } else {
        await putBlob(buf, contentId)
        await putNodeFile({
          ...existing, contentId, meta: { ...existing.meta, modified: now }
        })
        await releaseBlob(existing.contentId)
      }
    } else {
      await putBlob(buf, contentId)
      await writeNode(makeNode("file", name, parent.id, { contentId }))
    }
    safeEmit("write", path)
  })
}

async function move(srcPath, dstPath) {
  srcPath = norm(srcPath)
  dstPath = norm(dstPath)
  return inWrite(async () => {
    if (srcPath === "/") throw new Error("Cannot move root")
    if (dstPath === "/") throw new Error("Already exists: /")
    const src = await walk(partsOf(srcPath))
    if (!src) throw new Error(`Not found: ${srcPath}`)
    if (src.type === "folder" && dstPath.startsWith(srcPath + "/")) {
      throw new Error("Cannot move a folder into itself")
    }
    const { parent: dstParent, name: dstName } = await resolveParent(dstPath)
    if (await lookupChild(dstParent.id, dstName)) throw new Error(`Already exists: ${dstPath}`)

    const moved = {
      ...src, name: dstName, parent: dstParent.id,
      meta: { ...src.meta, modified: Date.now() }
    }
    await putIdx(dstParent.id, dstName, src.id)
    await putNodeFile(moved)
    await deleteIdx(src.parent, src.name)
    safeEmit("move", dstPath)
  })
}

const rename = move

async function copy(srcPath, dstPath) {
  srcPath = norm(srcPath)
  dstPath = norm(dstPath)
  return inWrite(async () => {
    if (srcPath === "/") throw new Error("Cannot copy root")
    const src = await walk(partsOf(srcPath))
    if (!src) throw new Error(`Not found: ${srcPath}`)
    if (src.type === "folder" && (dstPath === srcPath || dstPath.startsWith(srcPath + "/"))) {
      throw new Error("Cannot copy a folder into itself")
    }
    if (dstPath === "/") throw new Error("Already exists: /")
    const { parent, name } = await resolveParent(dstPath)
    if (await lookupChild(parent.id, name)) throw new Error(`Already exists: ${dstPath}`)
    await _copyInto(src, parent, name)
    safeEmit("copy", dstPath)
  })
}

async function _copyInto(src, parent, name) {
  if (src.type === "file") {
    await retainBlob(src.contentId)
    const node = makeNode("file", name, parent.id, { contentId: src.contentId })
    await writeNode(node)
    return node
  }
  const children = await listChildren(src.id)
  const folder = makeNode("folder", name, parent.id)
  await writeNode(folder)
  for (const child of children) {
    await _copyInto(child, folder, child.name)
  }
  return folder
}

async function remove(path) {
  path = norm(path)
  return inWrite(async () => {
    if (path === "/") throw new Error("Cannot remove root")
    const node = await walk(partsOf(path))
    if (!node) return
    await _removeNode(node)
    safeEmit("remove", path)
  })
}

async function _removeNode(node) {
  if (node.type === "folder") {
    for (const child of await listChildren(node.id)) {
      await _removeNode(child)
    }
    await deleteNode(node)
  } else {
    await deleteNode(node)
    await releaseBlob(node.contentId)
  }
}

async function rmdir(path) {
  path = norm(path)
  return inWrite(async () => {
    if (path === "/") throw new Error("Cannot remove root")
    const node = await walk(partsOf(path))
    if (!node) throw new Error(`Not found: ${path}`)
    if (node.type !== "folder") throw new Error(`Not a directory: ${path}`)
    if ((await listChildren(node.id)).length) throw new Error(`Directory not empty: ${path}`)
    await deleteNode(node)
    safeEmit("remove", path)
  })
}


async function fsck({ repair = true } = {}) {
  return repair ? inWrite(() => _fsck({ repair: true })) : inRead(() => _fsck({ repair: false }))
}

async function _fsck({ repair = true } = {}) {
  const { nodes, content, idx } = await dirs()
  const report = {
    nodes: 0, corruptNodes: [], reparented: [], renamed: [],
    idxStale: 0, idxMissing: 0,
    leakedBlobs: [], missingBlobs: [], refcountsFixed: 0
  }

  const nodeNames = []
  for await (const [name, h] of nodes.entries()) {
    if (h.kind === "file") nodeNames.push(name)
  }
  const all = new Map()
  for (const name of nodeNames) {
    const node = tryParseJSON((await opfsRead(nodes, name)) ?? "")
    if (!node || node.id !== name || typeof node.name !== "string") {
      report.corruptNodes.push(name)
      if (repair) await opfsDelete(nodes, name)
      continue
    }
    all.set(name, node)
  }
  const rootId = _rootId
  if (!all.has(rootId)) throw new Error("fsck: root node missing")

  const saveNode = async n => { if (repair) await opfsWrite(nodes, n.id, JSON.stringify(n)) }

  const reachable = () => {
    const kids = new Map()
    for (const n of all.values()) {
      if (!n.parent) continue
      if (!kids.has(n.parent)) kids.set(n.parent, [])
      kids.get(n.parent).push(n)
    }
    const seen = new Set([rootId])
    const stack = [rootId]
    while (stack.length) {
      for (const k of kids.get(stack.pop()) || []) {
        if (seen.has(k.id)) continue
        seen.add(k.id)
        if (k.type === "folder") stack.push(k.id)
      }
    }
    return seen
  }

  let lostFound = null
  const getLostFound = async () => {
    const found = [...all.values()].find(
      n => n.parent === rootId && n.name === "lost+found" && n.type === "folder"
    )
    if (found) return found
    const node = makeNode("folder", "lost+found", rootId)
    all.set(node.id, node)
    await saveNode(node)
    return node
  }

  for (let guard = all.size + 1; guard > 0; guard--) {
    const seen = reachable()
    const lost = [...all.values()].filter(n => !seen.has(n.id))
    if (!lost.length) break
    lostFound ??= await getLostFound()
    const pick = lost.find(n => {
      const p = n.parent && all.get(n.parent)
      return !p || p.type !== "folder"
    }) ?? lost[0]
    pick.parent = lostFound.id
    pick.name = `${pick.name || "unnamed"}.${pick.id.slice(0, 8)}`
    await saveNode(pick)
    report.reparented.push(pick.id)
  }

  const expected = new Map()
  for (const n of all.values()) {
    if (n.id === rootId) continue
    let key = await idxFile(n.name)
    let m = expected.get(n.parent)
    if (!m) expected.set(n.parent, (m = new Map()))
    if (m.has(key)) {
      n.name = `${n.name}.${n.id.slice(0, 8)}`
      key = await idxFile(n.name)
      await saveNode(n)
      report.renamed.push(n.id)
    }
    m.set(key, n.id)
  }

  const top = []
  for await (const [name, h] of idx.entries()) top.push([name, h.kind])
  for (const [name, kind] of top) {
    const exp = expected.get(name)
    if (kind !== "directory" || !exp) {
      report.idxStale++
      if (repair) await opfsDelete(idx, name, true)
      continue
    }
    const dir = await idx.getDirectoryHandle(name)
    const entries = []
    for await (const [f, h] of dir.entries()) entries.push([f, h.kind])
    for (const [f, k] of entries) {
      const want = exp.get(f)
      if (k !== "file" || want === undefined) {
        report.idxStale++
        if (repair) await opfsDelete(dir, f, true)
      } else if ((await opfsRead(dir, f))?.trim() !== want) {
        report.idxStale++
        if (repair) await opfsWrite(dir, f, want)
      }
    }
  }
  for (const [parentId, m] of expected) {
    const dir = await idxDir(parentId, repair)
    for (const [f, id] of m) {
      if (!dir || (await opfsRead(dir, f)) === null) {
        report.idxMissing++
        if (repair) await opfsWrite(dir, f, id)
      }
    }
  }

  const refs = new Map()
  for (const n of all.values()) {
    if (n.type === "file" && n.contentId) refs.set(n.contentId, (refs.get(n.contentId) || 0) + 1)
  }
  const files = []
  for await (const [name, h] of content.entries()) {
    if (h.kind === "file") files.push(name)
  }
  const blobs = new Set(files.filter(n => !n.endsWith(".rc")))
  const rcs = new Set(files.filter(n => n.endsWith(".rc")).map(n => n.slice(0, -3)))

  for (const id of new Set([...blobs, ...rcs])) {
    if (refs.has(id)) continue
    report.leakedBlobs.push(id)
    if (repair) {
      await opfsDelete(content, id)
      await opfsDelete(content, id + ".rc")
    }
  }
  for (const [id, count] of refs) {
    if (!blobs.has(id)) { report.missingBlobs.push(id); continue }
    const cur = rcs.has(id) ? await readRc(id) : null
    if (cur !== count) {
      report.refcountsFixed++
      if (repair) await opfsWrite(content, id + ".rc", String(count))
    }
  }

  report.nodes = all.size
  if (repair) NODE_CACHE.clear()
  return report
}

export {
  exists,
  mkdir,
  mkdirp,
  writeFile,
  readFile,
  streamFile,
  readRange,
  stat,
  list,
  readdir,
  move,
  rename,
  copy,
  remove,
  rmdir,
  fsck,
  resolvePath,
  resolvePath as vfsresolvePath,
  ensureRoot,
  parentOf,
  norm
}
