// SFTP 文件操作封装：有界读写、危险删除需显式确认。
// 所有函数接收一个 ssh2 SFTP session，返回普通对象；回调统一转成 Promise。
import path from 'node:path/posix'

const DEFAULT_READ_BYTES = 64 * 1024
const MAX_READ_BYTES = 1024 * 1024
const MAX_WRITE_BYTES = 1024 * 1024
const CHUNK_BYTES = 64 * 1024

function call(fn) {
  return new Promise((resolve, reject) => {
    try {
      fn((error, value) => error ? reject(error) : resolve(value))
    } catch (error) {
      reject(error)
    }
  })
}

function requirePath(value, label = 'path') {
  if (typeof value !== 'string' || !value.trim()) throw new Error(`${label} 必须是非空字符串`)
  return value.trim()
}

function boundedInt(value, fallback, min, max) {
  if (value === undefined || value === null || value === '') return fallback
  const n = Number(value)
  if (!Number.isFinite(n)) throw new Error(`期望数字，收到：${String(value)}`)
  return Math.min(Math.max(Math.floor(n), min), max)
}

// chown 允许 -1 表示该项不变，不能用 boundedInt（它会把 -1 夹到 0）。
function ownerId(value, label) {
  if (value === undefined || value === null || value === '') return -1
  const n = Number(value)
  if (!Number.isFinite(n)) throw new Error(`${label} 期望数字，收到：${String(value)}`)
  if (n < -1) throw new Error(`${label} 不能小于 -1`)
  return Math.min(Math.floor(n), 0x7fffffff)
}

function toIso(seconds) {
  if (typeof seconds !== 'number' || !Number.isFinite(seconds) || seconds <= 0) return null
  return new Date(seconds * 1000).toISOString()
}

function modeBits(mode) {
  if (typeof mode !== 'number' || !Number.isFinite(mode)) return null
  return '0' + (mode & 0o7777).toString(8).padStart(3, '0')
}

function describeStats(st, remotePath) {
  const type = st?.isSymbolicLink?.() ? 'symlink'
    : st?.isDirectory?.() ? 'directory'
    : st?.isFile?.() ? 'file'
    : 'other'
  return {
    path: remotePath,
    type,
    size: st?.size ?? 0,
    mode: modeBits(st?.mode),
    uid: st?.uid ?? null,
    gid: st?.gid ?? null,
    accessTime: toIso(st?.atime),
    modifyTime: toIso(st?.mtime),
  }
}

// 读取远程文件：先拿大小，只读取前 maxBytes 字节，二进制可用 base64。
export async function readFile(session, remotePath, options = {}) {
  const p = requirePath(remotePath)
  const encoding = options.encoding === 'base64' ? 'base64' : 'utf8'
  const maxBytes = boundedInt(options.maxBytes, DEFAULT_READ_BYTES, 1, MAX_READ_BYTES)
  const handle = await call((cb) => session.open(p, 'r', cb))
  try {
    const st = await call((cb) => session.fstat(handle, cb))
    const size = st?.size ?? 0
    const toRead = Math.min(size, maxBytes)
    const chunks = []
    let offset = 0
    while (offset < toRead) {
      const buffer = Buffer.allocUnsafe(Math.min(CHUNK_BYTES, toRead - offset))
      const bytesRead = await call((cb) => session.read(handle, buffer, 0, buffer.length, offset, cb))
      if (!bytesRead) break
      chunks.push(buffer.subarray(0, bytesRead))
      offset += bytesRead
    }
    const content = Buffer.concat(chunks, offset)
    return {
      path: p,
      encoding,
      content: content.toString(encoding),
      size,
      bytes: offset,
      truncated: offset < size,
    }
  } finally {
    await call((cb) => session.close(handle, cb)).catch(() => {})
  }
}

// 写入远程文件：content 为字符串，按 encoding 解码；单次不超过 1 MiB。
// flag: w=覆盖、a=追加、wx=仅新建（已存在则失败）。
export async function writeFile(session, remotePath, content, options = {}) {
  const p = requirePath(remotePath, 'remotePath')
  if (typeof content !== 'string') throw new Error('content 必须是字符串')
  const encoding = options.encoding === 'base64' ? 'base64' : 'utf8'
  const buffer = Buffer.from(content, encoding)
  if (buffer.length > MAX_WRITE_BYTES) {
    throw new Error(`写入内容过大：${buffer.length} 字节，上限 ${MAX_WRITE_BYTES}`)
  }
  const flag = options.flag === 'a' || options.flag === 'wx' ? options.flag : 'w'
  const mode = boundedInt(options.mode, 0o644, 0, 0o777)
  await call((cb) => session.writeFile(p, buffer, { flag, mode }, cb))
  return { path: p, bytes: buffer.length, flag, mode: modeBits(mode) }
}

