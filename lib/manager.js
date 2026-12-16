// SSH 连接管理：建立连接、按 TTL 自动断开、按会话隔离。
import { Client } from 'ssh2'
import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { openTerminal as createShellTerminal, closeTerminal as closeSessionTerminal } from './terminal.js'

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
      const ms = Math.min(Math.floor(amount * (factors[unit] ?? 60 * 60 * 1000)), MAX_TTL_MS)
      if (!Number.isFinite(ms) || ms <= 0) throw new Error(`无法识别的时限：${String(input)}`)
      return ms
    }
  }
  throw new Error(`无法识别的时限：${String(input)}（可用 1h、6h、1d 或毫秒数）`)
}

function buildConnectConfig(profile, credential, hostVerifier) {
  const config = {
    host: profile.host,
    port: profile.port,
    username: profile.username,
    readyTimeout: CONNECT_TIMEOUT_MS,
    keepaliveInterval: 30 * 1000,
    keepaliveCountMax: 3,
  }
  if (typeof hostVerifier === 'function') config.hostVerifier = hostVerifier
  if (profile.auth === 'privateKey') {
    const privateKeyPath = credential?.privateKeyPath
    const privateKey = credential?.privateKey
    if (!privateKey && !privateKeyPath) {
      throw new Error(`档案「${profile.alias}」缺少私钥凭据`)
    }
    if (privateKey) config.privateKey = privateKey
    else if (privateKeyPath) {
      try {
        config.privateKey = readFileSync(privateKeyPath)
      } catch (error) {
        // 只回显错误码，不把主机绝对路径抛给 Agent / 会话记录。
        throw new Error(`私钥文件读取失败：${error?.code || '未知错误'}`)
      }
    }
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
    // 建连握手是异步的；用 pending 计数占位，避免并发 connect 绕过上限。
    this.pendingConnections = 0
  }

  async connect({ profile, credential, ttl, agentId, signal, hostVerifier }) {
    // 无主连接无法做所有权校验，直接拒绝——所有连接必须归属于一个 Agent 会话。
    if (!agentId) throw new Error('连接必须归属于一个 Agent 会话')
    // 同会话 + 同别名的旧连接会被本次新连取代，因此不计入占用名额；
    // 否则连接数已满时，用户反而无法重连某个档案。
    const alias = profile.alias
    const replaceable = [...this.connections.values()]
      .filter((entry) => entry.agentId === agentId && entry.alias === alias).length
    if (this.connections.size - replaceable + this.pendingConnections >= this.maxConnections) {
      throw new Error(`连接数已达上限 ${this.maxConnections}，请先断开不再使用的连接`)
    }
    const ttlMs = parseTtl(ttl, this.getDefaultTtlMs())
    const connectConfig = buildConnectConfig(profile, credential, hostVerifier)
    const client = this.clientFactory()
    const id = randomUUID()
    this.pendingConnections += 1
    // entry 在握手成功后才赋值：握手期 error 由临时监听处理，此处监听为 no-op，
    // 保证从创建 client 起任何时刻都有 'error' 监听，避免 EventEmitter 未捕获异常。
    let entry = null
    const onRuntimeError = (error) => {
      if (entry) this.disconnect(id, `连接错误：${error?.message || '未知错误'}`)
    }
    const onRuntimeClose = () => {
      if (entry) this.disconnect(id, '对端关闭')
    }
    client.on('error', onRuntimeError)
    client.on('close', onRuntimeClose)

    try {
      await new Promise((resolve, reject) => {
        let settled = false
        const onHandshakeError = (error) => {
          if (settled) return
          settled = true
          client.off('ready', onReady)
          if (signal) signal.removeEventListener('abort', onAbort)
          reject(error)
        }
        const onReady = () => {
          if (settled) return
          settled = true
          client.off('error', onHandshakeError)
          if (signal) signal.removeEventListener('abort', onAbort)
          resolve()
        }
        const onAbort = () => { client.end(); onHandshakeError(new Error('连接已取消')) }
        client.on('error', onHandshakeError)
        client.on('ready', onReady)
        if (signal) {
          if (signal.aborted) onAbort()
          else signal.addEventListener('abort', onAbort, { once: true })
        }
        client.connect(connectConfig)
      })
    } catch (error) {
      this.pendingConnections -= 1
      client.off('error', onRuntimeError)
      client.off('close', onRuntimeClose)
      try { client.end() } catch { /* 已关闭 */ }
      throw error
    }

    // 新连取代旧连：同一会话、同一别名只保留一条活动连接。
    // 放在握手成功之后——若握手失败，旧连接仍可用，不会两头落空。
    // 重新扫描而不是复用上面的 replaceable，是为了覆盖并发建连期间新登记的同别名连接。
    const oldEntries = [...this.connections.values()]
      .filter((old) => old.agentId === agentId && old.alias === alias)
    // 取代保护：旧连仍有正在执行的命令时拒绝重连，避免 destroy 活动流把长任务拦腰截断。
    // 只把 exec 流算作活动任务；SFTP 操作是短请求，且 sftp/ sftpPromise 长期存在不代表正在传输。
    const busy = oldEntries.find((old) => old.streams && old.streams.size > 0)
    if (busy) {
      client.off('error', onRuntimeError)
      client.off('close', onRuntimeClose)
      try { client.end() } catch { /* 已关闭 */ }
      this.pendingConnections -= 1
      throw new Error(`档案「${alias}」还有 ${busy.streams.size} 条命令正在执行，请等待其完成或先断开该连接后再重连`)
    }
    for (const old of oldEntries) {
      this.disconnect(old.id, '同别名新连接取代')
    }

    const now = Date.now()
    entry = {
      id, client, agentId,
      alias: profile.alias,
      host: profile.host,
      port: profile.port,
      username: profile.username,
      ttlMs,
      createdAt: now,
      expiresAt: now + ttlMs,
      sftp: null,
      sftpPromise: null,
      streams: new Set(),
      terminals: new Map(),
      timer: null,
      onRuntimeError,
      onRuntimeClose,
    }
    entry.timer = setTimeout(() => this.disconnect(id, '时限到期'), ttlMs)
    entry.timer.unref?.()
    this.connections.set(id, entry)
    this.pendingConnections -= 1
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
    if (entry.sftp) return entry.sftp
    if (!entry.sftpPromise) {
      // 缓存在途 Promise：并发调用共享同一个 SFTP channel，避免各自新建导致泄漏。
      entry.sftpPromise = new Promise((resolve, reject) => {
        entry.client.sftp((error, session) => error ? reject(error) : resolve(session))
      }).then((session) => {
        entry.sftp = session
        entry.sftpPromise = null
        return session
      }, (error) => {
        entry.sftpPromise = null
        throw error
      })
    }
    return entry.sftpPromise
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
    // 先移除生命期监听，避免下面 end() 触发 close/error 造成重入。
    try { entry.client.off('error', entry.onRuntimeError) } catch { /* 已移除 */ }
    try { entry.client.off('close', entry.onRuntimeClose) } catch { /* 已移除 */ }
    // 交互式终端随连接一起销毁：显式打 aborted 标记，避免把 destroy 触发的 close 当成正常退出。
    for (const session of entry.terminals?.values() || []) {
      try { session.stream.__dshAborted = true } catch { /* 只读流对象 */ }
      try { session.stream.destroy() } catch { /* 已结束 */ }
      session.alive = false
    }
    entry.terminals?.clear()
    // 到期/主动断开时销毁仍在运行的 exec 流，避免命令在后台继续跑。
    for (const stream of entry.streams || []) {
      // 打标记：被 destroy 触发的 close(null,undefined) 不应被当成命令成功结束。
      try { stream.__dshAborted = true } catch { /* 只读流对象 */ }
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

  // ---- 交互式 PTY 终端 ----------------------------------------------------
  async openTerminal(id, agentId, options = {}) {
    const entry = this.get(id, agentId)
    if ((entry.terminals?.size || 0) >= 8) throw new Error('单条连接最多同时开 8 个终端')
    const session = await createShellTerminal(entry.client, {
      cols: options.cols, rows: options.rows, term: options.term,
      bufferBytes: options.bufferBytes,
      connectionId: id, agentId,
    })
    entry.terminals.set(session.id, session)
    return session
  }

  getTerminal(id, agentId, terminalId) {
    const entry = this.get(id, agentId)
    const session = entry.terminals?.get(terminalId)
    if (!session) throw new Error(`终端不存在：${terminalId}`)
    return { entry, session }
  }

  closeTerminal(id, agentId, terminalId, reason) {
    const { session } = this.getTerminal(id, agentId, terminalId)
    const closed = closeSessionTerminal(session, reason)
    const entry = this.connections.get(id)
    entry?.terminals?.delete(terminalId)
    return closed
  }

  // 一次性连通性探测：建连握手成功后立即断开，不进入连接池、不占连接数、不设 TTL。
  // 供配置卡「测试连接」按钮调用；握手超时复用 CONNECT_TIMEOUT_MS。
  async testConnection({ profile, credential, signal, hostVerifier }) {
    const connectConfig = buildConnectConfig(profile, credential, hostVerifier)
    const client = this.clientFactory()
    const startedAt = Date.now()
    const cleanup = () => {
      client.off('error', onError)
      client.off('ready', onReady)
      if (signal) signal.removeEventListener('abort', onAbort)
    }
    const onReady = () => {
      if (settled) return
      settled = true
      cleanup()
      resolve()
    }
    const onError = (error) => {
      if (settled) return
      settled = true
      cleanup()
      reject(error)
    }
    const onAbort = () => {
      try { client.end() } catch { /* 已关闭 */ }
      onError(new Error('测试已取消'))
    }
    let settled = false
    let resolve, reject
    const handshake = new Promise((res, rej) => { resolve = res; reject = rej })
    client.on('ready', onReady)
    client.on('error', onError)
    try {
      if (signal) {
        if (signal.aborted) onAbort()
        else signal.addEventListener('abort', onAbort, { once: true })
      }
      client.connect(connectConfig)
      await handshake
      return {
        ok: true,
        host: profile.host,
        port: profile.port,
        elapsedMs: Date.now() - startedAt,
      }
    } finally {
      // 无论成功失败都要断开探测连接，且不能留下未处理的 error 事件。
      try { client.end() } catch { /* 已关闭 */ }
    }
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
        const aborted = stream.__dshAborted === true
        resolve({
          stdout: Buffer.concat(stdoutChunks, stdoutBytes).toString(),
          stderr: Buffer.concat(stderrChunks, stderrBytes).toString(),
          exitCode: aborted ? null : exitCode,
          signal: aborted ? 'aborted' : (signal ?? null),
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
