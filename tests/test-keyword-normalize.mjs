// 危险关键词归一化：手机键盘的不间断/全角空格、双空格、零宽字符、大小写不再绕过判重与拦截。
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { mkdtemp } from 'node:fs/promises'
import { normalizeKeyword, normalizeKeywordList, matchesDangerousKeyword } from '../lib/keywords.js'
import { createAuditService } from '../lib/audit.js'
import { createTools } from '../lib/tools.js'

// ---------- 归一化函数 ----------
assert.equal(normalizeKeyword('rm -f'), 'rm -f')
assert.equal(normalizeKeyword('rm\u00A0-f'), 'rm -f', '不间断空格折叠')
assert.equal(normalizeKeyword('rm\u3000-f'), 'rm -f', '全角空格折叠')
assert.equal(normalizeKeyword('rm  -f'), 'rm -f', '双空格折叠')
assert.equal(normalizeKeyword('RM -F'), 'rm -f', '大小写归一')
assert.equal(normalizeKeyword('  rm -f  '), 'rm -f', '首尾去空格')
assert.equal(normalizeKeyword(null), '')
assert.equal(normalizeKeyword(undefined), '')
assert.equal(normalizeKeyword(123), '123')

// 判重列表：视觉同一条只保留一个，空值/非字符串丢弃。
assert.deepEqual(
  normalizeKeywordList(['rm -f', 'rm\u00A0-f', 'RM  -F', '', '  ', null, 42]),
  ['rm -f', '42'],
)

// 词边界匹配：关键词前后必须是非标识符字符，避免 "su" 命中 "-subject" 这类误判。
assert.equal(matchesDangerousKeyword('su - root', 'su'), true, '行首 + 空格边界命中')
assert.equal(matchesDangerousKeyword('sudo su', 'su'), true, '空格 + 行尾边界命中')
assert.equal(matchesDangerousKeyword('echo -subject', 'su'), false, '-subject 中的 su 不命中')
assert.equal(matchesDangerousKeyword('persuade', 'su'), false, '单词内部的 su 不命中')
assert.equal(matchesDangerousKeyword('barm -f', 'rm'), false, 'barm 中的 rm 不命中')
assert.equal(matchesDangerousKeyword('rm -f /tmp/x', 'rm -f'), true, '整词命中')
assert.equal(matchesDangerousKeyword('rm -f/tmp', 'rm -f'), true, '斜杠是路径边界，命中（拦截从严）')
assert.equal(matchesDangerousKeyword('rm\u00A0-f /tmp/x', 'rm -f'), true, '变体空格仍命中')

// ---------- 工具层：归一化后的关键词能命中带变体空格的命令 ----------
function execClient() {
  return {
    exec(command, cb) {
      const stream = new EventEmitter()
      stream.stderr = new EventEmitter()
      stream.destroy = () => {}
      cb(null, stream)
      process.nextTick(() => {
        stream.emit('data', Buffer.from('OK'))
        stream.emit('close', 0)
      })
    },
    on() {}, off() {}, end() {},
  }
}
const entry = {
  id: 'c1', alias: 'h1', host: '10.0.0.1', port: 22, username: 'root',
  client: execClient(), streams: new Set(),
}
const manager = {
  get: () => entry,
  async connect() { return entry },
  async sftp() { return {} },
  counts: () => ({}),
}
const profiles = { h1: { alias: 'h1', host: '10.0.0.1', port: 22, username: 'root', auth: 'password' } }

async function expectPrompt(command, keywords) {
  const dir = await mkdtemp(join(tmpdir(), 'dshssh-kw-'))
  const audit = createAuditService({ filePath: join(dir, 'audit.jsonl') })
  const calls = []
  const tools = createTools({
    manager,
    getProfiles: () => profiles,
    getDefaultTtl: () => '1h',
    credentials: {},
    audit,
    approvalGate: { submit: async (req) => { calls.push(req); return 'allowed-once' } },
    // 模拟 index.js 已归一化后的关键词源
    getDangerousKeywords: () => normalizeKeywordList(keywords),
  })
  const exec = tools.find((t) => t.name === 'ssh_exec')
  const out = await exec.execute({ connectionId: 'c1', command }, { agent: { id: 's1' }, callId: 'c' })
  assert.equal(out.exitCode, 0)
  assert.equal(calls.length, 1, `命令 ${JSON.stringify(command)} 应命中关键词`)
  return calls[0]
}

async function expectNoPrompt(command, keywords) {
  const dir = await mkdtemp(join(tmpdir(), 'dshssh-kw-'))
  const audit = createAuditService({ filePath: join(dir, 'audit.jsonl') })
  const calls = []
  const tools = createTools({
    manager,
    getProfiles: () => profiles,
    getDefaultTtl: () => '1h',
    credentials: {},
    audit,
    approvalGate: { submit: async (req) => { calls.push(req); return 'allowed-once' } },
    getDangerousKeywords: () => normalizeKeywordList(keywords),
  })
  const exec = tools.find((t) => t.name === 'ssh_exec')
  const out = await exec.execute({ connectionId: 'c1', command }, { agent: { id: 's1' }, callId: 'c' })
  assert.equal(out.exitCode, 0)
  assert.equal(calls.length, 0, `命令 ${JSON.stringify(command)} 不应命中关键词`)
}

// 配置里存的是普通空格，命令里用不间断空格 / 全角 / 双空格也应命中。
await expectPrompt('rm\u00A0-f /tmp/x', ['rm -f'])
await expectPrompt('rm\u3000-f /tmp/x', ['rm -f'])
await expectPrompt('RM  -F /tmp/x', ['rm -f'])
// 配置里存的是不间断空格（手机键盘写入），命令里是普通空格也应命中。
await expectPrompt('rm -f /tmp/x', ['rm\u00A0-f'])

// 工具层：-subject 中的 su 不再误触发审批。
await expectNoPrompt('echo -subject', ['su'])
await expectNoPrompt('python3 -c "import subprocess"', ['su'])

console.log('keyword normalization + word boundary: all assertions passed')
