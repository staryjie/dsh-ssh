// 验证 client.js 审计列表的三个纯函数：危险判定、兜底取值、极简时间。
// 实现复刻自 client.js:auditIsDanger / auditDetail / auditShortTime，
// 修改 client.js 对应逻辑时必须同步本文件（与 test-with-auto-clear.mjs 同一约定）。
import assert from 'node:assert/strict'

function auditIsDanger(event) {
  return event === 'danger-prompt' || event === 'danger-approved' || event === 'danger-blocked'
}
function auditDetail(row) {
  var keys = ['command', 'error', 'reason', 'keyword', 'tool', 'host']
  for (var i = 0; i < keys.length; i++) {
    var v = row[keys[i]]
    if (v !== undefined && v !== null && String(v) !== '') return String(v)
  }
  return ''
}
function auditShortTime(ts) {
  if (!ts) return ''
  var d = new Date(ts)
  if (isNaN(d.getTime())) return String(ts).slice(0, 16)
  var p = function (n) { return n < 10 ? '0' + n : String(n) }
  return p(d.getMonth() + 1) + '-' + p(d.getDate()) + ' ' + p(d.getHours()) + ':' + p(d.getMinutes())
}

// ---- 危险判定 ----
assert.equal(auditIsDanger('danger-prompt'), true)
assert.equal(auditIsDanger('danger-approved'), true)
assert.equal(auditIsDanger('danger-blocked'), true)
assert.equal(auditIsDanger('exec'), false)
assert.equal(auditIsDanger('sftp-error'), false)
assert.equal(auditIsDanger(''), false)

// ---- 兜底取值 ----
assert.equal(auditDetail({ command: 'rm -rf /', error: 'x' }), 'rm -rf /', '有 command 优先')
assert.equal(auditDetail({ error: 'boom' }), 'boom', '无 command 用 error')
assert.equal(auditDetail({ reason: 'timeout' }), 'timeout', '无 error 用 reason')
assert.equal(auditDetail({ keyword: 'mkfs' }), 'mkfs', '危险 prompt 用 keyword')
assert.equal(auditDetail({ tool: 'ssh_exec' }), 'ssh_exec', '再退到 tool')
assert.equal(auditDetail({ host: '10.0.0.1' }), '10.0.0.1', 'connect 用 host 兜底')
assert.equal(auditDetail({ command: '' , error: 'fallback' }), 'fallback', '空 command 跳过')
assert.equal(auditDetail({}), '', '全空返回空串，渲染显示占位符')

// ---- 极简时间 ----
assert.equal(auditShortTime(''), '')
assert.match(auditShortTime('2026-12-16T08:30:45.123Z'), /^\d{2}-\d{2} \d{2}:\d{2}$/, 'ISO 串裁成 MM-DD HH:mm')
assert.equal(auditShortTime('bad-ts'), 'bad-ts', '非法时间原样截断')
// 本地时间：用 Date 构造后格式化应与手工拼接一致
const d = new Date(2026, 0, 2, 3, 4)
assert.equal(auditShortTime(d.toISOString()), '01-02 03:04', '按本地时间拼接')

console.log('test-audit-display: ok')
