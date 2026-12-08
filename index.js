// DSH Desktop SSH/SFTP 插件入口。
// 注册 Agent 工具、维护每条连接的独立时限，并在会话或插件结束时清理连接。
import path from 'node:path'
import z from '@deepseek-ai/schemastery'
import { ConnectionManager } from './lib/manager.js'
import { parseProfiles } from './lib/profiles.js'
import { createTools } from './lib/tools.js'

export const inject = ['tools', 'credentials']

// 让「插件 / 扩展」页能渲染可写配置卡：Host 只为导出带 volatile 字段的
// Config schema 的插件注册 settings namespace（namespace = patch 的 insert.id = dsh-ssh）。
// volatile 让保存后无需重挂插件即可生效。
export const Config = z.object({
  defaultTtl: z.string().default('1h').volatile(),
  profiles: z.any().default({}).volatile(),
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
  // 用 getter 实时读，GUI 保存后 Agent 下一次调用立刻用到新档案 / 新时限。
  const getProfiles = () => parseProfiles({ profiles: live(config?.profiles, {}) })
  const getDefaultTtl = () => {
    const raw = live(config?.defaultTtl, '1h')
    return typeof raw === 'string' && raw ? raw : '1h'
  }

  const manager = new ConnectionManager({ defaultTtl: getDefaultTtl })

  for (const tool of createTools({
    manager,
    getProfiles,
    getDefaultTtl,
    credentials: ctx.credentials,
    resolveLocalPath: makeLocalPathResolver(ctx),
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
    const dispose = scope.effect(() => () => manager.disconnectByAgent(agentId))
    ctx.effect(() => dispose)
  })

  // 插件卸载时关闭所有连接。
  ctx.effect(() => () => manager.dispose())
}
