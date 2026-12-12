// 验证 client.js 的 withAutoClear 语义：3 秒后清除自己那条；期间有新设置时，旧定时器不得误清。
// 实现与 client.js 保持同步：用递增序号判断"自己是否仍是最后一次设置"，对象/字符串都适用。
import assert from 'node:assert/strict'

function withAutoClear(setFn, ms) {
  var delay = ms || 3000
  var latest = 0
  return function (obj) {
    var mine = ++latest
    setFn(obj)
    setTimeout(function () {
      if (mine === latest) setFn(null)
    }, delay)
  }
}

let state = null
const rawSet = (v) => { state = typeof v === 'function' ? v(state) : v }
const setMsg = withAutoClear(rawSet, 40)

// 场景1：单条消息设置后到点自动消失
const first = { tone: 'ok', text: 'first' }
setMsg(first)
assert.equal(state, first, '设置后立即生效')
await new Promise((r) => setTimeout(r, 60))
assert.equal(state, null, '单条消息 3 秒后自动消失')

// 场景2：期间设置新消息，旧定时器不得误清新消息
state = null
const a = { tone: 'ok', text: 'a' }
const b = { tone: 'ok', text: 'b' }
setMsg(a)
await new Promise((r) => setTimeout(r, 25))
setMsg(b) // 在 a 的定时器触发前设置 b
await new Promise((r) => setTimeout(r, 25)) // a 的定时器此刻触发
assert.equal(state, b, '旧定时器不得误清新消息')
await new Promise((r) => setTimeout(r, 25))
assert.equal(state, null, '最后一条消息自己的定时器到点后清除')

// 场景3：字符串状态（setErr），轮询重设相同文本——引用相等版会误清，这里验证 token 版正确
state = null
const setErr = withAutoClear(rawSet, 50)
setErr('加载失败')
assert.equal(state, '加载失败', '错误文本立即生效')
await new Promise((r) => setTimeout(r, 25))
setErr('加载失败') // 3 秒轮询重设同一字符串（引用相等版此时会把它当"同一条"误清）
await new Promise((r) => setTimeout(r, 30))
assert.equal(state, '加载失败', '重复设置相同字符串后，旧定时器不得误清当前错误')
await new Promise((r) => setTimeout(r, 30))
assert.equal(state, null, '最后一次设置到点后自动消失')

// 场景4：错误文本变化后，旧文本定时器不得清掉新文本
state = null
setErr('错误A')
await new Promise((r) => setTimeout(r, 25))
setErr('错误B')
await new Promise((r) => setTimeout(r, 30))
assert.equal(state, '错误B', '错误文本变化后，旧定时器不得误清新错误')

// 字段级自动清除（clearFieldLater）：只清对象里的 err 字段，不动其余字段。
function clearFieldLater(setObj, field, text, ms) {
  setTimeout(function () {
    setObj(function (prev) {
      if (!prev || prev[field] !== text) return prev
      var next = {}
      Object.keys(prev).forEach(function (k) { next[k] = prev[k] })
      next[field] = ''
      return next
    })
  }, ms || 3000)
}

// 场景5：校验错误只清 err 字段，弹窗对象其余部分保留
let form = { index: -1, fields: { alias: 'a', host: 'h' }, err: '' }
const setForm = (v) => { form = typeof v === 'function' ? v(form) : v }
const errText = '别名重复'
setForm(Object.assign({}, form, { err: errText }))
clearFieldLater(setForm, 'err', errText, 40)
assert.equal(form.err, errText, '校验错误立即生效')
await new Promise((r) => setTimeout(r, 60))
assert.equal(form.err, '', '3 秒后 err 字段被清空')
assert.equal(form.fields.alias, 'a', '弹窗其余字段（fields）保留')
assert.equal(form.index, -1, '弹窗其余字段（index）保留')

// 场景6：期间 err 值变化（用户改字段或再次校验），旧定时器不得误清
form = { alias: 'x', err: '' }
setForm(Object.assign({}, form, { err: '旧错误' }))
const oldErr = '旧错误'
clearFieldLater(setForm, 'err', oldErr, 40)
await new Promise((r) => setTimeout(r, 20))
setForm(Object.assign({}, form, { err: '新错误' })) // err 值变化
await new Promise((r) => setTimeout(r, 30))
assert.equal(form.err, '新错误', 'err 值变化后，旧定时器不得误清')

console.log('test-with-auto-clear: ok')
