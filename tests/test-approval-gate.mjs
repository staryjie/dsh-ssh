// 审批队列专项测试：允许/拒绝/超时/取消/失败关闭/并发隔离，全部用短超时，不发真实请求。
import assert from 'node:assert/strict'
import {
  createApprovalGate, APPROVAL_ALLOW, APPROVAL_DENY,
} from '../lib/approval-gate.js'

// ---- 1. submit 挂起 → list 可见 → decide(allow) resolve 并出队 ----
{
  const gate = createApprovalGate({ timeoutMs: 5000 })
  const p = gate.submit({
    sessionId: 's1', tool: 'ssh_exec', keyword: 'rm -rf', command: 'rm -rf /tmp/x',
    target: 'h1',
  })
  assert.equal(gate.size(), 1)
  const listed = gate.list()
  assert.equal(listed.length, 1)
  assert.equal(listed[0].sessionId, 's1')
  assert.equal(listed[0].keyword, 'rm -rf')
  assert.equal(listed[0].command, 'rm -rf /tmp/x')
  assert.ok(listed[0].id.startsWith('appr-'))
  assert.ok(listed[0].expiresAt > listed[0].createdAt)
  assert.ok(listed[0].remainingMs > 0 && listed[0].remainingMs <= 5000)
  assert.equal(gate.decide(listed[0].id, APPROVAL_ALLOW), true)
  assert.equal(await p, APPROVAL_ALLOW)
  assert.equal(gate.size(), 0, '决策后出队')
  assert.equal(gate.list().length, 0)
}

// ---- 2. decide(deny) resolve 拒绝 ----
{
  const gate = createApprovalGate({ timeoutMs: 5000 })
  const p = gate.submit({ sessionId: 's1', command: 'shutdown' })
  const id = gate.list()[0].id
  assert.equal(gate.decide(id, APPROVAL_DENY), true)
  assert.equal(await p, APPROVAL_DENY)
  assert.equal(gate.size(), 0)
}

// ---- 3. 未知 outcome / 未知 id：false，不影响挂起项 ----
{
  const gate = createApprovalGate({ timeoutMs: 5000 })
  const p = gate.submit({ sessionId: 's1', command: 'mkfs' })
  const id = gate.list()[0].id
  assert.equal(gate.decide(id, 'allow-forever'), false, '未知 outcome 拒绝写入')
  assert.equal(gate.decide('not-exist', APPROVAL_ALLOW), false)
  assert.equal(gate.size(), 1, '挂起项仍在')
  gate.decide(id, APPROVAL_DENY)
  assert.equal(await p, APPROVAL_DENY)
}

// ---- 4. 超时自动失败关闭 ----
{
  const gate = createApprovalGate({ timeoutMs: 30 })
  const p = gate.submit({ sessionId: 's1', command: 'rm -rf /' })
  assert.equal(await p, APPROVAL_DENY, '超时一律拒绝')
  assert.equal(gate.size(), 0)
}

// ---- 5. 已 abort 的 signal：立即失败关闭（曾因 pending.set 顺序错误导致永久挂起）----
{
  const gate = createApprovalGate({ timeoutMs: 5000 })
  const ctrl = new AbortController()
  ctrl.abort()
  const p = gate.submit({ sessionId: 's1', command: 'rm -rf /', signal: ctrl.signal })
  const outcome = await Promise.race([
    p,
    new Promise((resolve) => setTimeout(() => resolve('TIMEOUT'), 300)),
  ])
  assert.equal(outcome, APPROVAL_DENY, '已 abort 的 signal 必须立即拒绝，不能挂起')
  assert.equal(gate.size(), 0)
}

// ---- 6. 提交后 abort：中途取消也失败关闭 ----
{
  const gate = createApprovalGate({ timeoutMs: 5000 })
  const ctrl = new AbortController()
  const p = gate.submit({ sessionId: 's1', command: 'rm -rf /', signal: ctrl.signal })
  assert.equal(gate.size(), 1)
  ctrl.abort()
  assert.equal(await p, APPROVAL_DENY)
  assert.equal(gate.size(), 0)
}

