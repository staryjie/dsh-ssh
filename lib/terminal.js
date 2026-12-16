// 交互式 PTY 终端：有界环形缓冲 + 增量读取，配合连接 TTL 生命周期。
// 一个终端对应 SSH 的一条 shell channel；输出累积在环形缓冲里，Agent 用 since 字节偏移增量取，
// 避免重复读同一段把上下文撑爆。连接断开时由 manager 统一销毁所有终端流。
import { randomUUID } from 'node:crypto'

export const DEFAULT_TERMINAL_BUFFER = 256 * 1024
export const MAX_TERMINAL_BUFFER = 2 * 1024 * 1024
export const DEFAULT_COLS = 80
export const DEFAULT_ROWS = 24

export function clampInt(value, fallback, min, max) {
  if (value === undefined || value === null || value === '') return fallback
  const n = Number(value)
  if (!Number.isFinite(n)) throw new Error(`期望整数，收到：${String(value)}`)
  return Math.min(Math.max(Math.floor(n), min), max)
}

// 有界环形缓冲：保留最近 limit 字节，记录累计写入 total 以支持 since 增量读取。
export class RingBuffer {
  constructor(limit = DEFAULT_TERMINAL_BUFFER) {
    this.limit = Math.max(1, Math.floor(limit))
    this.chunks = []
    this.size = 0
    this.total = 0
  }

  push(data) {
    const buf = Buffer.isBuffer(data) ? data : Buffer.from(data ?? '')
    if (!buf.length) return
    const start = this.total
    this.total += buf.length
    this.chunks.push({ start, data: buf })
    this.size += buf.length
    while (this.size > this.limit && this.chunks.length > 1) {
      const dropped = this.chunks.shift()
      this.size -= dropped.data.length
    }
    if (this.size > this.limit && this.chunks.length === 1) {
      const only = this.chunks[0]
      const cut = this.size - this.limit
      only.data = only.data.subarray(cut)
      only.start += cut
      this.size = this.limit
    }
  }

  // 返回从 since 起的新增字节；若 since 早于当前保留窗口则 truncated=true 并从窗口起点返回。
  read(since = 0) {
    const from = Number.isFinite(since) ? Math.max(0, Math.floor(since)) : 0
    const first = this.chunks.length ? this.chunks[0].start : this.total
    const truncated = from < first
    const start = Math.max(from, first)
    const parts = []
    for (const chunk of this.chunks) {
      const end = chunk.start + chunk.data.length
      if (end <= start) continue
      parts.push(chunk.start >= start ? chunk.data : chunk.data.subarray(start - chunk.start))
    }
    return { data: Buffer.concat(parts), nextSince: this.total, truncated, oldestKept: first }
  }
}

// 创建一条 shell channel；返回会话对象。用 ssh2 的 client.shell(opts, cb)。
export function openTerminal(client, { cols, rows, term, bufferBytes, connectionId, agentId }) {
  const opts = {
    cols: clampInt(cols, DEFAULT_COLS, 20, 400),
    rows: clampInt(rows, DEFAULT_ROWS, 5, 150),
    term: typeof term === 'string' && /^[A-Za-z0-9._-]{1,40}$/.test(term) ? term : 'xterm-256color',
  }
  return new Promise((resolve, reject) => {
    let settled = false
    const fail = (error) => { if (!settled) { settled = true; reject(error) } }
    const timer = setTimeout(() => fail(new Error('打开终端超时')), 20 * 1000)
    try {
      client.shell(opts, (error, stream) => {
        if (settled) { try { stream?.destroy() } catch { /* 已关闭 */ }; return }
        clearTimeout(timer)
        if (error || !stream) { fail(error || new Error('打开终端失败')); return }
        settled = true
        const session = {
          id: randomUUID(),
          connectionId, agentId,
          stream,
          buffer: new RingBuffer(Math.min(clampInt(bufferBytes, DEFAULT_TERMINAL_BUFFER, 1024, MAX_TERMINAL_BUFFER), MAX_TERMINAL_BUFFER)),
          cols: opts.cols, rows: opts.rows, term: opts.term,
          alive: true, exitCode: null, signal: null,
          createdAt: Date.now(), lastRead: 0,
        }
        stream.on('data', (chunk) => session.buffer.push(chunk))
        // 部分服务端把 stderr 走独立流，合并进同一缓冲，Agent 不必分两路读。
        if (stream.stderr && typeof stream.stderr.on === 'function') {
          stream.stderr.on('data', (chunk) => session.buffer.push(chunk))
        }
        stream.on('close', (code, signal) => {
          session.alive = false
          session.exitCode = session.stream.__dshAborted ? null : (code ?? null)
          session.signal = session.stream.__dshAborted ? 'aborted' : (signal ?? null)
        })
        stream.on('error', () => { /* close 会随后触发；此处仅防止未捕获异常 */ })
        resolve(session)
      })
    } catch (error) {
      clearTimeout(timer)
      fail(error)
    }
  })
}

export function writeTerminal(session, data) {
  if (!session.alive) throw new Error('终端已关闭')
  if (typeof data !== 'string' || !data.length) throw new Error('data 必须是非空字符串')
  const bytes = Buffer.byteLength(data, 'utf8')
  if (bytes > 64 * 1024) throw new Error('单次写入超过 64 KiB')
  session.stream.write(data)
  return { terminalId: session.id, writtenBytes: bytes }
}

export function readTerminal(session, since) {
  const cursor = Number.isFinite(since) ? Math.max(0, Math.floor(since)) : session.lastRead
  const result = session.buffer.read(cursor)
  session.lastRead = result.nextSince
  return {
    terminalId: session.id,
    data: result.data.toString('utf8'),
    nextSince: result.nextSince,
    truncated: result.truncated,
    oldestKept: result.oldestKept,
    alive: session.alive,
    exitCode: session.exitCode,
    signal: session.signal,
  }
}

export function resizeTerminal(session, cols, rows) {
  if (!session.alive) throw new Error('终端已关闭')
  const c = clampInt(cols, session.cols, 20, 400)
  const r = clampInt(rows, session.rows, 5, 150)
  if (typeof session.stream.setWindow === 'function') session.stream.setWindow(r, c)
  session.cols = c
  session.rows = r
  return { terminalId: session.id, cols: c, rows: r }
}

export function closeTerminal(session, reason = '主动关闭') {
  if (!session.alive) return false
  session.stream.__dshAborted = true
  session.alive = false
  session.closeReason = reason
  try { session.stream.destroy() } catch { /* 已结束 */ }
  return true
}

export function describeTerminal(session) {
  return {
    terminalId: session.id,
    alive: session.alive,
    cols: session.cols,
    rows: session.rows,
    term: session.term,
    createdAt: session.createdAt,
    bytesBuffered: session.buffer.total,
    lastRead: session.lastRead,
    exitCode: session.exitCode,
    signal: session.signal,
  }
}
