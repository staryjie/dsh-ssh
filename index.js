// DSH Desktop SSH/SFTP 插件入口。
// 注册 Agent 工具、维护每条连接的独立时限，并在会话或插件结束时清理连接。
import path from 'node:path'
import z from '@deepseek-ai/schemastery'
import { ConnectionManager } from './lib/manager.js'
import { parseProfiles } from './lib/profiles.js'
import { createTools } from './lib/tools.js'
import { createBackupService } from './lib/backup-service.js'
import { registerBackupRoutes } from './lib/backup-routes.js'
import { registerConnectionRoutes } from './lib/connection-routes.js'
import { registerAuditRoutes } from './lib/audit-routes.js'
import { createApprovalGate } from './lib/approval-gate.js'
import { registerApprovalRoutes } from './lib/approval-routes.js'
import { createRemoteAccessSection } from './lib/prompt.js'
import { createAuditService } from './lib/audit.js'
import { normalizeKeywordList } from './lib/keywords.js'

export const inject = ['tools', 'credentials']

// 让「插件 / 扩展」页能渲染可写配置卡：Host 只为导出带 volatile 字段的
// Config schema 的插件注册 settings namespace（namespace = patch 的 insert.id = dsh-ssh）。
// volatile 让保存后无需重挂插件即可生效。
export const Config = z.object({
  defaultTtl: z.string().default('1h').volatile(),
  profiles: z.any().default({}).volatile(),
  // 危险命令关键词（大小写不敏感的子串匹配），命中后弹窗让用户确认再执行。
  dangerousKeywords: z.any().default([]).volatile(),
  // 危险命令审批超时（秒）：30–600，默认 120。超时未处理一律拒绝执行。
  approvalTimeout: z.any().default(120).volatile(),
})

// Volatile 字段在 apply 的 config 里是 { get() } 包装，统一取值。
function live(value, fallback) {
  const v = value && typeof value.get === 'function' ? value.get() : value
  return v === undefined || v === null ? fallback : v
}

// 构造本机路径解析器：upload/download 的本机路径必须落在会话工作区内。
// workingDirectory 是可选服务（旧版 DSH 可能没有），缺失时回退到进程 cwd，仍做越界校验。
function makeLocalPathResolver(ctx) {
  let wd
  try {
    wd = typeof ctx.get === 'function' ? ctx.get('workingDirectory') : undefined
  } catch {
    wd = undefined
  }
  return async (exec, value) => {
    let root
    try {
      if (wd && exec?.agent) root = await wd.ensure(exec.agent, exec.signal)
      else if (wd) root = wd.defaultDirectory
    } catch (error) {
      throw new Error(`无法确定会话工作区：${error?.message || error}`)
    }
    if (!root) root = process.cwd()
    const resolved = path.isAbsolute(value) ? path.resolve(value) : path.resolve(root, value)
    const rel = path.relative(root, resolved)
    if (rel === '..' || rel.startsWith('..' + path.sep) || path.isAbsolute(rel)) {
      throw new Error(`本机路径「${value}」超出会话工作区，已拒绝`)
    }
    return resolved
  }
}

