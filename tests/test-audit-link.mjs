// 验证 client.js 的审计类别/事件联动纯函数：改动其一后若与另一项冲突（交集必空），
// 自动清掉另一个，避免出现「选了危险拦截却留着 exec」查不到结果的困惑。
// 实现复刻自 client.js:auditCatEvents / auditLinkByCategory / auditLinkByEvent，
// 修改 client.js 对应逻辑时必须同步本文件（与 test-with-auto-clear.mjs 同一约定）。
import assert from 'node:assert/strict'

var AUDIT_CATEGORIES = [
  { value: '', label: 'auditCategoryAll', events: [] },
  { value: 'danger', label: 'auditCategoryDanger', events: ['danger-prompt', 'danger-approved', 'danger-blocked'] },
  { value: 'exec', label: 'auditCategoryExec', events: ['connect', 'exec', 'exec-error', 'sftp-error'] },
]
function auditCatEvents(category) {
  for (var i = 0; i < AUDIT_CATEGORIES.length; i++) {
    if (AUDIT_CATEGORIES[i].value === category) return AUDIT_CATEGORIES[i].events
  }
  return []
}
function auditLinkByCategory(category, event) {
  var events = auditCatEvents(category)
  return events.length && event && events.indexOf(event) < 0 ? '' : event
}
function auditLinkByEvent(category, event) {
  var events = auditCatEvents(category)
  return events.length && event && events.indexOf(event) < 0 ? '' : category
}

// ---- 改类别 ----
// 选危险拦截，当前单事件是 exec（执行类）→ 冲突，清掉单事件。
assert.equal(auditLinkByCategory('danger', 'exec'), '')
// 选执行日志，当前单事件是 danger-blocked → 冲突，清掉。
assert.equal(auditLinkByCategory('exec', 'danger-blocked'), '')
// 选危险拦截，当前单事件 danger-prompt 属于该类 → 保留。
assert.equal(auditLinkByCategory('danger', 'danger-prompt'), 'danger-prompt')
// 选执行日志，当前单事件 connect 属于该类 → 保留。
assert.equal(auditLinkByCategory('exec', 'connect'), 'connect')
// 选全部类别 → 任何单事件都保留。
assert.equal(auditLinkByCategory('', 'exec'), 'exec')
// 单事件为空 → 原样返回空。
assert.equal(auditLinkByCategory('danger', ''), '')

// ---- 改单事件 ----
// 当前类别危险拦截，改选 exec → 不属于该类，清掉类别。
assert.equal(auditLinkByEvent('danger', 'exec'), '')
// 当前类别执行日志，改选 danger-approved → 不属于该类，清掉类别。
assert.equal(auditLinkByEvent('exec', 'danger-approved'), '')
// 当前类别危险拦截，改选 danger-blocked → 属于该类，保留类别。
assert.equal(auditLinkByEvent('danger', 'danger-blocked'), 'danger')
// 当前类别执行日志，改选 sftp-error → 属于该类，保留类别。
assert.equal(auditLinkByEvent('exec', 'sftp-error'), 'exec')
// 当前类别全部 → 任何单事件都保留类别（空串）。
assert.equal(auditLinkByEvent('', 'danger-blocked'), '')
// 单事件清空（全部事件）→ 类别原样保留。
assert.equal(auditLinkByEvent('danger', ''), 'danger')

console.log('test-audit-link: ok')
