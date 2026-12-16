// 递归目录传输：本地/远端目录树遍历、按大小生成续传计划、分块流式传输。
// 设计约束：跳过符号链接（避免逃逸）；所有本地路径必须经 resolveLocalPath 校验；
// 规模有保守上限且可调；目录映射为「源目录内容 → 目标目录下」（不含顶层目录名）。
import fsPromises from 'node:fs/promises'
import path from 'node:path'
import posixPath from 'node:path/posix'

const DEFAULT_LIMITS = { maxFiles: 1000, maxDepth: 20, maxFileBytes: 100 * 1024 * 1024 }
const HARD_LIMITS = { maxFiles: 10000, maxDepth: 50, maxFileBytes: 1024 * 1024 * 1024 }
const CHUNK_BYTES = 64 * 1024

function clampInt(value, fallback, maximum) {
  if (value === undefined || value === null || value === '') return fallback
  const n = Number(value)
  if (!Number.isFinite(n) || n < 1) return fallback
  return Math.min(Math.floor(n), maximum)
}

// 规模上限：参数可调，但夹在硬上限内，防止误操作拖垮会话。
export function makeLimits(options = {}) {
  return {
    maxFiles: clampInt(options.maxFiles, DEFAULT_LIMITS.maxFiles, HARD_LIMITS.maxFiles),
    maxDepth: clampInt(options.maxDepth, DEFAULT_LIMITS.maxDepth, HARD_LIMITS.maxDepth),
    maxFileBytes: clampInt(options.maxFileBytes, DEFAULT_LIMITS.maxFileBytes, HARD_LIMITS.maxFileBytes),
  }
}

function sftpCall(fn) {
  return new Promise((resolve, reject) => {
    try { fn((error, value) => error ? reject(error) : resolve(value)) }
    catch (error) { reject(error) }
  })
}
const sftpOpen = (session, p, flags) => sftpCall((cb) => session.open(p, flags, cb))
const sftpWrite = (session, handle, buffer, length, offset) =>
  sftpCall((cb) => session.write(handle, buffer, 0, length, offset, cb))
const sftpRead = (session, handle, buffer, length, offset) =>
  sftpCall((cb) => session.read(handle, buffer, 0, length, offset, cb))
const sftpClose = (session, handle) => sftpCall((cb) => session.close(handle, cb))

// 远端文件大小；不存在返回 null（用于续传计划对比）。
export async function statSize(session, remotePath) {
  try {
    const st = await sftpCall((cb) => session.stat(remotePath, cb))
    return st?.size ?? 0
  } catch {
    return null
  }
}

// 判断目标路径是否落在根目录内（本地路径越界防护，与 resolveLocalPath 独立）。
export function isWithin(base, target) {
  const rel = path.relative(base, target)
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel))
}

// 遍历本地目录。fs 可注入以便测试；返回相对路径（posix 分隔符）与大小。
// 跳过：符号链接、特殊文件、超限文件；达到文件数上限后标记 truncated。
export async function walkLocalTree(root, limits = makeLimits(), fs = fsPromises) {
  const files = [], dirs = [], skipped = []
  let truncated = false
  const visit = async (rel, depth) => {
    if (truncated) return
    const abs = path.join(root, ...rel.split('/').filter(Boolean))
    const entries = await fs.readdir(abs, { withFileTypes: true })
    for (const entry of entries) {
      const childRel = rel ? rel + '/' + entry.name : entry.name
      if (entry.isSymbolicLink()) { skipped.push({ rel: childRel, reason: 'symlink' }); continue }
      if (entry.isDirectory()) {
        if (depth + 1 > limits.maxDepth) { skipped.push({ rel: childRel, reason: 'depth' }); continue }
        dirs.push(childRel)
        await visit(childRel, depth + 1)
        continue
      }
      if (!entry.isFile()) { skipped.push({ rel: childRel, reason: 'not-file' }); continue }
      const st = await fs.stat(path.join(abs, entry.name))
      if (st.size > limits.maxFileBytes) {
        skipped.push({ rel: childRel, reason: 'too-large', size: st.size })
        continue
      }
      if (files.length >= limits.maxFiles) {
        truncated = true
        skipped.push({ rel: childRel, reason: 'max-files' })
        continue
      }
      files.push({ rel: childRel, size: st.size ?? 0 })
    }
  }
  await visit('', 0)
  return { files, dirs, skipped, truncated }
}

