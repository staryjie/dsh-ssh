// 本机审计日志：把远程连接与操作写成 JSONL，跨会话留存。
// 设计原则：审计失败绝不阻断业务（fail-open）；任何敏感值写盘前必须脱敏。
import { appendFile, mkdir, readFile, rename, stat } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { homedir } from 'node:os'

const KEEP = 2
const DEFAULT_MAX_BYTES = 10 * 1024 * 1024

export function defaultAuditPath() {
  return join(homedir(), '.dsh-ssh', 'audit.jsonl')
}

// 敏感键名：命中后把「= / : / 空格」后面的值替换为 ***。
const SENSITIVE = '(?:password|passwd|pwd|secret|token|api[_-]?key|access[_-]?key|private[_-]?key|credential|authorization|bearer)'

export function redact(text) {
  if (typeof text !== 'string') return ''
  let out = text
  // PEM 私钥整块
  out = out.replace(/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g, '[REDACTED PRIVATE KEY]')
  // key=value / key: value / "key": "value"
  out = out.replace(new RegExp(`(${SENSITIVE})(\\s*[:=]\\s*)("[^"]*"|'[^']*'|[^\\s;,|&]+)`, 'gi'), '$1$2***')
  // --password value / -token value
  out = out.replace(new RegExp(`(--?${SENSITIVE})(\\s+)([^\\s;,|&]+)`, 'gi'), '$1$2***')
  // Bearer / Basic 头
  out = out.replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]+/gi, '$1 ***')
  return out
}

async function rotateIfNeeded(filePath, maxBytes) {
  let size
  try {
    size = (await stat(filePath)).size
  } catch (error) {
    if (error?.code === 'ENOENT') return
    throw error
  }
  if (size < maxBytes) return
  for (let i = KEEP; i >= 1; i--) {
    const from = i === 1 ? filePath : `${filePath}.${i - 1}`
    const to = `${filePath}.${i}`
    try {
      await rename(from, to)
    } catch (error) {
      if (error?.code !== 'ENOENT') throw error
    }
  }
}

export function createAuditService(options = {}) {
  const filePath = typeof options.filePath === 'string' && options.filePath
    ? options.filePath
    : defaultAuditPath()
  const maxBytes = Number.isFinite(options.maxBytes) && options.maxBytes > 0
    ? options.maxBytes
    : DEFAULT_MAX_BYTES
  let chain = Promise.resolve()
  let lastError = null

  function write(entry) {
    const record = { ts: new Date().toISOString(), ...entry }
    const line = JSON.stringify(record) + '\n'
    // 串行追加，避免并发写在同一行交错；任何失败都吞掉，只留 lastError 供诊断。
    chain = chain.then(async () => {
      try {
        await mkdir(dirname(filePath), { recursive: true })
        await rotateIfNeeded(filePath, maxBytes)
        await appendFile(filePath, line, 'utf8')
      } catch (error) {
        lastError = error
      }
    })
    return chain
  }

  async function read(query = {}) {
    const limit = Number.isFinite(query.limit) ? Math.max(1, Math.min(Math.floor(query.limit), 1000)) : 100
    const offset = Number.isFinite(query.offset) ? Math.max(0, Math.floor(query.offset)) : 0
    let text
    try {
      text = await readFile(filePath, 'utf8')
    } catch (error) {
      if (error?.code === 'ENOENT') return []
      throw error
    }
    const lines = text.split('\n')
    const rows = []
    let skipped = 0
    for (let i = lines.length - 1; i >= 0 && rows.length < limit; i--) {
      const raw = lines[i].trim()
      if (!raw) continue
      let obj
      try { obj = JSON.parse(raw) } catch { continue }
      if (query.agentId && obj.agentId !== query.agentId) continue
      if (query.alias && obj.alias !== query.alias) continue
      if (query.event && obj.event !== query.event) continue
      // offset 按筛选后的有效记录算，避免空行/坏行让页码漂移。
      if (skipped < offset) { skipped++; continue }
      rows.push(obj)
    }
    return rows
  }

  return {
    write,
    read,
    getFilePath: () => filePath,
    getLastError: () => lastError,
  }
}
