// Agent 工具定义：按档案连接、执行命令、SFTP 传输、管理连接时限、导入导出配置备份。
import path from 'node:path'
import pathPosix from 'node:path/posix'
import { readFile as fsReadFile, writeFile as fsWriteFile, mkdir as fsMkdir, stat as fsStat } from 'node:fs/promises'
import { execCommand } from './manager.js'
import { redact } from './audit.js'
import { readCredential, writeCredential, deleteCredential, listCredentialAliases } from './credentials.js'
import {
  createHostKeyGate, readKnownHostKey, readPendingHostKey, deleteKnownHostKey,
  confirmHostKey, normalizeFingerprint,
} from './hostkeys.js'
import { readFile, writeFile, mkdir, remove, rename, stat, chmod, chown, symlink, readlink } from './sftp-ops.js'
import { matchesDangerousKeyword } from './keywords.js'
import {
  makeLimits, walkLocalTree, walkRemoteTree, planTransfer,
  uploadFile, downloadFile, statSize, isWithin,
} from './transfer.js'
import { writeTerminal, readTerminal, resizeTerminal, describeTerminal } from './terminal.js'

function render(args, value) {
  return [{ type: 'text', text: typeof value === 'string' ? value : JSON.stringify(value, null, 2) }]
}

function numberParam(value, fallback, min, max) {
  if (value === undefined || value === null || value === '') return fallback
  const number = Number(value)
  if (!Number.isFinite(number)) throw new Error(`期望数字，收到：${String(value)}`)
  return Math.min(Math.max(Math.floor(number), min), max)
}

function toIso(timestamp) {
  return new Date(timestamp).toISOString()
}

