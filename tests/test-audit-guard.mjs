// 覆盖本机审计日志与危险命令拦截：全部用替身，不发真实网络请求、不依赖 approval 服务。
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { mkdtemp, readFile } from 'node:fs/promises'
import { redact, createAuditService } from '../lib/audit.js'
import { createTools } from '../lib/tools.js'

// ---------- 脱敏 ----------
assert.equal(redact('password=hunter2'), 'password=***')
assert.equal(redact('token: abc123'), 'token: ***')
assert.equal(redact('--password hunter2'), '--password ***')
assert.equal(redact('Bearer abc.def'), 'Bearer ***')
const pem = '-----BEGIN RSA PRIVATE KEY-----\nabc\n-----END RSA PRIVATE KEY-----'
assert.ok(!redact(pem).includes('abc'))
assert.ok(redact(pem).includes('[REDACTED PRIVATE KEY]'))

// ---------- JSONL 落盘与查询（倒序） ----------
{
  const dir = await mkdtemp(join(tmpdir(), 'dshssh-audit-'))
  const audit = createAuditService({ filePath: join(dir, 'audit.jsonl') })
  await audit.write({ event: 'connect', agentId: 's1', alias: 'h1' })
  await audit.write({ event: 'exec', agentId: 's2', alias: 'h1', command: 'id' })
  await audit.write({ event: 'exec', agentId: 's1', alias: 'h2', command: 'uptime' })
  const all = await audit.read({ limit: 10 })
  assert.equal(all.length, 3)
  assert.equal(all[0].event, 'exec', 'read 默认倒序，最新一条在前')
  const s1 = await audit.read({ agentId: 's1', limit: 10 })
  assert.equal(s1.length, 2)
  assert.ok(s1.every((r) => r.agentId === 's1'))
  const one = await audit.read({ event: 'exec', limit: 1 })
  assert.equal(one.length, 1)
  assert.equal(one[0].alias, 'h2')
  const text = await readFile(audit.getFilePath(), 'utf8')
  assert.equal(text.trim().split('\n').length, 3)
}

// ---------- 工具层替身 ----------
function execClient(stdout = 'OK') {
  return {
    exec(command, cb) {
      const stream = new EventEmitter()
      stream.stderr = new EventEmitter()
      stream.destroy = () => {}
      cb(null, stream)
      process.nextTick(() => {
        stream.emit('data', Buffer.from(stdout))
        stream.emit('close', 0)
      })
    },
    on() {}, off() {}, end() {},
  }
}
const profiles = {
  h1: { alias: 'h1', host: '10.0.0.1', port: 22, username: 'root', auth: 'password' },
}
function makeAudit() {
  const rows = []
  return { rows, write: (e) => { rows.push(e); return Promise.resolve() } }
}
function setup({ keywords = [], approvalGate, audit = makeAudit(), sftp, client } = {}) {
  let getCalls = 0, connectCalls = 0
  const entry = {
    id: 'c1', alias: 'h1', host: '10.0.0.1', port: 22, username: 'root',
    client: client || execClient(), streams: new Set(),
  }
  const manager = {
    get() { getCalls++; return entry },
    async connect() { connectCalls++; return entry },
    async sftp() { return sftp || { fastPut(l, r, cb) { cb(null) } } },
    counts: () => ({ getCalls, connectCalls }),
  }
  const tools = createTools({
    manager,
    getProfiles: () => profiles,
    getDefaultTtl: () => '1h',
    credentials: {},
    audit,
    approvalGate,
    getDangerousKeywords: () => keywords,
  })
  return {
    audit,
    manager,
    find(name) {
      const tool = tools.find((t) => t.name === name)
      assert.ok(tool, name)
      return tool
    },
  }
}
const execCtx = { agent: { id: 's1' }, signal: undefined, callId: 'call-1' }

// 无关键词：直接执行，写 exec 审计，不弹窗；命令里的敏感值已脱敏。
{
  const { audit, find } = setup({
    approvalGate: { submit: async () => { throw new Error('不应弹窗') } },
  })
  const out = await find('ssh_exec').execute(
    { connectionId: 'c1', command: 'echo password=hunter2' }, execCtx)
  assert.equal(out.exitCode, 0)
  const exec = audit.rows.find((r) => r.event === 'exec')
  assert.ok(exec)
  assert.ok(!exec.command.includes('hunter2'))
}