export async function mkdir(session, remotePath, options = {}) {
  const p = requirePath(remotePath)
  const mode = boundedInt(options.mode, 0o755, 0, 0o777)
  const attrs = { mode }
  const mkdirOne = async (target) => {
    try {
      await call((cb) => session.mkdir(target, attrs, cb))
    } catch (error) {
      const code = error?.code ? `（${error.code}）` : ''
      throw new Error(`创建目录「${target}」失败${code}：${error?.message || error}`)
    }
  }
  if (!options.recursive) {
    await mkdirOne(p)
    return { path: p, created: true, recursive: false }
  }
  const absolute = p.startsWith('/')
  const parts = p.split('/').filter(Boolean)
  let current = absolute ? '/' : ''
  const createdPaths = []
  for (const part of parts) {
    current = current === '/' ? '/' + part : current ? current + '/' + part : part
    let exists = true
    try { await call((cb) => session.stat(current, cb)) } catch { exists = false }
    if (!exists) {
      await mkdirOne(current)
      createdPaths.push(current)
    }
  }
  return { path: p, created: createdPaths.length > 0, recursive: true, createdPaths }
}

// 删除文件或目录。recursive 才会删非空目录；用 lstat 避免符号链接指向目录时被误递归。
export async function remove(session, remotePath, options = {}) {
  const p = requirePath(remotePath)
  if (p === '/' || p === '.') throw new Error('拒绝删除根目录或当前目录')
  let st
  try {
    st = await call((cb) => session.lstat(p, cb))
  } catch (error) {
    throw new Error(`无法访问路径「${p}」：${error?.message || error}`)
  }
  if (!st?.isDirectory?.()) {
    await call((cb) => session.unlink(p, cb))
    return { path: p, type: describeStats(st, p).type, removed: true, recursive: false }
  }
  if (!options.recursive) {
    await call((cb) => session.rmdir(p, cb))
    return { path: p, type: 'directory', removed: true, recursive: false }
  }
  const entries = await call((cb) => session.readdir(p, cb))
  for (const entry of entries) {
    if (entry.filename === '.' || entry.filename === '..') continue
    await remove(session, path.join(p, entry.filename), { recursive: true })
  }
  await call((cb) => session.rmdir(p, cb))
  return { path: p, type: 'directory', removed: true, recursive: true }
}

export async function rename(session, oldPath, newPath, options = {}) {
  const from = requirePath(oldPath, 'oldPath')
  const to = requirePath(newPath, 'newPath')
  const overwrite = !!options.overwrite
  if (overwrite) {
    let exists = false
    try {
      await call((cb) => session.stat(to, cb))
      exists = true
    } catch { /* 目标不存在，直接重命名 */ }
    if (exists) await remove(session, to, { recursive: false })
  }
  await call((cb) => session.rename(from, to, cb))
  return { from, to, renamed: true, overwrite }
}

export async function stat(session, remotePath) {
  const p = requirePath(remotePath)
  const st = await call((cb) => session.stat(p, cb))
  return describeStats(st, p)
}

// 修改远程文件/目录权限位（chmod）。
export async function chmod(session, remotePath, mode) {
  const p = requirePath(remotePath)
  const bits = boundedInt(mode, 0o644, 0, 0o7777)
  await call((cb) => session.chmod(p, bits, cb))
  return { path: p, mode: modeBits(bits) }
}

// 修改属主/属组。uid/gid 传 -1 表示该项保持不变。
export async function chown(session, remotePath, uid, gid) {
  const p = requirePath(remotePath)
  const u = ownerId(uid, 'uid')
  const g = ownerId(gid, 'gid')
  await call((cb) => session.chown(p, u, g, cb))
  return { path: p, uid: u, gid: g }
}

// 创建符号链接：linkPath 指向 targetPath。
export async function symlink(session, targetPath, linkPath) {
  const target = requirePath(targetPath, 'targetPath')
  const link = requirePath(linkPath, 'linkPath')
  await call((cb) => session.symlink(target, link, cb))
  return { target, link, created: true }
}

// 读取符号链接指向的目标。
export async function readlink(session, remotePath) {
  const p = requirePath(remotePath)
  const target = await call((cb) => session.readlink(p, cb))
  return { path: p, target: String(target) }
}
