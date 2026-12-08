// SSH 连接管理：建立连接、按 TTL 自动断开、按会话隔离。
import { Client } from 'ssh2'
import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'

const DEFAULT_TTL_MS = 60 * 60 * 1000
const MAX_TTL_MS = 24 * 60 * 60 * 1000
const CONNECT_TIMEOUT_MS = 20 * 1000
const DEFAULT_MAX_CONNECTIONS = 32
const EXEC_OUTPUT_LIMIT = 64 * 1024

// 把用户写法（1h / 6h / 1d / 3600000）统一换算为毫秒。
export function parseTtl(input, defaultTtlMs = DEFAULT_TTL_MS) {
  if (input === undefined || input === null || input === '') return defaultTtlMs
  if (typeof input === 'number' && Number.isFinite(input) && input > 0) {
    return Math.min(Math.floor(input), MAX_TTL_MS)
  }
  if (typeof input === 'string') {
    const text = input.trim().toLowerCase()
    const match = /^(\d+(?:\.\d+)?)\s*(ms|s|m|h|d|小时|分钟|天)?$/.exec(text)
    if (match) {
      const amount = Number(match[1])
      const unit = match[2] || 'h'
      const factors = {
        ms: 1, s: 1000, m: 60 * 1000, h: 60 * 60 * 1000, d: 24 * 60 * 60 * 1000,
        '分钟': 60 * 1000, '小时': 60 * 60 * 1000, '天': 24 * 60 * 60 * 1000,
      }
      return Math.min(Math.floor(amount * (factors[unit] ?? 60 * 60 * 1000)), MAX_TTL_MS)
    }
  }
  throw new Error(`无法识别的时限：${String(input)}（可用 1h、6h、1d 或毫秒数）`)
}

function buildConnectConfig(profile, credential) {
  const config = {
    host: profile.host,
    port: profile.port,
    username: profile.username,
    readyTimeout: CONNECT_TIMEOUT_MS,
    keepaliveInterval: 30 * 1000,
    keepaliveCountMax: 3,
  }
  if (profile.auth === 'privateKey') {
    const privateKeyPath = credential?.privateKeyPath
    const privateKey = credential?.privateKey
    if (!privateKey && !privateKeyPath) {
      throw new Error(`档案「${profile.alias}」缺少私钥凭据`)
    }
    if (privateKey) config.privateKey = privateKey
    else if (privateKeyPath) config.privateKey = readFileSync(privateKeyPath)
    if (credential?.passphrase) config.passphrase = credential.passphrase
  } else {
    if (!credential?.password) throw new Error(`档案「${profile.alias}」缺少密码凭据`)
    config.password = credential.password
  }
  return config
}

export class ConnectionManager {
  constructor(options = DEFAULT_TTL_MS) {
    // 兼容旧的毫秒数入参，也接受 { defaultTtl: () => string } 以实时读取 GUI 配置。
    if (typeof options === 'number') {
      this.getDefaultTtlMs = () => options
    } else if (options && typeof options.defaultTtl === 'function') {
      this.getDefaultTtlMs = () => {
        try {
          return parseTtl(options.defaultTtl(), DEFAULT_TTL_MS)
        } catch {
          return DEFAULT_TTL_MS
        }
      }
    } else {
      this.getDefaultTtlMs = () => DEFAULT_TTL_MS
    }
    const maxConnections = options && typeof options === 'object' ? Number(options.maxConnections) : NaN
    this.maxConnections = Number.isFinite(maxConnections) && maxConnections >= 1
      ? Math.min(Math.floor(maxConnections), 512)
      : DEFAULT_MAX_CONNECTIONS
    // 可注入的 client 工厂仅用于离线单测；运行时默认用 ssh2 的 Client。
    this.clientFactory = options && typeof options === 'object' && typeof options.clientFactory === 'function'
      ? options.clientFactory
      : () => new Client()
    this.connections = new Map()
  }

  async connect({ profile, credential, ttl, agentId, signal }) {
    // 无主连接无法做所有权校验，直接拒绝——所有连接必须归属于一个 Agent 会话。
    if (!agentId) throw new Error('连接必须归属于一个 Agent 会话')
    if (this.connections.size >= this.maxConnections) {
      throw new Error(`连接数已达上限 ${this.maxConnections}，请先断开不再使用的连接`)
    }
    const ttlMs = parseTtl(ttl, this.getDefaultTtlMs())
    const client = this.clientFactory()
    const connectConfig = buildConnectConfig(profile, credential)
    const id = randomUUID()

    await new Promise((resolve, reject) => {
      let settled = false
      const cleanup = () => {
        client.off('error', onError)
        client.off('ready', onReady)
        if (signal) signal.removeEventListener('abort', onAbort)
      }
      const finish = (error) => {
        if (settled) return
        settled = true
        cleanup()
        if (error) reject(error)
        else resolve()
      }
      const onError = (error) => finish(error)
      const onReady = () => finish()
      const onAbort = () => { client.end(); finish(new Error('连接已取消')) }
      client.on('error', onError)
      client.on('ready', onReady)
      if (signal) {
        if (signal.aborted) onAbort()
        else signal.addEventListener('abort', onAbort, { once: true })
      }
      client.connect(connectConfig)
    })

    const now = Date.now()
    const entry = {
      id, client, agentId,
      alias: profile.alias,
      host: profile.host,
      port: profile.port,
      username: profile.username,
      ttlMs,
      createdAt: now,
      expiresAt: now + ttlMs,
      sftp: null,
      streams: new Set(),
      timer: null,
    }
    entry.timer = setTimeout(() => this.disconnect(id, '时限到期'), ttlMs)
    entry.timer.unref?.()
    this.connections.set(id, entry)
    return entry
  }

