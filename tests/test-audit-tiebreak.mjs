// 回归：审计日志排序在同 ts（同毫秒批量写）时必须按写入先后兜底，后写的排前面。
import assert from 'node:assert/strict'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { mkdtemp, writeFile, mkdir } from 'node:fs/promises'
import { createAuditService } from '../lib/audit.js'

// 场景一：同一文件内、ts 完全相同 —— 后写的必须在前。
{
  const dir = await mkdtemp(join(tmpdir(), 'dshssh-tiebreak-'))
  const fixed = new Date('2026-01-01T00:00:00.000Z')
  const audit = createAuditService({ filePath: join(dir, 'audit.jsonl'), now: () => fixed })
  await audit.write({ event: 'exec', alias: 'h1', seq: 1 })
  await audit.write({ event: 'exec', alias: 'h2', seq: 2 })
  await audit.write({ event: 'exec', alias: 'h3', seq: 3 })
  const rows = await audit.read({ limit: 10 })
  assert.deepEqual(rows.map((r) => r.alias), ['h3', 'h2', 'h1'],
    'ts 相同时按写入顺序倒序，最后写的 h3 在最前')
  const one = await audit.read({ event: 'exec', limit: 1 })
  assert.equal(one[0].alias, 'h3')
}

// 场景二：ts 不同的旧逻辑不能被破坏 —— ts 大的在前。
{
  const dir = await mkdtemp(join(tmpdir(), 'dshssh-tsorder-'))
  let t = Date.parse('2026-01-01T00:00:00.000Z')
  const audit = createAuditService({ filePath: join(dir, 'audit.jsonl'), now: () => new Date(t) })
  await audit.write({ event: 'exec', alias: 'old', ts: 'x' })
  t += 1000
  await audit.write({ event: 'exec', alias: 'new', ts: 'x' })
  const rows = await audit.read({ limit: 10 })
  assert.deepEqual(rows.map((r) => r.alias), ['new', 'old'], 'ts 不同时按 ts 倒序')
}

// 场景三：跨日期文件、同 ts 边界 —— 新文件的记录优先。
{
  const dir = await mkdtemp(join(tmpdir(), 'dshssh-crossfile-'))
  await mkdir(dir, { recursive: true })
  const line = JSON.stringify({ ts: '2026-01-02T00:00:00.000Z', event: 'exec', alias: 'from-new-file' }) + '\n'
  await writeFile(join(dir, 'audit-2026-01-02.jsonl'), line, 'utf8')
  const oldLine = JSON.stringify({ ts: '2026-01-02T00:00:00.000Z', event: 'exec', alias: 'from-old-file' }) + '\n'
  await writeFile(join(dir, 'audit-2026-01-01.jsonl'), oldLine, 'utf8')
  const audit = createAuditService({ filePath: join(dir, 'audit.jsonl') })
  const rows = await audit.read({ limit: 10 })
  assert.equal(rows[0].alias, 'from-new-file', '同一 ts 时新日期文件的记录在前')
}

console.log('test-audit-tiebreak: all assertions passed')
