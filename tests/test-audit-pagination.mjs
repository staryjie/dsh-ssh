// 覆盖 lib/audit.js read() 的 offset 分页：按筛选后的有效记录跳过，
// 空行/坏行不参与计数；alias/event/agentId 与 offset 可组合。
import assert from 'node:assert/strict'
import { mkdtemp, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createAuditService } from '../lib/audit.js'

const dir = await mkdtemp(join(tmpdir(), 'dsh-ssh-audit-'))
const file = join(dir, 'audit.jsonl')
const ts = (i) => `2026-12-11T10:0${i}:00.000Z`
const rows = []
for (let i = 1; i <= 6; i++) {
  rows.push({
    ts: ts(i),
    event: i % 2 ? 'connect' : 'exec',
    alias: i <= 3 ? 'alpha' : 'beta',
    agentId: i % 2 ? 's1' : 's2',
  })
}
// 混入空行和坏行：offset 必须按有效记录算，否则页码会漂移。
await writeFile(file, '\n' + rows.map((r) => JSON.stringify(r)).join('\n') + '\nnot-json\n', 'utf8')
const audit = createAuditService({ filePath: file })

// 倒序第一页
{
  const got = await audit.read({ limit: 3 })
  assert.deepEqual(got.map((r) => r.ts), [ts(6), ts(5), ts(4)])
}

// 第二页
{
  const got = await audit.read({ limit: 3, offset: 3 })
  assert.deepEqual(got.map((r) => r.ts), [ts(3), ts(2), ts(1)])
}

// 筛选后分页：connect 事件为 i=1/3/5（倒序 ts 05、03、01），offset 1 → ts 03
{
  const got = await audit.read({ event: 'connect', limit: 1, offset: 1 })
  assert.equal(got.length, 1)
  assert.equal(got[0].ts, ts(3))
}

// alias + agentId 组合筛选
{
  const got = await audit.read({ alias: 'beta', agentId: 's2', limit: 10 })
  assert.deepEqual(got.map((r) => r.ts), [ts(6), ts(4)])
}

await rm(dir, { recursive: true, force: true })
console.log('test-audit-pagination: ok')