// 命中关键词 + 用户允许：弹窗一次，写 prompt/approved/exec；大小写不敏感。
{
  const audit = makeAudit()
  const calls = []
  const { find } = setup({
    audit,
    approvalGate: { submit: async (req) => { calls.push(req); return 'allowed-once' } },
    keywords: ['rm -rf', 'shutdown'],
  })
  const out = await find('ssh_exec').execute({ connectionId: 'c1', command: 'RM -RF /tmp/x' }, execCtx)
  assert.equal(out.exitCode, 0)
  assert.equal(calls.length, 1)
  assert.equal(calls[0].tool, 'ssh_exec')
  assert.ok(calls[0].keyword.includes('rm -rf'))
  assert.deepEqual(audit.rows.map((r) => r.event), ['danger-prompt', 'danger-approved', 'exec'])
}

// 命中关键词 + 用户拒绝：不执行命令，写 prompt/blocked。
{
  const audit = makeAudit()
  const { find, manager } = setup({
    audit,
    approvalGate: { submit: async () => 'rejected' },
    keywords: ['shutdown'],
  })
  await assert.rejects(
    find('ssh_exec').execute({ connectionId: 'c1', command: 'shutdown -h now' }, execCtx),
    /用户未允许/,
  )
  assert.deepEqual(audit.rows.map((r) => r.event), ['danger-prompt', 'danger-blocked'])
  assert.equal(manager.counts().getCalls, 1, 'get 在 guard 前调用，但 exec 未执行')
}

// approvalGate 缺失：fail-closed。
{
  const audit = makeAudit()
  const { find } = setup({ audit, approvalGate: undefined, keywords: ['rm -rf'] })
  await assert.rejects(
    find('ssh_exec').execute({ connectionId: 'c1', command: 'rm -rf /' }, execCtx),
    /无法请求用户确认/,
  )
  assert.equal(audit.rows.at(-1).reason, 'approval-unavailable')
}

// approvalGate.submit 抛错：fail-closed。
{
  const audit = makeAudit()
  const { find } = setup({
    audit,
    approvalGate: { submit: async () => { throw new Error('no open turn') } },
    keywords: ['rm -rf'],
  })
  await assert.rejects(
    find('ssh_exec').execute({ connectionId: 'c1', command: 'rm -rf /' }, execCtx),
    /确认请求失败/,
  )
  assert.equal(audit.rows.at(-1).reason, 'approval-error')
}

// 批量执行同样走拦截：拒绝时一台都不建连。
{
  const audit = makeAudit()
  let asked = 0
  const { find, manager } = setup({
    audit,
    approvalGate: { submit: async () => { asked++; return 'rejected' } },
    keywords: ['mkfs'],
  })
  await assert.rejects(
    find('ssh_batch_exec').execute(
      { profiles: ['h1'], command: 'mkfs.ext4 /dev/sda1' }, execCtx),
    /用户未允许/,
  )
  assert.equal(asked, 1)
  assert.equal(manager.counts().connectCalls, 0, '被拒绝时没有建立任何连接')
}

// SFTP 写操作审计，路径脱敏；只读操作不记审计。
{
  const audit = makeAudit()
  const { find } = setup({ audit })
  await find('ssh_sftp_upload').execute(
    { connectionId: 'c1', localPath: 'a.txt', remotePath: '/tmp/password=secret.txt' }, execCtx)
  const up = audit.rows.find((r) => r.event === 'sftp-upload')
  assert.ok(up)
  assert.equal(up.alias, 'h1')
  assert.ok(!up.remotePath.includes('secret'))
  assert.equal(audit.rows.some((r) => r.event === 'sftp-list'), false)
}

// 失败的 SFTP 写也记一条 sftp-error。
{
  const audit = makeAudit()
  const { find } = setup({
    audit,
    sftp: { fastPut(l, r, cb) { cb(new Error('permission denied')) } },
  })
  await assert.rejects(
    find('ssh_sftp_upload').execute(
      { connectionId: 'c1', localPath: 'a', remotePath: '/root/x' }, execCtx),
  )
  assert.equal(audit.rows.at(-1).event, 'sftp-error')
}

console.log('test-audit-guard: all assertions passed')
