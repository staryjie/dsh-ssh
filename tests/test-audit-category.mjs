// 回归：审计日志类别筛选（events 数组）与单事件 event 的交集行为。
import assert from 'node:assert/strict'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { mkdtemp } from 'node:fs/promises'
import { createAuditService } from '../lib/audit.js'

const DANGER = ['danger-prompt', 'danger-approved', 'danger-blocked']
const EXEC = ['connect', 'exec', 'exec-error', 'sftp-error']

const dir = await mkdtemp(join(tmpdir(), 'dshssh-category-'))
const audit = createAuditService({ filePath: join(dir, 'audit.jsonl') })
// 按时间顺序写入 8 条：4 类执行 + 3 类危险 + 1 条不在任何类别（未知事件）。
const seed = [
  ['connect', 'c1'], ['exec', 'e1'], ['danger-prompt', 'd1'],
  ['exec-error', 'e2'], ['danger-blocked', 'd2'], ['sftp-error', 'e3'],
  ['danger-approved', 'd3'], ['logout', 'x1'],
]
for (const [event, alias] of seed) await audit.write({ event, alias })

// 类别：危险拦截只返回 3 条 danger-*
{
  const rows = await audit.read({ events: DANGER, limit: 50 })
  assert.equal(rows.length, 3)
  assert.ok(rows.every((r) => DANGER.includes(r.event)))
  assert.deepEqual(rows.map((r) => r.alias).sort(), ['d1', 'd2', 'd3'])
}
// 类别：执行日志只返回 4 条 connect/exec/exec-error/sftp-error
{
  const rows = await audit.read({ events: EXEC, limit: 50 })
  assert.equal(rows.length, 4)
  assert.ok(rows.every((r) => EXEC.includes(r.event)))
  assert.deepEqual(rows.map((r) => r.alias).sort(), ['c1', 'e1', 'e2', 'e3'])
}
// 交集：类别=危险 且 event=danger-blocked → 只剩 d2
{
  const rows = await audit.read({ events: DANGER, event: 'danger-blocked', limit: 50 })
  assert.equal(rows.length, 1)
  assert.equal(rows[0].alias, 'd2')
}
// 交集为空：类别=危险 但 event=exec → 0 条
{
  const rows = await audit.read({ events: DANGER, event: 'exec', limit: 50 })
  assert.equal(rows.length, 0)
}
// 无 events 字段：行为不变，返回全部 8 条（含未知事件）
{
  const rows = await audit.read({ limit: 50 })
  assert.equal(rows.length, 8)
}
// events 为空数组：等同于不过滤
{
  const rows = await audit.read({ events: [], limit: 50 })
  assert.equal(rows.length, 8)
}
// 分页按筛选后有效记录计算：危险类别第一页 2 条、第二页 1 条
{
  const p1 = await audit.read({ events: DANGER, limit: 2, offset: 0 })
  const p2 = await audit.read({ events: DANGER, limit: 2, offset: 2 })
  assert.equal(p1.length, 2)
  assert.equal(p2.length, 1)
  const all = await audit.read({ events: DANGER, limit: 50 })
  assert.deepEqual(p1.concat(p2).map((r) => r.alias).sort(), all.map((r) => r.alias).sort())
}

console.log('test-audit-category: ok')