export function apply(ctx, config) {
  // 给 Agent 注入「远程主机访问优先用 ssh_* 工具」的系统提示段。
  // systemPrompt 是可选服务（旧版 DSH 可能没有），缺失时仅跳过引导，不影响工具本身。
  // section() 返回 Cordis disposer，交给 ctx.effect 在插件卸载时回收。
  const systemPrompt = typeof ctx.get === 'function' ? ctx.get('systemPrompt') : undefined
  if (systemPrompt && typeof systemPrompt.section === 'function') {
    ctx.effect(() => systemPrompt.section(createRemoteAccessSection()))
  }

  // 用 getter 实时读，GUI 保存后 Agent 下一次调用立刻用到新档案 / 新时限。
  const getProfiles = () => parseProfiles({ profiles: live(config?.profiles, {}) })
  const getDefaultTtl = () => {
    const raw = live(config?.defaultTtl, '1h')
    return typeof raw === 'string' && raw ? raw : '1h'
  }
  const getDangerousKeywords = () => normalizeKeywordList(live(config?.dangerousKeywords, []))
  // 审批超时：秒 → 毫秒，钳制到 30–600s；非数字回退 120s。getter 让配置改动即时生效。
  const getApprovalTimeoutMs = () => {
    const raw = Number(live(config?.approvalTimeout, 120))
    const sec = Number.isFinite(raw) ? Math.min(600, Math.max(30, Math.floor(raw))) : 120
    return sec * 1000
  }

  const manager = new ConnectionManager({ defaultTtl: getDefaultTtl })

  // 本机审计日志：连接、命令、SFTP 写操作跨会话留存。可用性优先，失败不阻断业务。
  const audit = createAuditService()

  // 自建危险命令审批队列：命中关键词时挂起工具调用，等用户弹窗确认。
  // 不用 DSH approval：子会话策略被钉死 never，确认永远弹不出、一律被拒。
  const approvalGate = createApprovalGate({ timeoutMs: getApprovalTimeoutMs })

  // 备份服务：把"读配置 + 读明文凭据 + 写配置 + 写凭据"集中到 Host 侧，
  // Agent 工具与 GUI（经后续注册的 Remote）共用同一实现。
  const editor = typeof ctx.get === 'function' ? ctx.get('configEditor') : undefined
  const entry = ctx.fiber?.entry
  const setConfig = async (next) => {
    if (!editor || entry === undefined) throw new Error('当前 profile 无法保存配置（configEditor 不可用）')
    await editor.edit(entry, (current) => ({
      ...current,
      defaultTtl: next.defaultTtl,
      profiles: next.profiles,
      // 备份导入只传 defaultTtl/profiles；未带此字段时保留当前规则，避免被清空。
      // 备份导入只传 defaultTtl/profiles；未带此字段时保留当前规则，避免被清空。
      dangerousKeywords: Array.isArray(next.dangerousKeywords) ? next.dangerousKeywords : getDangerousKeywords(),
      // 旧备份包不带 approvalTimeout 时保留当前值，避免被重置成 120。
      approvalTimeout: next.approvalTimeout === undefined || next.approvalTimeout === null
        ? Math.round(getApprovalTimeoutMs() / 1000)
        : (Number.isFinite(Number(next.approvalTimeout)) ? Number(next.approvalTimeout) : 120),
    }))
  }
  const backupService = createBackupService({
    credentials: ctx.credentials,
    getConfig: () => ({
      defaultTtl: getDefaultTtl(),
      profiles: live(config?.profiles, {}),
      dangerousKeywords: getDangerousKeywords(),
      approvalTimeout: getApprovalTimeoutMs() / 1000,
    }),
    setConfig,
  })

  // GUI 配置卡通过同源 webServer 路由调用备份服务（明文凭据只在 Host 流转）。
  // webServer 是可选服务，缺失时 GUI 备份不可用但不影响 Agent 工具。
  let webServer
  try {
    webServer = typeof ctx.get === 'function' ? ctx.get('webServer') : undefined
  } catch {
    webServer = undefined
  }
  registerBackupRoutes(ctx, backupService, webServer)
  // 右侧栏连接面板：同一 webServer 上注册连接列表/续期/断开路由。
  registerConnectionRoutes(ctx, manager, webServer, { credentials: ctx.credentials, getProfiles })
  // 配置卡审计日志弹窗：只读查询本机审计记录。
  registerAuditRoutes(ctx, audit, webServer)
  // 危险命令审批弹窗：查询待审批项 / 提交允许或拒绝。
  registerApprovalRoutes(ctx, approvalGate, webServer)

  for (const tool of createTools({
    manager,
    getProfiles,
    getDefaultTtl,
    credentials: ctx.credentials,
    resolveLocalPath: makeLocalPathResolver(ctx),
    backupService,
    audit,
    approvalGate,
    getDangerousKeywords,
  })) {
    ctx.effect(() => ctx.tools.register(tool))
  }

  // 每个 Agent 的连接归它自己所有：会话销毁时只断开该会话的连接。
  // 按 Harness 约定，agent.ctx 的注册要在插件自己的 effect 里也留一份清理器。
  ctx.on('agent/created', function onAgentCreated(payload) {
    const agentId = payload?.agent?.id
    if (!agentId) return
    const scope = this?.ctx ?? this
    if (!scope || typeof scope.effect !== 'function') return
    const dispose = scope.effect(() => () => {
      manager.disconnectByAgent(agentId)
      approvalGate.cancelByAgent(agentId)
    })
    ctx.effect(() => dispose)
  })

  // 插件卸载时关闭所有连接，并拒绝所有仍在等待的审批（失败关闭）。
  ctx.effect(() => () => {
    manager.dispose()
    approvalGate.dispose()
  })
}