// 遍历远端目录。用 lstat 识别符号链接并跳过；其余语义同 walkLocalTree。
export async function walkRemoteTree(session, root, limits = makeLimits()) {
  const files = [], dirs = [], skipped = []
  let truncated = false
  const visit = async (rel, depth) => {
    if (truncated) return
    const abs = rel ? posixPath.join(root, rel) : root
    const entries = await sftpCall((cb) => session.readdir(abs, cb))
    for (const entry of entries) {
      if (entry.filename === '.' || entry.filename === '..') continue
      const childRel = rel ? rel + '/' + entry.filename : entry.filename
      const childAbs = posixPath.join(abs, entry.filename)
      let st
      try { st = await sftpCall((cb) => session.lstat(childAbs, cb)) }
      catch { skipped.push({ rel: childRel, reason: 'lstat-error' }); continue }
      if (st.isSymbolicLink?.()) { skipped.push({ rel: childRel, reason: 'symlink' }); continue }
      if (st.isDirectory?.()) {
        if (depth + 1 > limits.maxDepth) { skipped.push({ rel: childRel, reason: 'depth' }); continue }
        dirs.push(childRel)
        await visit(childRel, depth + 1)
        continue
      }
      if (!st.isFile?.()) { skipped.push({ rel: childRel, reason: 'not-file' }); continue }
      if (st.size > limits.maxFileBytes) {
        skipped.push({ rel: childRel, reason: 'too-large', size: st.size })
        continue
      }
      if (files.length >= limits.maxFiles) {
        truncated = true
        skipped.push({ rel: childRel, reason: 'max-files' })
        continue
      }
      files.push({ rel: childRel, size: st.size ?? 0 })
    }
  }
  await visit('', 0)
  return { files, dirs, skipped, truncated }
}

// 生成传输计划（纯函数）。localSize/remoteSize 为 null 表示对应侧不存在。
// 相等 → skip；目标不存在 → 全量；目标较小 → resume；目标较大 → 冲突（默认跳过，overwrite 则全量覆盖）。
export function planTransfer(items, direction, overwrite = false) {
  const upload = direction === 'upload'
  return items.map((item) => {
    const local = item.localSize == null ? null : item.localSize
    const remote = item.remoteSize == null ? null : item.remoteSize
    const src = upload ? local : remote
    const dst = upload ? remote : local
    const base = { rel: item.rel, localSize: local, remoteSize: remote }
    if (src === null) return { ...base, action: 'skip', reason: upload ? 'no-local' : 'no-remote' }
    if (dst !== null && dst === src) return { ...base, action: 'skip', reason: 'same-size' }
    if (dst === null || dst === 0) return { ...base, action: upload ? 'upload' : 'download' }
    if (dst < src) return { ...base, action: 'resume', offset: dst }
    return overwrite
      ? { ...base, action: upload ? 'upload' : 'download' }
      : { ...base, action: 'skip', reason: upload ? 'remote-larger' : 'local-larger' }
  })
}

// 单个文件上传：resume 时以 'a' 追加、从 offset 开始读本地；否则 'w' 覆盖。
export async function uploadFile(session, localAbs, remoteAbs, plan) {
  const handle = await fsPromises.open(localAbs, 'r')
  const remoteHandle = await sftpOpen(session, remoteAbs, plan.action === 'resume' ? 'a' : 'w')
  try {
    const buffer = Buffer.allocUnsafe(CHUNK_BYTES)
    let offset = plan.offset || 0
    for (;;) {
      const { bytesRead } = await handle.read(buffer, 0, CHUNK_BYTES, offset)
      if (!bytesRead) break
      await sftpWrite(session, remoteHandle, buffer, bytesRead, offset)
      offset += bytesRead
    }
  } finally {
    await sftpClose(session, remoteHandle).catch(() => {})
    await handle.close().catch(() => {})
  }
}

// 单个文件下载：resume 时本地以 'a' 追加、远端从 offset 开始读；否则 'w' 覆盖。
export async function downloadFile(session, localAbs, remoteAbs, plan) {
  const remoteHandle = await sftpOpen(session, remoteAbs, 'r')
  const handle = await fsPromises.open(localAbs, plan.action === 'resume' ? 'a' : 'w')
  try {
    const buffer = Buffer.allocUnsafe(CHUNK_BYTES)
    let offset = plan.offset || 0
    for (;;) {
      const bytesRead = await sftpRead(session, remoteHandle, buffer, CHUNK_BYTES, offset)
      if (!bytesRead) break
      await handle.write(buffer, 0, bytesRead, offset)
      offset += bytesRead
    }
  } finally {
    await handle.close().catch(() => {})
    await sftpClose(session, remoteHandle).catch(() => {})
  }
}