// ---- 7. cancelByAgent 只取消指定会话 ----
{
  const gate = createApprovalGate({ timeoutMs: 5000 })
  const p1 = gate.submit({ sessionId: 's1', command: 'a' })
  const p2 = gate.submit({ sessionId: 's2', command: 'b' })
  assert.equal(gate.size(), 2)
  assert.equal(gate.cancelByAgent('s1'), 1)
  assert.equal(gate.size(), 1)
  assert.equal(gate.list()[0].sessionId, 's2')
  gate.decide(gate.list()[0].id, APPROVAL_ALLOW)
  assert.equal(await p1, APPROVAL_DENY)
  assert.equal(await p2, APPROVAL_ALLOW)
  assert.equal(gate.cancelByAgent(''), 0)
}

// ---- 8. dispose 拒绝所有挂起项 ----
{
  const gate = createApprovalGate({ timeoutMs: 5000 })
  const ps = [
    gate.submit({ sessionId: 's1', command: 'a' }),
    gate.submit({ sessionId: 's2', command: 'b' }),
  ]
  assert.equal(gate.dispose(), 2)
  assert.equal(gate.size(), 0)
  const outcomes = await Promise.all(ps)
  assert.deepEqual(outcomes, [APPROVAL_DENY, APPROVAL_DENY])
  assert.equal(gate.dispose(), 0, '重复 dispose 幂等')
}

// ---- 9. 多并发项 id 唯一、彼此隔离 ----
{
  const gate = createApprovalGate({ timeoutMs: 5000 })
  for (let i = 0; i < 5; i++) gate.submit({ sessionId: `s${i}`, command: `c${i}` })
  const ids = gate.list().map((x) => x.id)
  assert.equal(ids.length, 5)
  assert.equal(new Set(ids).size, 5, 'id 必须唯一')
}

// ---- 10. 重复 decide 同一 id：第二次 false（已出队）----
{
  const gate = createApprovalGate({ timeoutMs: 5000 })
  const p = gate.submit({ sessionId: 's1', command: 'a' })
  const id = gate.list()[0].id
  assert.equal(gate.decide(id, APPROVAL_ALLOW), true)
  assert.equal(gate.decide(id, APPROVAL_ALLOW), false)
  assert.equal(await p, APPROVAL_ALLOW)
}

// ---- 11. 动态超时：timeoutMs 为函数，配置改动后下一条用新值 ----
{
  let configuredMs = 5000
  const gate = createApprovalGate({ timeoutMs: () => configuredMs })
  const p1 = gate.submit({ sessionId: 's1', command: 'a' })
  assert.equal(gate.list()[0].expiresAt - gate.list()[0].createdAt, 5000)
  configuredMs = 9000
  const p2 = gate.submit({ sessionId: 's1', command: 'b' })
  const rows = gate.list()
  assert.equal(rows.find((r) => r.command === 'a').expiresAt - rows.find((r) => r.command === 'a').createdAt, 5000,
    '已挂起项锁定提交时超时')
  assert.equal(rows.find((r) => r.command === 'b').expiresAt - rows.find((r) => r.command === 'b').createdAt, 9000,
    '新项用配置改动后的超时')
  gate.decide(rows.find((r) => r.command === 'a').id, APPROVAL_DENY)
  gate.decide(rows.find((r) => r.command === 'b').id, APPROVAL_DENY)
  await Promise.all([p1, p2])
}

// ---- 12. 非法 timeoutMs（0/负/NaN）回退 120s ----
{
  const gate = createApprovalGate({ timeoutMs: () => NaN })
  const p = gate.submit({ sessionId: 's1', command: 'a' })
  assert.equal(gate.list()[0].expiresAt - gate.list()[0].createdAt, 120000)
  gate.decide(gate.list()[0].id, APPROVAL_DENY)
  await p
}

console.log('approval gate: all assertions passed')
