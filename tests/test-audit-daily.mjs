// 覆盖按天存储：每天一个文件、30 天过期清理、跨文件合并读取、旧 audit.jsonl 兼容。
import assert from 'node:assert/strict'
import { mkdtemp, writeFile, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, basename } from 'node:path'
import { createAuditService } from '../lib/audit.js'

const dir = await mkdtemp(join(tmpdir(), 'dshssh-daily-'))

// 固定时钟：2026-12-11，便于断言日期文件名与过期边界。
const NOW = new Date('2026-12-11T12:00:00Z')
const base = join(dir, 'audit.jsonl')
const audit = createAuditService({ filePath: base, retentionDays: 4, now: () => NOW })

await audit.write({ event: 'connect', alias: 'h1', agentId: 's1' })
await audit.write({ event: 'exec', alias: 'h1', agentId: 's1', command: 'id' })

// 写入落在当天文件；getFilePath 也指向当天文件。
assert.equal(basename(audit.getFilePath()), 'audit-2026-12-11.jsonl')
const names = await readdir(dir)
assert.deepEqual(names, ['audit-2026-12-11.jsonl'])

// 造 3 天前（边界内）和 4 天前（过期）的文件，各写一条记录。
// retentionDays=4：保留今天及前 3 天（12-08~12-11），12-07 过期。
await writeFile(join(dir, 'audit-2026-12-08.jsonl'),
  JSON.stringify({ ts: '2026-12-08T10:00:00.000Z', event: 'connect', alias: 'old' }) + '\n', 'utf8')
await writeFile(join(dir, 'audit-2026-12-07.jsonl'),
  JSON.stringify({ ts: '2026-12-07T10:00:00.000Z', event: 'connect', alias: 'expired' }) + '\n', 'utf8')
// 旧版无日期文件，读取应兼容，不参与清理。
await writeFile(base,
  JSON.stringify({ ts: '2026-12-06T10:00:00.000Z', event: 'exec', alias: 'legacy' }) + '\n', 'utf8')

// 下一次写入触发清理：4 天前删除，3 天前保留，旧文件保留。
await audit.write({ event: 'disconnect', alias: 'h1' })
const after = await readdir(dir)
assert.ok(after.includes('audit-2026-12-08.jsonl'), '3 天前边界内应保留')
assert.ok(!after.includes('audit-2026-12-07.jsonl'), '4 天前应清理')
assert.ok(after.includes('audit.jsonl'), '旧文件不清理')

// 跨文件合并读取：全局按 ts 倒序，旧文件也读到。
const all = await audit.read({ limit: 100 })
assert.deepEqual(all.map((r) => r.ts), [
  '2026-12-11T12:00:00.000Z',
  '2026-12-11T12:00:00.000Z',
  '2026-12-11T12:00:00.000Z',
  '2026-12-08T10:00:00.000Z',
  '2026-12-06T10:00:00.000Z',
])
assert.ok(all.some((r) => r.alias === 'legacy'), '旧文件记录可读')

// 分页与筛选跨文件生效。
const page = await audit.read({ limit: 2, offset: 2 })
assert.deepEqual(page.map((r) => r.ts), ['2026-12-11T12:00:00.000Z', '2026-12-08T10:00:00.000Z'])
const one = await audit.read({ alias: 'legacy' })
assert.equal(one.length, 1)

await rm(dir, { recursive: true, force: true })
console.log('test-audit-daily: ok')
