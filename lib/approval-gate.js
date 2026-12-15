// Host 侧危险命令审批队列。
//
// 为什么不用 DSH 自带的 approval 服务：子会话（subagent）的策略被框架钉死为
// never（dsh-subagent/src/child-agent.ts captureDelegatedPolicyOverrides），
// ApprovalService.decide() 在分发应答者之前就因 effectivePolicy==='never' 直接
// 返回 rejected，且 profile 默认没有机器应答者，于是子会话的命令永远弹不出确认、
// 一律被拒。这条路径不受插件控制，因此改为插件自建队列：
//
//   - 工具调用命中危险关键词 → submit() 挂起，等待用户决策；
//   - Host webServer 路由暴露 list()/decide()；
//   - Client 在任意会话头部轮询 list() 并弹窗，点「允许/拒绝」走 decide()；
//   - 队列按 requestId 全局索引，任何会话（含父会话）都能放行子会话的命令。
//
// 失败关闭：超时、取消、会话销毁、未知 outcome 一律按拒绝处理，绝不默认放行。

const ALLOW = 'allowed-once'
const DENY = 'rejected'

// timeoutMs 可以是数字，也可以是函数（返回当前毫秒数）——后者让插件配置改动后
// 下一条审批立即用新超时，无需重建队列。
export function createApprovalGate({ timeoutMs = 120000 } = {}) {
  const pending = new Map() // requestId -> record
  let sequence = 0
  const timeoutValue = () => {
    const v = typeof timeoutMs === 'function' ? timeoutMs() : timeoutMs
    return Number.isFinite(v) && v > 0 ? v : 120000
  }

  function settle(id, outcome) {
    const record = pending.get(id)
    if (!record) return false
    pending.delete(id)
    clearTimeout(record.timer)
    if (record.onAbort) {
      try { record.signal.removeEventListener('abort', record.onAbort) } catch { /* noop */ }
    }
    record.resolve(outcome)
    return true
  }

  function submit({ sessionId, tool, keyword, command, target, signal } = {}) {
    const id = `appr-${++sequence}-${Date.now().toString(36)}`
    return new Promise((resolve) => {
      const record = {
        id,
        sessionId: sessionId || '',
        tool: tool || '',
        keyword: keyword || '',
        command: command || '',
        target: target || '',
        createdAt: Date.now(),
        resolve,
        timer: null,
        signal: null,
        onAbort: null,
      }
      // 提交时锁定本条超时：配置中途改动不影响已挂起项的倒计时。
      const ttl = Math.max(1, timeoutValue())
      record.expiresAt = record.createdAt + ttl
      record.timer = setTimeout(() => settle(id, DENY), ttl)
      pending.set(id, record)
      if (signal && typeof signal.addEventListener === 'function') {
        record.signal = signal
        if (signal.aborted) {
          settle(id, DENY)
          return
        }
        record.onAbort = () => settle(id, DENY)
        signal.addEventListener('abort', record.onAbort, { once: true })
      }
    })
  }

  function list() {
    const now = Date.now()
    return Array.from(pending.values()).map((record) => ({
      id: record.id,
      sessionId: record.sessionId,
      tool: record.tool,
      keyword: record.keyword,
      command: record.command,
      target: record.target,
      createdAt: record.createdAt,
      expiresAt: record.expiresAt,
      remainingMs: Math.max(0, record.expiresAt - now),
    }))
  }

  function decide(id, outcome) {
    if (outcome !== ALLOW && outcome !== DENY) return false
    return settle(id, outcome)
  }

  function cancelByAgent(sessionId) {
    if (!sessionId) return 0
    let count = 0
    for (const record of Array.from(pending.values())) {
      if (record.sessionId === sessionId && settle(record.id, DENY)) count++
    }
    return count
  }

  function dispose() {
    let count = 0
    for (const id of Array.from(pending.keys())) {
      if (settle(id, DENY)) count++
    }
    return count
  }

  return {
    submit,
    list,
    decide,
    cancelByAgent,
    dispose,
    size: () => pending.size,
  }
}

export const APPROVAL_ALLOW = ALLOW
export const APPROVAL_DENY = DENY