export function createTools({ manager, getProfiles, getDefaultTtl, credentials, resolveLocalPath, backupService, audit, approvalGate, getDangerousKeywords }) {
  const requireProfile = (alias) => {
    const profiles = getProfiles()
    const profile = profiles[alias]
    if (!profile) {
      const available = Object.keys(profiles)
      throw new Error(`未知档案「${alias}」；可用档案：${available.length ? available.join('、') : '（无，请先在插件配置中添加）'}`)
    }
    return profile
  }
  // 连接所有权 = 当前 Agent 的 id。DSH 保证 exec.agent.id === agent.session.id，
  // 与右侧栏 slot 注入的 p.sessionId 是同一个 id，因此连接按会话天然隔离。
  // 不要改成 exec.sessionId / exec.session?.id：DSH 的 ToolExecution 上下文没有这些字段，
  // exec.parent 只是 opaque token；agent 缺失时也不存在任何可回退的会话 id。
  // 子 Agent 是独立 Session，其连接归属 childId、对父会话不可见，这是刻意的隔离语义。
  const owner = (exec) => exec.agent?.id
  // 解析并校验本机路径必须落在会话工作区内；未注入解析器时保持原样（向后兼容）。
  const localPath = async (exec, value) => {
    if (typeof value !== 'string' || !value.trim()) throw new Error('本机路径必须是非空字符串')
    return resolveLocalPath ? resolveLocalPath(exec, value.trim()) : value.trim()
  }

  // ---- 审计与危险命令拦截 -------------------------------------------------
  const auditEvent = (exec, event, detail) => {
    if (!audit || typeof audit.write !== 'function') return
    audit.write({ event, agentId: owner(exec), ...detail })
  }
  const connInfo = (entry) => entry ? {
    connectionId: entry.id, alias: entry.alias, host: entry.host,
    port: entry.port, username: entry.username,
  } : {}

  // 命中危险关键词时挂起工具调用，等用户在任意会话弹窗里点「允许/拒绝」。
  // 用插件自建审批队列，不依赖 DSH approval（子会话策略被钉死 never，见 approval-gate.js）。
  // 队列缺失 / 无会话身份 / 非 allowed-once 一律失败关闭：拒绝执行。
  const guardCommand = async (command, exec, toolName, context = {}) => {
    const keywords = typeof getDangerousKeywords === 'function' ? getDangerousKeywords() : []
    if (!keywords.length) return
    // 词边界匹配：避免 "su" 命中 "-subject" 这类误判；归一化规则与配置判重一致。
    const hit = keywords.find((k) => matchesDangerousKeyword(command, k))
    if (!hit) return
    const detail = { tool: toolName, keyword: redact(hit), command: redact(command) }
    auditEvent(exec, 'danger-prompt', detail)
    const deny = (reason, message) => {
      auditEvent(exec, 'danger-blocked', { ...detail, reason })
      throw new Error(message)
    }
    if (!approvalGate || typeof approvalGate.submit !== 'function') {
      deny('approval-unavailable', `命令命中危险关键词「${hit}」，当前无法请求用户确认，已拒绝执行`)
    }
    if (!exec?.agent) {
      deny('no-agent', `命令命中危险关键词「${hit}」，缺少会话身份，已拒绝执行`)
    }
    // 目标主机：单条执行用档案别名/地址，批量执行用别名列表，便于弹窗展示。
    const target = typeof context.target === 'string'
      ? context.target
      : context.target ? JSON.stringify(context.target) : ''
    let outcome
    try {
      outcome = await approvalGate.submit({
        sessionId: owner(exec),
        tool: toolName,
        keyword: hit,
        command,
        target,
        signal: exec.signal,
      })
    } catch (error) {
      deny('approval-error', `命令命中危险关键词「${hit}」，确认请求失败，已拒绝执行：${error?.message || error}`)
    }
    if (outcome !== 'allowed-once') {
      deny(String(outcome), `命令命中危险关键词「${hit}」，用户未允许，已拒绝执行`)
    }
    auditEvent(exec, 'danger-approved', detail)
  }

  const tools = [
    {
      name: 'ssh_connect',
      description: '按服务器档案别名建立 SSH 连接。登录信息从凭据服务读取，不经过会话。每条连接独立计时，到期自动断开。',
      parameters: {
        type: 'object',
        properties: {
          profile: { type: 'string', description: '服务器档案别名，须在插件配置中预先定义。' },
          ttl: { type: 'string', description: `本条连接的有效时长，例如 1h、6h、1d；不填则使用默认 ${getDefaultTtl()}。` },
        },
        required: ['profile'],
      },
      output: { schema: { type: 'object' }, render },
      timeoutMs: 30 * 1000,
      async execute(args, exec) {
        const alias = args?.profile
        if (typeof alias !== 'string' || !alias.trim()) throw new Error('profile 必须是服务器档案别名')
        const profile = requireProfile(alias.trim())
        const credential = await readCredential(credentials, profile.alias)
        const gate = createHostKeyGate(credentials, profile)
        let entry
        try {
          entry = await manager.connect({
            profile,
            credential,
            ttl: args.ttl,
            agentId: owner(exec),
            signal: exec.signal,
            hostVerifier: gate.verifier,
          })
        } catch (error) {
          gate.throwIfMismatch(error)
        }
        auditEvent(exec, 'connect', {
          ...connInfo(entry),
          ttlMs: entry.ttlMs,
          expiresAt: toIso(entry.expiresAt),
          hostKey: gate.describe(),
        })
        return {
          connectionId: entry.id,
          alias: entry.alias,
          host: entry.host,
          port: entry.port,
          username: entry.username,
          ttlMs: entry.ttlMs,
          expiresAt: toIso(entry.expiresAt),
          hostKey: gate.describe(),
        }
      },
    },
    {
      name: 'ssh_exec',
      description: '在一条有效 SSH 连接上执行远程命令，返回标准输出、标准错误与退出码。输出超过 64 KiB 会截断。',
      parameters: {
        type: 'object',
        properties: {
          connectionId: { type: 'string', description: 'ssh_connect 返回的连接 ID。' },
          command: { type: 'string', description: '要执行的远程命令。' },
          timeoutMs: { type: 'integer', description: '命令超时（毫秒），默认 60000，范围 1000–300000。', minimum: 1000, maximum: 300000 },
        },
        required: ['connectionId', 'command'],
      },
      output: { schema: { type: 'object' }, render },
      timeoutMs: 310 * 1000,
      isConcurrencySafe: () => false,
      async execute(args, exec) {
        const entry = manager.get(args?.connectionId, owner(exec))
        if (typeof args?.command !== 'string' || !args.command.trim()) throw new Error('command 不能为空')
        const timeoutMs = numberParam(args.timeoutMs, 60 * 1000, 1000, 300 * 1000)
        await guardCommand(args.command, exec, 'ssh_exec', {
          target: entry ? { alias: entry.alias, host: entry.host, port: entry.port } : '',
        })
        const output = await execCommand(entry.client, args.command, timeoutMs, entry.streams)
        auditEvent(exec, 'exec', {
          ...connInfo(entry),
          command: redact(args.command),
          exitCode: output.exitCode,
          signal: output.signal,
          truncated: output.truncated,
        })
        return output
      },
    },
    {
      name: 'ssh_terminal_open',
      description: '在一条有效 SSH 连接上打开交互式 PTY 终端（可跑 top/vim 等程序）。输出缓存在有界环形缓冲里，用 ssh_terminal_read 增量取。终端随连接断开一起销毁。',
      parameters: {
        type: 'object',
        properties: {
          connectionId: { type: 'string', description: 'ssh_connect 返回的连接 ID。' },
          cols: { type: 'integer', description: '终端列数，默认 80，范围 20–400。', minimum: 20, maximum: 400 },
          rows: { type: 'integer', description: '终端行数，默认 24，范围 5–150。', minimum: 5, maximum: 150 },
          term: { type: 'string', description: 'TERM 类型，默认 xterm-256color。' },
          bufferBytes: { type: 'integer', description: '输出缓冲上限（字节），默认 262144，最大 2097152。' },
        },
        required: ['connectionId'],
      },
      output: { schema: { type: 'object' }, render },
      timeoutMs: 30 * 1000,
      isConcurrencySafe: () => false,
      async execute(args, exec) {
        manager.get(args?.connectionId, owner(exec))
        const session = await manager.openTerminal(args.connectionId, owner(exec), {
          cols: args?.cols, rows: args?.rows, term: args?.term, bufferBytes: args?.bufferBytes,
        })
        auditEvent(exec, 'terminal-open', { ...connInfo({ id: args.connectionId }), terminalId: session.id })
        return describeTerminal(session)
      },
    },
    {
      name: 'ssh_terminal_write',
      description: '向交互式终端写入输入（命令+回车用 \\n 结尾）。单次写入上限 64 KiB。',
      parameters: {
        type: 'object',
        properties: {
          connectionId: { type: 'string', description: '连接 ID。' },
          terminalId: { type: 'string', description: 'ssh_terminal_open 返回的终端 ID。' },
          data: { type: 'string', description: '要写入的原始字节文本，命令末尾请带 \\n。' },
        },
        required: ['connectionId', 'terminalId', 'data'],
      },
      output: { schema: { type: 'object' }, render },
      timeoutMs: 15 * 1000,
      isConcurrencySafe: () => false,
      async execute(args, exec) {
        const { session } = manager.getTerminal(args?.connectionId, owner(exec), args?.terminalId)
        if (typeof args?.data !== 'string' || !args.data.length) throw new Error('data 必须是非空字符串')
        await guardCommand(args.data, exec, 'ssh_terminal_write', { target: args.connectionId })
        const result = writeTerminal(session, args.data)
        auditEvent(exec, 'terminal-write', { terminalId: session.id, bytes: result.writtenBytes, command: redact(args.data) })
        return result
      },
    },
    {
      name: 'ssh_terminal_read',
      description: '增量读取终端输出。传上一次返回的 nextSince 作为 since 只取新增字节（默认从上次位置继续）；缓冲溢出时 truncated=true 并从保留窗口起点返回。',
      parameters: {
        type: 'object',
        properties: {
          connectionId: { type: 'string', description: '连接 ID。' },
          terminalId: { type: 'string', description: '终端 ID。' },
          since: { type: 'integer', description: '字节偏移量，默认从该终端上次读取位置继续。', minimum: 0 },
        },
        required: ['connectionId', 'terminalId'],
      },
      output: { schema: { type: 'object' }, render },
      timeoutMs: 15 * 1000,
      isConcurrencySafe: () => false,
      async execute(args, exec) {
        const { session } = manager.getTerminal(args?.connectionId, owner(exec), args?.terminalId)
        return readTerminal(session, args?.since)
      },
    },
    {
      name: 'ssh_terminal_resize',
      description: '调整交互式终端的窗口大小（cols/rows）。',
      parameters: {
        type: 'object',
        properties: {
          connectionId: { type: 'string', description: '连接 ID。' },
          terminalId: { type: 'string', description: '终端 ID。' },
          cols: { type: 'integer', description: '列数，范围 20–400。', minimum: 20, maximum: 400 },
          rows: { type: 'integer', description: '行数，范围 5–150。', minimum: 5, maximum: 150 },
        },
        required: ['connectionId', 'terminalId'],
      },
      output: { schema: { type: 'object' }, render },
      timeoutMs: 15 * 1000,
      isConcurrencySafe: () => false,
      async execute(args, exec) {
        const { session } = manager.getTerminal(args?.connectionId, owner(exec), args?.terminalId)
        return resizeTerminal(session, args?.cols, args?.rows)
      },
    },
    {
      name: 'ssh_terminal_close',
      description: '关闭一条交互式终端（不影响 SSH 连接本身）。',
      parameters: {
        type: 'object',
        properties: {
          connectionId: { type: 'string', description: '连接 ID。' },
          terminalId: { type: 'string', description: '终端 ID。' },
        },
        required: ['connectionId', 'terminalId'],
      },
      output: { schema: { type: 'object' }, render },
      timeoutMs: 15 * 1000,
      isConcurrencySafe: () => false,
      async execute(args, exec) {
        const closed = manager.closeTerminal(args?.connectionId, owner(exec), args?.terminalId)
        auditEvent(exec, 'terminal-close', { terminalId: args?.terminalId })
        return { terminalId: args?.terminalId, closed }
      },
    },
    {
      name: 'ssh_terminals',
      description: '列出一条 SSH 连接上当前所有交互式终端的状态。',
      parameters: {
        type: 'object',
        properties: {
          connectionId: { type: 'string', description: '连接 ID。' },
        },
        required: ['connectionId'],
      },
      output: { schema: { type: 'object' }, render },
      timeoutMs: 15 * 1000,
      isConcurrencySafe: () => false,
      async execute(args, exec) {
        const entry = manager.get(args?.connectionId, owner(exec))
        return {
          connectionId: args.connectionId,
          terminals: [...(entry.terminals?.values() || [])].map(describeTerminal),
        }
      },
    },
    {
      name: 'ssh_batch_exec',
      description: '在多台主机上并发执行同一条命令。每台用一次性连接，执行完立即断开。逐台返回结果，单台失败不影响其他主机。',
      parameters: {
        type: 'object',
        properties: {
          profiles: {
            type: 'array',
            description: '服务器档案别名数组，须在插件配置中预先定义。',
            items: { type: 'string' },
            minItems: 1,
            maxItems: 50,
          },
          command: { type: 'string', description: '要在每台主机上执行的远程命令。' },
          timeoutMs: { type: 'integer', description: '每台命令超时（毫秒），默认 60000，范围 1000–300000。', minimum: 1000, maximum: 300000 },
          concurrency: { type: 'integer', description: '并发主机数，默认 5，范围 1–20。', minimum: 1, maximum: 20 },
        },
        required: ['profiles', 'command'],
      },
      output: { schema: { type: 'object' }, render },
      timeoutMs: 320 * 1000,
      isConcurrencySafe: () => false,
      async execute(args, exec) {
        const raw = args?.profiles
        if (!Array.isArray(raw) || raw.length === 0) throw new Error('profiles 必须是非空别名数组')
        if (raw.length > 50) throw new Error('一次最多批量执行 50 台主机')
        if (typeof args?.command !== 'string' || !args.command.trim()) throw new Error('command 不能为空')
        // 去重且保序，避免同一台机器被重复执行。
        const aliases = []
        const seen = new Set()
        for (const value of raw) {
          if (typeof value !== 'string' || !value.trim()) continue
          const alias = value.trim()
          if (!seen.has(alias)) { seen.add(alias); aliases.push(alias) }
        }
        if (!aliases.length) throw new Error('profiles 中没有有效的档案别名')
        const timeoutMs = numberParam(args.timeoutMs, 60 * 1000, 1000, 300 * 1000)
        const concurrency = numberParam(args.concurrency, 5, 1, 20)
        const ownerId = owner(exec)
        if (!ownerId) throw new Error('缺少会话身份，无法执行批量命令')
        await guardCommand(args.command, exec, 'ssh_batch_exec', { target: aliases })

        // 先解析每台主机与凭据，档案不存在/凭据缺失在开跑前就暴露。
        const targets = aliases.map((alias) => {
          const profile = requireProfile(alias)
          return { alias, profile }
        })

        const results = new Array(targets.length)
        let cursor = 0
        const worker = async () => {
          while (cursor < targets.length) {
            const index = cursor++
            const { alias, profile } = targets[index]
            let entry = null
            const startedAt = Date.now()
            try {
              const credential = await readCredential(credentials, profile.alias)
              const gate = createHostKeyGate(credentials, profile)
              try {
                entry = await manager.connect({
                  profile, credential, ttl: '10m', agentId: ownerId, signal: exec.signal,
                  hostVerifier: gate.verifier,
                })
              } catch (verifyError) {
                gate.throwIfMismatch(verifyError)
              }
              const output = await execCommand(entry.client, args.command, timeoutMs, entry.streams)
              auditEvent(exec, 'exec', {
                ...connInfo(entry),
                command: redact(args.command),
                exitCode: output.exitCode,
                signal: output.signal,
                truncated: output.truncated,
                batch: true,
              })
              results[index] = {
                alias,
                host: profile.host,
                ok: true,
                exitCode: output.exitCode,
                signal: output.signal,
                truncated: output.truncated,
                stdout: output.stdout,
                stderr: output.stderr,
                hostKey: gate.describe(),
                elapsedMs: Date.now() - startedAt,
              }
            } catch (error) {
              auditEvent(exec, 'exec-error', {
                alias, host: profile.host, command: redact(args.command),
                error: redact(error?.message || String(error)), batch: true,
              })
              results[index] = {
                alias,
                host: profile.host,
                ok: false,
                error: error?.message || String(error),
                elapsedMs: Date.now() - startedAt,
              }
            } finally {
              if (entry) manager.disconnect(entry.id, '批量执行完成')
            }
          }
        }
        const workers = Array.from({ length: Math.min(concurrency, targets.length) }, () => worker())
        await Promise.all(workers)
        const succeeded = results.filter((r) => r && r.ok).length
        return {
          command: args.command,
          total: targets.length,
          succeeded,
          failed: targets.length - succeeded,
          results,
        }
      },
    },
    {
      name: 'ssh_sftp_list',
      description: '通过 SFTP 列出远程目录内容，返回名称、类型、大小和修改时间；最多 500 条。',
      parameters: {
        type: 'object',
        properties: {
          connectionId: { type: 'string', description: 'ssh_connect 返回的连接 ID。' },
          path: { type: 'string', description: '远程目录路径，不填表示当前目录。' },
        },
        required: ['connectionId'],
      },
      output: { schema: { type: 'object' }, render },
      timeoutMs: 60 * 1000,
      async execute(args, exec) {
        const session = await manager.sftp(args?.connectionId, owner(exec))
        const remotePath = typeof args?.path === 'string' && args.path ? args.path : '.'
        const entries = await new Promise((resolve, reject) => {
          session.readdir(remotePath, (error, list) => error ? reject(error) : resolve(list))
        })
        return {
          path: remotePath,
          entries: entries.slice(0, 500).map((entry) => ({
            name: entry.filename,
            type: entry.attrs?.isDirectory?.() ? 'directory' : entry.attrs?.isSymbolicLink?.() ? 'symlink' : 'file',
            size: entry.attrs?.size ?? 0,
            modifyTime: entry.attrs?.mtime ? toIso(entry.attrs.mtime * 1000) : null,
          })),
          truncated: entries.length > 500,
        }
      },
    },
    {
      name: 'ssh_sftp_upload',
      description: '通过 SFTP 把本机文件上传到远程路径。远程父目录须已存在。',
      parameters: {
        type: 'object',
        properties: {
          connectionId: { type: 'string', description: 'ssh_connect 返回的连接 ID。' },
          localPath: { type: 'string', description: '本机文件路径。' },
          remotePath: { type: 'string', description: '远程目标路径。' },
        },
        required: ['connectionId', 'localPath', 'remotePath'],
      },
      output: { schema: { type: 'object' }, render },
      timeoutMs: 5 * 60 * 1000,
      isConcurrencySafe: () => false,
      async execute(args, exec) {
        await manager.get(args?.connectionId, owner(exec))
        if (typeof args?.remotePath !== 'string') throw new Error('remotePath 必须是字符串')
        const local = await localPath(exec, args?.localPath)
        const session = await manager.sftp(args.connectionId, owner(exec))
        await new Promise((resolve, reject) => {
          session.fastPut(local, args.remotePath, (error) => error ? reject(error) : resolve())
        })
        return { localPath: local, remotePath: args.remotePath, uploaded: true }
      },
    },
    {
      name: 'ssh_sftp_download',
      description: '通过 SFTP 把远程文件下载到本机路径。本机父目录须已存在。',
      parameters: {
        type: 'object',
        properties: {
          connectionId: { type: 'string', description: 'ssh_connect 返回的连接 ID。' },
          remotePath: { type: 'string', description: '远程文件路径。' },
          localPath: { type: 'string', description: '本机目标路径。' },
        },
        required: ['connectionId', 'remotePath', 'localPath'],
      },
      output: { schema: { type: 'object' }, render },
      timeoutMs: 5 * 60 * 1000,
      isConcurrencySafe: () => false,
      async execute(args, exec) {
        await manager.get(args?.connectionId, owner(exec))
        if (typeof args?.remotePath !== 'string') throw new Error('remotePath 必须是字符串')
        const local = await localPath(exec, args?.localPath)
        const session = await manager.sftp(args.connectionId, owner(exec))
        await new Promise((resolve, reject) => {
          session.fastGet(args.remotePath, local, (error) => error ? reject(error) : resolve())
        })
        return { remotePath: args.remotePath, localPath: local, downloaded: true }
      },
    },
    {
      name: 'ssh_sftp_upload_dir',
      description: '递归上传整个本地目录的内容到远程目录（不含顶层目录名）。自动跳过符号链接；按文件大小自动续传：远端小则续传、相等跳过、远端大则默认跳过（可传 overwrite=true 覆盖）。有规模上限防止误操作。',
      parameters: {
        type: 'object',
        properties: {
          connectionId: { type: 'string', description: 'ssh_connect 返回的连接 ID。' },
          localPath: { type: 'string', description: '本机源目录（须在会话工作区内）。' },
          remotePath: { type: 'string', description: '远程目标目录，其下将按相对路径放置文件；自动创建缺失的子目录。' },
          overwrite: { type: 'boolean', description: '远端文件比本地大时是否覆盖，默认 false（跳过并报告）。' },
          maxFiles: { type: 'integer', description: '最多传输的文件数，默认 1000，硬上限 10000。', minimum: 1 },
          maxDepth: { type: 'integer', description: '最大递归深度，默认 20，硬上限 50。', minimum: 1 },
          maxFileBytes: { type: 'integer', description: '单文件最大字节数，默认 104857600（100 MiB），硬上限 1073741824。', minimum: 1 },
        },
        required: ['connectionId', 'localPath', 'remotePath'],
      },
      output: { schema: { type: 'object' }, render },
      timeoutMs: 10 * 60 * 1000,
      isConcurrencySafe: () => false,
      async execute(args, exec) {
        await manager.get(args?.connectionId, owner(exec))
        if (typeof args?.remotePath !== 'string' || !args.remotePath.trim()) throw new Error('remotePath 必须是非空字符串')
        const root = await localPath(exec, args?.localPath)
        const limits = makeLimits(args)
        const tree = await walkLocalTree(root, limits)
        const session = await manager.sftp(args.connectionId, owner(exec))
        const items = []
        for (const file of tree.files) {
          const localAbs = path.join(root, ...file.rel.split('/'))
          if (!isWithin(root, localAbs)) throw new Error(`本地路径越界，拒绝传输：${file.rel}`)
          const remoteAbs = pathPosix.join(args.remotePath, file.rel)
          items.push({ rel: file.rel, localSize: file.size, remoteSize: await statSize(session, remoteAbs) })
        }
        const plans = planTransfer(items, 'upload', !!args.overwrite)
        const done = []
        for (const plan of plans) {
          if (plan.action === 'skip') continue
          const localAbs = path.join(root, ...plan.rel.split('/'))
          const remoteAbs = pathPosix.join(args.remotePath, plan.rel)
          await mkdir(session, pathPosix.dirname(remoteAbs), { recursive: true })
          await uploadFile(session, localAbs, remoteAbs, plan)
          done.push({ path: plan.rel, action: plan.action, bytes: plan.localSize, offset: plan.offset || 0 })
        }
        return {
          remotePath: args.remotePath, localPath: root,
          scanned: tree.files.length, transferred: done.length,
          files: done, skipped: plans.filter((p) => p.action === 'skip'),
          symlinksAndLimits: tree.skipped, truncated: tree.truncated,
          dirs: tree.dirs.length,
        }
      },
    },
    {
      name: 'ssh_sftp_download_dir',
      description: '递归下载整个远程目录的内容到本机目录（不含顶层目录名）。自动跳过符号链接；按文件大小自动续传：本地小则续传、相等跳过、本地大则默认跳过（可传 overwrite=true 覆盖）。有规模上限防止误操作。',
      parameters: {
        type: 'object',
        properties: {
          connectionId: { type: 'string', description: 'ssh_connect 返回的连接 ID。' },
          remotePath: { type: 'string', description: '远程源目录，其下文件按相对路径放置到本机目录。' },
          localPath: { type: 'string', description: '本机目标目录（须在会话工作区内），自动创建子目录。' },
          overwrite: { type: 'boolean', description: '本地文件比远端大时是否覆盖，默认 false（跳过并报告）。' },
          maxFiles: { type: 'integer', description: '最多传输的文件数，默认 1000，硬上限 10000。', minimum: 1 },
          maxDepth: { type: 'integer', description: '最大递归深度，默认 20，硬上限 50。', minimum: 1 },
          maxFileBytes: { type: 'integer', description: '单文件最大字节数，默认 104857600（100 MiB），硬上限 1073741824。', minimum: 1 },
        },
        required: ['connectionId', 'remotePath', 'localPath'],
      },
      output: { schema: { type: 'object' }, render },
      timeoutMs: 10 * 60 * 1000,
      isConcurrencySafe: () => false,
      async execute(args, exec) {
        await manager.get(args?.connectionId, owner(exec))
        if (typeof args?.remotePath !== 'string' || !args.remotePath.trim()) throw new Error('remotePath 必须是非空字符串')
        const root = await localPath(exec, args?.localPath)
        const limits = makeLimits(args)
        const session = await manager.sftp(args.connectionId, owner(exec))
        const tree = await walkRemoteTree(session, args.remotePath, limits)
        const items = []
        for (const file of tree.files) {
          const localAbs = path.join(root, ...file.rel.split('/'))
          if (!isWithin(root, localAbs)) throw new Error(`本地路径越界，拒绝传输：${file.rel}`)
          let localSize = null
          try { localSize = (await fsStat(localAbs)).size } catch { /* 文件不存在 */ }
          items.push({ rel: file.rel, localSize, remoteSize: file.size })
        }
        const plans = planTransfer(items, 'download', !!args.overwrite)
        const done = []
        for (const plan of plans) {
          if (plan.action === 'skip') continue
          const localAbs = path.join(root, ...plan.rel.split('/'))
          const remoteAbs = pathPosix.join(args.remotePath, plan.rel)
          await fsMkdir(path.dirname(localAbs), { recursive: true })
          await downloadFile(session, localAbs, remoteAbs, plan)
          done.push({ path: plan.rel, action: plan.action, bytes: plan.remoteSize, offset: plan.offset || 0 })
        }
        return {
          remotePath: args.remotePath, localPath: root,
          scanned: tree.files.length, transferred: done.length,
          files: done, skipped: plans.filter((p) => p.action === 'skip'),
          symlinksAndLimits: tree.skipped, truncated: tree.truncated,
          dirs: tree.dirs.length,
        }
      },
    },
    {
      name: 'ssh_sftp_read',
      description: '读取远程文件内容，作为文本或 base64 返回。输出有大小上限（默认 64 KiB，最大 1 MiB），超出会标记 truncated。二进制文件请用 encoding=base64。',
      parameters: {
        type: 'object',
        properties: {
          connectionId: { type: 'string', description: 'ssh_connect 返回的连接 ID。' },
          path: { type: 'string', description: '远程文件路径。' },
          encoding: { type: 'string', enum: ['utf8', 'base64'], description: '返回编码：utf8（默认，文本）或 base64（二进制）。' },
          maxBytes: { type: 'integer', description: '最多读取的字节数，默认 65536，上限 1048576。', minimum: 1, maximum: 1048576 },
        },
        required: ['connectionId', 'path'],
      },
      output: { schema: { type: 'object' }, render },
      timeoutMs: 60 * 1000,
      async execute(args, exec) {
        const session = await manager.sftp(args?.connectionId, owner(exec))
        return readFile(session, args?.path, {
          encoding: args?.encoding,
          maxBytes: args?.maxBytes,
        })
      },
    },
    {
      name: 'ssh_sftp_write',
      description: '把文本内容写入远程文件。单次内容上限 1 MiB；更大文件请用 ssh_sftp_upload。flag=wx 仅新建（已存在则失败），a 追加，默认 w 覆盖。',
      parameters: {
        type: 'object',
        properties: {
          connectionId: { type: 'string', description: 'ssh_connect 返回的连接 ID。' },
          remotePath: { type: 'string', description: '远程目标路径。' },
          content: { type: 'string', description: '要写入的文本内容。' },
          encoding: { type: 'string', enum: ['utf8', 'base64'], description: '内容的编码：utf8（默认）或 base64（写入二进制）。' },
          flag: { type: 'string', enum: ['w', 'a', 'wx'], description: 'w=覆盖（默认），a=追加，wx=仅新建。' },
          mode: { type: 'integer', description: '新建文件的权限位，默认 420（0o644）。' },
        },
        required: ['connectionId', 'remotePath', 'content'],
      },
      output: { schema: { type: 'object' }, render },
      timeoutMs: 60 * 1000,
      isConcurrencySafe: () => false,
      async execute(args, exec) {
        const session = await manager.sftp(args?.connectionId, owner(exec))
        return writeFile(session, args?.remotePath, args?.content, {
          encoding: args?.encoding,
          flag: args?.flag,
          mode: args?.mode,
        })
      },
    },
    {
      name: 'ssh_sftp_mkdir',
      description: '在远程创建目录。recursive=true 时逐级创建缺失的父目录；默认只创建最后一级，父目录不存在会报错。',
      parameters: {
        type: 'object',
        properties: {
          connectionId: { type: 'string', description: 'ssh_connect 返回的连接 ID。' },
          path: { type: 'string', description: '远程目录路径。' },
          recursive: { type: 'boolean', description: '是否逐级创建父目录，默认 false。' },
          mode: { type: 'integer', description: '目录权限位，默认 493（0o755）。' },
        },
        required: ['connectionId', 'path'],
      },
      output: { schema: { type: 'object' }, render },
      timeoutMs: 30 * 1000,
      async execute(args, exec) {
        const session = await manager.sftp(args?.connectionId, owner(exec))
        return mkdir(session, args?.path, {
          recursive: !!args?.recursive,
          mode: args?.mode,
        })
      },
    },
    {
      name: 'ssh_sftp_remove',
      description: '删除远程文件或空目录。删除非空目录须显式设置 recursive=true，此操作不可逆，请先确认路径。',
      parameters: {
        type: 'object',
        properties: {
          connectionId: { type: 'string', description: 'ssh_connect 返回的连接 ID。' },
          path: { type: 'string', description: '要删除的远程路径。' },
          recursive: { type: 'boolean', description: '为 true 才递归删除非空目录，默认 false（只删文件或空目录）。' },
        },
        required: ['connectionId', 'path'],
      },
      output: { schema: { type: 'object' }, render },
      timeoutMs: 60 * 1000,
      isConcurrencySafe: () => false,
      async execute(args, exec) {
        const session = await manager.sftp(args?.connectionId, owner(exec))
        return remove(session, args?.path, { recursive: !!args?.recursive })
      },
    },
    {
      name: 'ssh_sftp_rename',
      description: '重命名或移动远程文件/目录。overwrite=true 时若目标已存在会先删除目标（不可恢复），默认不覆盖。',
      parameters: {
        type: 'object',
        properties: {
          connectionId: { type: 'string', description: 'ssh_connect 返回的连接 ID。' },
          oldPath: { type: 'string', description: '原路径。' },
          newPath: { type: 'string', description: '目标路径。' },
          overwrite: { type: 'boolean', description: '目标存在时是否先删除再重命名，默认 false。' },
        },
        required: ['connectionId', 'oldPath', 'newPath'],
      },
      output: { schema: { type: 'object' }, render },
      timeoutMs: 30 * 1000,
      isConcurrencySafe: () => false,
      async execute(args, exec) {
        const session = await manager.sftp(args?.connectionId, owner(exec))
        return rename(session, args?.oldPath, args?.newPath, { overwrite: !!args?.overwrite })
      },
    },
    {
      name: 'ssh_sftp_stat',
      description: '查看远程文件或目录的元信息：类型、大小、权限、属主属组、访问/修改时间。',
      parameters: {
        type: 'object',
        properties: {
          connectionId: { type: 'string', description: 'ssh_connect 返回的连接 ID。' },
          path: { type: 'string', description: '远程路径。' },
        },
        required: ['connectionId', 'path'],
      },
      output: { schema: { type: 'object' }, render },
      timeoutMs: 30 * 1000,
      async execute(args, exec) {
        const session = await manager.sftp(args?.connectionId, owner(exec))
        return stat(session, args?.path)
      },
    },
    {
      name: 'ssh_sftp_chmod',
      description: '修改远程文件/目录的权限位（chmod）。mode 为八进制数值，例如 493 表示 0755、420 表示 0644。',
      parameters: {
        type: 'object',
        properties: {
          connectionId: { type: 'string', description: 'ssh_connect 返回的连接 ID。' },
          path: { type: 'string', description: '远程路径。' },
          mode: { type: 'integer', description: '权限位，十进制表示的八进制数，例如 493=0755、420=0644。', minimum: 0, maximum: 4095 },
        },
        required: ['connectionId', 'path', 'mode'],
      },
      output: { schema: { type: 'object' }, render },
      timeoutMs: 30 * 1000,
      isConcurrencySafe: () => false,
      async execute(args, exec) {
        const session = await manager.sftp(args?.connectionId, owner(exec))
        return chmod(session, args?.path, args?.mode)
      },
    },
    {
      name: 'ssh_sftp_chown',
      description: '修改远程文件/目录的属主与属组（chown，可能需要 sudo 权限）。uid/gid 传 -1 表示该项不变。',
      parameters: {
        type: 'object',
        properties: {
          connectionId: { type: 'string', description: 'ssh_connect 返回的连接 ID。' },
          path: { type: 'string', description: '远程路径。' },
          uid: { type: 'integer', description: '新的属主 UID，-1 表示不变。', minimum: -1 },
          gid: { type: 'integer', description: '新的属组 GID，-1 表示不变。', minimum: -1 },
        },
        required: ['connectionId', 'path'],
      },
      output: { schema: { type: 'object' }, render },
      timeoutMs: 30 * 1000,
      isConcurrencySafe: () => false,
      async execute(args, exec) {
        const session = await manager.sftp(args?.connectionId, owner(exec))
        return chown(session, args?.path, args?.uid, args?.gid)
      },
    },
    {
      name: 'ssh_sftp_symlink',
      description: '在远程创建符号链接，linkPath 指向 targetPath。',
      parameters: {
        type: 'object',
        properties: {
          connectionId: { type: 'string', description: 'ssh_connect 返回的连接 ID。' },
          targetPath: { type: 'string', description: '链接指向的目标路径。' },
          linkPath: { type: 'string', description: '要创建的链接路径。' },
        },
        required: ['connectionId', 'targetPath', 'linkPath'],
      },
      output: { schema: { type: 'object' }, render },
      timeoutMs: 30 * 1000,
      isConcurrencySafe: () => false,
      async execute(args, exec) {
        const session = await manager.sftp(args?.connectionId, owner(exec))
        return symlink(session, args?.targetPath, args?.linkPath)
      },
    },
    {
      name: 'ssh_sftp_readlink',
      description: '读取远程符号链接指向的目标路径。',
      parameters: {
        type: 'object',
        properties: {
          connectionId: { type: 'string', description: 'ssh_connect 返回的连接 ID。' },
          path: { type: 'string', description: '符号链接路径。' },
        },
        required: ['connectionId', 'path'],
      },
      output: { schema: { type: 'object' }, render },
      timeoutMs: 30 * 1000,
      async execute(args, exec) {
        const session = await manager.sftp(args?.connectionId, owner(exec))
        return readlink(session, args?.path)
      },
    },
    {
      name: 'ssh_renew',
      description: '延长一条连接的有效时长，从调用时刻重新计时。',
      parameters: {
        type: 'object',
        properties: {
          connectionId: { type: 'string', description: '要续期的连接 ID。' },
          ttl: { type: 'string', description: '新的有效时长，例如 1h、6h、1d。' },
        },
        required: ['connectionId', 'ttl'],
      },
      output: { schema: { type: 'object' }, render },
      async execute(args, exec) {
        const entry = await manager.renew(args?.connectionId, owner(exec), args?.ttl)
        return { connectionId: entry.id, ttlMs: entry.ttlMs, expiresAt: toIso(entry.expiresAt) }
      },
    },
    {
      name: 'ssh_connections',
      description: '列出当前会话的 SSH 连接、各自档案、到期时间和剩余毫秒数。无参数。',
      parameters: { type: 'object', properties: {} },
      output: { schema: { type: 'object' }, render },
      async execute(_args, exec) {
        return { connections: manager.list(owner(exec)) }
      },
    },
    {
      name: 'ssh_disconnect',
      description: '关闭一条 SSH 连接并释放其 SFTP 会话。',
      parameters: {
        type: 'object',
        properties: { connectionId: { type: 'string', description: '要关闭的连接 ID。' } },
        required: ['connectionId'],
      },
      output: { schema: { type: 'object' }, render },
      async execute(args, exec) {
        manager.get(args?.connectionId, owner(exec))
        return { connectionId: args.connectionId, closed: manager.disconnect(args.connectionId) }
      },
    },
    {
      name: 'ssh_set_credential',
      description: '为服务器档案写入登录信息，存进 DSH 凭据服务。注意：本工具的参数会留在会话记录中；更推荐用 privateKeyPath 指向本机已有的私钥文件。',
      parameters: {
        type: 'object',
        properties: {
          profile: { type: 'string', description: '服务器档案别名。' },
          password: { type: 'string', description: '登录密码（与 privateKey 二选一）。' },
          privateKeyPath: { type: 'string', description: '本机私钥文件路径（推荐，路径本身不含密钥内容）。' },
          passphrase: { type: 'string', description: '私钥口令，可选。' },
        },
        required: ['profile'],
      },
      output: { schema: { type: 'object' }, render },
      async execute(args, exec) {
        const alias = typeof args?.profile === 'string' ? args.profile.trim() : ''
        requireProfile(alias)
        const payload = {}
        if (typeof args.password === 'string' && args.password) payload.password = args.password
        if (typeof args.privateKeyPath === 'string' && args.privateKeyPath) payload.privateKeyPath = args.privateKeyPath
        if (typeof args.passphrase === 'string' && args.passphrase) payload.passphrase = args.passphrase
        if (!payload.password && !payload.privateKeyPath) throw new Error('请提供 password 或 privateKeyPath 之一')
        await writeCredential(credentials, alias, payload)
        return { profile: alias, configured: true }
      },
    },
    {
      name: 'ssh_delete_credential',
      description: '删除某个服务器档案已保存的登录凭据。此操作不可逆。',
      parameters: {
        type: 'object',
        properties: { profile: { type: 'string', description: '服务器档案别名。' } },
        required: ['profile'],
      },
      output: { schema: { type: 'object' }, render },
      async execute(args, exec) {
        const alias = typeof args?.profile === 'string' ? args.profile.trim() : ''
        requireProfile(alias)
        await deleteCredential(credentials, alias)
        return { profile: alias, deleted: true }
      },
    },
    {
      name: 'ssh_list_credentials',
      description: '列出已配置登录凭据的服务器档案别名（不返回任何密码或私钥内容）。无参数。',
      parameters: { type: 'object', properties: {} },
      output: { schema: { type: 'object' }, render },
      async execute(_args, exec) {
        const aliases = await listCredentialAliases(credentials, Object.keys(getProfiles()))
        return { profiles: aliases }
      },
    },
    {
      name: 'ssh_hostkey',
      description: '管理某档案的 SSH 主机密钥指纹（防止中间人）。首次连接不会自动信任，会记下待确认指纹并拒绝连接；需从服务器带外核对后确认。action=show 查看已记录/待确认指纹与固定指纹；action=confirm 填入核对过的指纹以确认（须与待确认值一致）；action=clear 清除记录以便重新确认（服务器密钥合法更换后用）。要固定指纹请在配置卡或 YAML 里填 hostKey 字段。',
      parameters: {
        type: 'object',
        properties: {
          profile: { type: 'string', description: '服务器档案别名。' },
          action: { type: 'string', enum: ['show', 'confirm', 'clear'], description: '操作：show 查看、confirm 确认、clear 清除。默认 show。' },
          fingerprint: { type: 'string', description: 'action=confirm 时必填：从服务器 ssh-keygen -lf 核对得到的指纹，须与待确认值一致。' },
        },
        required: ['profile'],
      },
      output: { schema: { type: 'object' }, render },
      isConcurrencySafe: () => false,
      async execute(args, exec) {
        const alias = typeof args?.profile === 'string' ? args.profile.trim() : ''
        const profile = requireProfile(alias)
        const action = typeof args?.action === 'string' ? args.action : 'show'
        if (action === 'show') {
          const known = await readKnownHostKey(credentials, profile.alias)
          const pending = await readPendingHostKey(credentials, profile.alias)
          const pinned = profile.hostKey || profile.pinnedFingerprint
          return {
            profile: alias,
            recorded: known ? normalizeFingerprint(known.fingerprint) : null,
            pending: pending ? normalizeFingerprint(pending.fingerprint) : null,
            pinned: pinned ? normalizeFingerprint(pinned) : null,
            mode: pinned ? 'pinned' : (known ? 'known' : (pending ? 'pending' : 'unrecorded')),
          }
        }
        if (action === 'confirm') {
          const supplied = typeof args?.fingerprint === 'string' ? args.fingerprint.trim() : ''
          if (!supplied) throw new Error('action=confirm 时请提供 fingerprint（从服务器核对得到的指纹）')
          const result = await confirmHostKey(credentials, profile.alias, supplied)
          return { profile: alias, confirmed: true, ...result, hint: '主机密钥已确认并记住，现在可以连接。' }
        }
        if (action === 'clear') {
          const removed = await deleteKnownHostKey(credentials, profile.alias)
          return { profile: alias, cleared: removed, hint: '下次连接将重新要求带外确认该主机密钥。' }
        }
        throw new Error(`未知 action：${action}`)
      },
    },
    {
      name: 'ssh_export_backup',
      description: '把当前配置（默认时限 + 服务器档案）和已保存的登录凭据导出为加密备份包。明文凭据只在 Host 侧读取并用密码加密，绝不进入会话记录。可用 path 直接写到会话工作区的文件，或不给 path 只返回备份文本。',
      parameters: {
        type: 'object',
        properties: {
          password: { type: 'string', description: '备份密码（至少 6 个字符），用于加密凭据。请妥善保存，导入时必须用它解密。' },
          path: { type: 'string', description: '可选：把备份写到会话工作区内的相对路径，例如 dsh-ssh-backup.json；不填则只在返回值里给出备份文本。' },
        },
        required: ['password'],
      },
      output: { schema: { type: 'object' }, render },
      timeoutMs: 30 * 1000,
      isConcurrencySafe: () => false,
      async execute(args, exec) {
        if (!backupService) throw new Error('备份服务不可用')
        const password = args?.password
        if (typeof password !== 'string' || password.length < 6) throw new Error('备份密码至少 6 个字符')
        const text = await backupService.exportBackup(password)
        const info = backupService.previewBackup(text, password)
        if (typeof args?.path === 'string' && args.path.trim()) {
          const target = await localPath(exec, args.path)
          await fsWriteFile(target, text, 'utf8')
          return {
            saved: true,
            path: target,
            profileCount: info.profileCount,
            hasCredentials: info.hasCredentials,
            credentialCount: info.credentialAliases.length,
          }
        }
        return { saved: false, backup: text, profileCount: info.profileCount, hasCredentials: info.hasCredentials }
      },
    },
    {
      name: 'ssh_import_backup',
      description: '从备份文本或工作区内的备份文件导入配置和凭据。同名档案与凭据以备份为准覆盖，新增的追加，本机多出的保留。需要备份密码才能解密凭据。',
      parameters: {
        type: 'object',
        properties: {
          backup: { type: 'string', description: '备份包的 JSON 文本（与 path 二选一）。' },
          path: { type: 'string', description: '工作区内备份文件的相对路径（与 backup 二选一）。' },
          password: { type: 'string', description: '备份密码；若备份含加密凭据则必填。' },
          previewOnly: { type: 'boolean', description: '为 true 时只解析并校验备份、返回摘要，不写入任何配置或凭据。' },
        },
        required: [],
      },
      output: { schema: { type: 'object' }, render },
      timeoutMs: 30 * 1000,
      isConcurrencySafe: () => false,
      async execute(args, exec) {
        if (!backupService) throw new Error('备份服务不可用')
        let text = typeof args?.backup === 'string' ? args.backup : ''
        if (!text && typeof args?.path === 'string' && args.path.trim()) {
          const target = await localPath(exec, args.path)
          text = await fsReadFile(target, 'utf8')
        }
        if (!text.trim()) throw new Error('请提供 backup 文本或 path 路径之一')
        const password = typeof args?.password === 'string' ? args.password : undefined
        if (args?.previewOnly === true) {
          return { preview: true, ...backupService.previewBackup(text, password) }
        }
        return backupService.importBackup(text, password)
      },
    },
  ]

  // 给 SFTP 写操作统一包一层审计（只读的 list/read/stat/readlink 不记）。
  // 集中包装避免在每个工具里重复样板；失败也记一条，便于追溯误操作。
  const SFTP_WRITE = [
    'ssh_sftp_upload', 'ssh_sftp_download', 'ssh_sftp_upload_dir', 'ssh_sftp_download_dir',
    'ssh_sftp_write', 'ssh_sftp_mkdir',
    'ssh_sftp_remove', 'ssh_sftp_rename', 'ssh_sftp_chmod', 'ssh_sftp_chown',
    'ssh_sftp_symlink',
  ]
  for (const tool of tools) {
    if (!SFTP_WRITE.includes(tool.name)) continue
    const original = tool.execute
    tool.execute = async (args, exec) => {
      let entry = null
      try { entry = manager.get(args?.connectionId, owner(exec)) } catch { /* 原逻辑会给出正式报错 */ }
      const detail = { ...connInfo(entry) }
      for (const key of ['remotePath', 'path', 'oldPath', 'newPath', 'localPath', 'linkPath', 'targetPath']) {
        if (typeof args?.[key] === 'string') detail[key] = redact(args[key])
      }
      if (typeof args?.content === 'string') detail.bytes = Buffer.byteLength(args.content, 'utf8')
      if (args?.mode !== undefined) detail.mode = args.mode
      if (args?.recursive !== undefined) detail.recursive = !!args.recursive
      const event = 'sftp-' + tool.name.slice('ssh_sftp_'.length)
      try {
        const result = await original(args, exec)
        auditEvent(exec, event, detail)
        return result
      } catch (error) {
        auditEvent(exec, 'sftp-error', { ...detail, tool: tool.name, error: redact(error?.message || String(error)) })
        throw error
      }
    }
  }

  return tools
}