  get(id, agentId) {
    const entry = this.connections.get(id)
    if (!entry) throw new Error(`连接不存在：${id}`)
    // 请求方必须带身份，且必须与连接的 owner 一致；杜绝无身份请求读取任何连接。
    if (!agentId) throw new Error('缺少会话身份，无法访问连接')
    if (entry.agentId !== agentId) throw new Error(`无权访问连接：${id}`)
    if (Date.now() >= entry.expiresAt) {
      this.disconnect(id, '时限到期')
      throw new Error(`连接已到期：${id}`)
    }
    return entry
  }

  async sftp(id, agentId) {
    const entry = this.get(id, agentId)
    if (!entry.sftp) {
      entry.sftp = await new Promise((resolve, reject) => {
        entry.client.sftp((error, session) => error ? reject(error) : resolve(session))
      })
    }
    return entry.sftp
  }

  async renew(id, agentId, ttl) {
    const entry = this.get(id, agentId)
    const ttlMs = parseTtl(ttl, entry.ttlMs)
    clearTimeout(entry.timer)
    entry.ttlMs = ttlMs
    entry.expiresAt = Date.now() + ttlMs
    entry.timer = setTimeout(() => this.disconnect(id, '时限到期'), ttlMs)
    entry.timer.unref?.()
    return entry
  }

  list(agentId) {
    const now = Date.now()
    if (!agentId) return []
    return [...this.connections.values()]
      .filter((entry) => entry.agentId === agentId)
      .map((entry) => ({
        id: entry.id,
        alias: entry.alias,
        host: entry.host,
        port: entry.port,
        username: entry.username,
        ttlMs: entry.ttlMs,
        createdAt: entry.createdAt,
        expiresAt: entry.expiresAt,
        remainingMs: Math.max(0, entry.expiresAt - now),
      }))
  }

  disconnect(id, reason = '主动断开') {
    const entry = this.connections.get(id)
    if (!entry) return false
    clearTimeout(entry.timer)
    // 到期/主动断开时销毁仍在运行的 exec 流，避免命令在后台继续跑。
    for (const stream of entry.streams || []) {
      try { stream.destroy() } catch { /* 已结束 */ }
    }
    entry.streams?.clear()
    try { entry.sftp?.end?.() } catch { /* 已关闭 */ }
    try { entry.client.end() } catch { /* 已关闭 */ }
    this.connections.delete(id)
    return true
  }

  disconnectByAgent(agentId) {
    for (const [id, entry] of this.connections) {
      if (entry.agentId === agentId) this.disconnect(id, '会话结束')
    }
  }

  dispose() {
    for (const id of [...this.connections.keys()]) this.disconnect(id, '插件卸载')
  }
}

// ssh2 的 exec 是流式接口，这里聚合为一次有界返回。
export function execCommand(client, command, timeoutMs = 60 * 1000, tracker) {
  return new Promise((resolve, reject) => {
    client.exec(command, (error, stream) => {
      if (error) return reject(error)
      tracker?.add(stream)
      const stdoutChunks = []
      const stderrChunks = []
      let stdoutBytes = 0
      let stderrBytes = 0
      let stdoutTruncated = false
      let stderrTruncated = false
      let settled = false
      const finish = (exitCode, signal) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        tracker?.delete(stream)
        resolve({
          stdout: Buffer.concat(stdoutChunks, stdoutBytes).toString(),
          stderr: Buffer.concat(stderrChunks, stderrBytes).toString(),
          exitCode,
          signal: signal ?? null,
          truncated: stdoutTruncated || stderrTruncated,
        })
      }
      const timer = setTimeout(() => {
        stream.destroy()
        finish(null, 'timeout')
      }, timeoutMs)
      const collect = (chunk, key) => {
        const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk))
        const chunks = key === 'stdout' ? stdoutChunks : stderrChunks
        const used = key === 'stdout' ? stdoutBytes : stderrBytes
        const room = EXEC_OUTPUT_LIMIT - used
        if (room > 0) {
          const part = buffer.subarray(0, room)
          chunks.push(part)
          if (key === 'stdout') stdoutBytes += part.length
          else stderrBytes += part.length
        }
        if (buffer.length > room) {
          if (key === 'stdout') stdoutTruncated = true
          else stderrTruncated = true
        }
      }
      stream.on('data', (chunk) => collect(chunk, 'stdout'))
      stream.stderr.on('data', (chunk) => collect(chunk, 'stderr'))
      stream.on('error', (streamError) => { clearTimeout(timer); tracker?.delete(stream); reject(streamError) })
      stream.on('close', (code, signal) => finish(code, signal))
    })
  })
}
