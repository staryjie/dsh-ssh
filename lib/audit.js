// 本机审计日志：把远程连接与操作写成 JSONL，跨会话留存。
// 存储策略：每天一个文件（audit-YYYY-MM-DD.jsonl），默认保留最近 30 天，写入时清理过期文件。
// 设计原则：审计失败绝不阻断业务（fail-open）；任何敏感值写盘前必须脱敏。

import { appendFile, mkdir, readFile, readdir, unlink } from 'node:fs/promises'
import { dirname, join, basename } from 'node:path'
import { homedir } from 'node:os'

const DEFAULT_RETENTION_DAYS = 30

export function defaultAuditPath() {
  return join(homedir(), '.dsh-ssh', 'audit.jsonl')
}

// 本地日期键（与用户看到的时间一致）；YYYY-MM-DD 字典序即时间序。
function dayKey(date) {
  const y = date.getFullYear()
  const m = String(date.getMonth() + 1).padStart(2, '0')
  const d = String(date.getDate()).padStart(2, '0')
  return `${y}-${m}-${d}`
}

function fileParts(filePath) {
  const stem = basename(filePath).replace(/\.jsonl$/i, '') || 'audit'
  return { dir: dirname(filePath), stem }
}

function dailyPath(filePath, day) {
  const { dir, stem } = fileParts(filePath)
  return join(dir, `${stem}-${day}.jsonl`)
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

export function createAuditService(options = {}) {
  const filePath = typeof options.filePath === 'string' && options.filePath
    ? options.filePath
    : defaultAuditPath()
  const retentionDays = Number.isInteger(options.retentionDays) && options.retentionDays > 0
    ? options.retentionDays
    : DEFAULT_RETENTION_DAYS
  const now = typeof options.now === 'function' ? options.now : () => new Date()
  const { dir, stem } = fileParts(filePath)
  const legacyName = basename(filePath)
  let chain = Promise.resolve()
  let lastError = null

  // 列出可读取的日志文件：日期文件按新→旧，旧版无日期的 audit.jsonl 排最后。
  async function listFiles() {
    let names
    try {
      names = await readdir(dir)
    } catch (error) {
      if (error?.code === 'ENOENT') return []
      throw error
    }
    const suffixLen = '.jsonl'.length
    const prefix = stem + '-'
    const daily = names
      .filter((n) => n.startsWith(prefix) && n.endsWith('.jsonl')
        && /^\d{4}-\d{2}-\d{2}$/.test(n.slice(prefix.length, n.length - suffixLen)))
      .sort()
      .reverse()
      .map((n) => join(dir, n))
    const files = daily
    if (names.includes(legacyName)) files.push(filePath)
    return files
  }

  // 删除保留窗口之外的日期文件；旧版无日期文件不动（升级前的历史，量有限）。
  async function cleanup() {
    const today = dayKey(now())
    const keepFrom = dayKey(new Date(now().getTime() - (retentionDays - 1) * 86400000))
    let names
    try {
      names = await readdir(dir)
    } catch (error) {
      if (error?.code === 'ENOENT') return
      throw error
    }
    const prefix = stem + '-'
    const suffixLen = '.jsonl'.length
    for (const name of names) {
      if (!name.startsWith(prefix) || !name.endsWith('.jsonl')) continue
      const day = name.slice(prefix.length, name.length - suffixLen)
      if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) continue
      if (day < keepFrom || day > today) {
        try {
          await unlink(join(dir, name))
        } catch (error) {
          if (error?.code !== 'ENOENT') throw error
        }
      }
    }
  }

  function write(entry) {
    const timestamp = now()
    const record = { ts: timestamp.toISOString(), ...entry }
    const line = JSON.stringify(record) + '\n'
    const target = dailyPath(filePath, dayKey(timestamp))
    // 串行追加，避免并发写在同一行交错；清理失败也吞掉，只留 lastError 供诊断。
    chain = chain.then(async () => {
      try {
        await mkdir(dir, { recursive: true })
        await appendFile(target, line, 'utf8')
        await cleanup()
      } catch (error) {
        lastError = error
      }
    })
    return chain
  }

  async function read(query = {}) {
    const limit = Number.isFinite(query.limit) ? Math.max(1, Math.min(Math.floor(query.limit), 1000)) : 100
    const offset = Number.isFinite(query.offset) ? Math.max(0, Math.floor(query.offset)) : 0
    const files = await listFiles()
    // 每条记录带上「文件序 + 文件内行号」，作为同 ts 时的写入顺序兜底：
    // files 已是新文件在前、同文件内后写的行在后，两者组合即全局写入先后。
    const rows = []
    for (let fileIndex = 0; fileIndex < files.length; fileIndex++) {
      const file = files[fileIndex]
      let text
      try {
        text = await readFile(file, 'utf8')
      } catch (error) {
        if (error?.code === 'ENOENT') continue
        throw error
      }
      let lineNo = 0
      for (const raw of text.split('\n')) {
        const line = raw.trim()
        if (!line) continue
        let obj
        try { obj = JSON.parse(line) } catch { continue }
        rows.push({ obj, fileIndex, lineNo: lineNo++ })
      }
    }
    // 跨文件按 ts 全局倒序；ts 相同（同毫秒批量写）时用写入顺序兜底，保证后写的在前。
    rows.sort((a, b) => {
      const byTs = String(b.obj.ts || '').localeCompare(String(a.obj.ts || ''))
      if (byTs !== 0) return byTs
      if (a.fileIndex !== b.fileIndex) return a.fileIndex - b.fileIndex
      return b.lineNo - a.lineNo
    })
    const matched = []
    let skipped = 0
    for (const row of rows) {
      const obj = row.obj
      if (query.agentId && obj.agentId !== query.agentId) continue
      if (query.alias && obj.alias !== query.alias) continue
      if (query.event && obj.event !== query.event) continue
      // 类别筛选：events 数组命中任一事件即通过；与单个 event 同时给出时取交集。
      if (Array.isArray(query.events) && query.events.length > 0
        && query.events.indexOf(obj.event) < 0) continue
      // offset 按筛选后的有效记录算，避免空行/坏行让页码漂移。
      if (skipped < offset) { skipped++; continue }
      matched.push(obj)
      if (matched.length >= limit) break
    }
    return matched
  }

  return {
    write,
    read,
    getFilePath: () => dailyPath(filePath, dayKey(now())),
    getLastError: () => lastError,
  }
}
