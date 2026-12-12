// 验证 client.js 的统一 withAutoClear 语义：设置值后 ms 毫秒清自己那条；
// token 保证只有最后一次设置会被清；传 field 时只清对象该字段、不动其余部分。
// 实现与 client.js 保持同步：token 计数器放在模块级 WeakMap、以 setter 为 key，
// 跨渲染重建包装函数时仍共享同一计数（旧定时器不得因新包装计数从 0 开始而误清）。
import assert from 'node:assert/strict'

const autoClearSeq = new WeakMap()
function withAutoClear(setFn, ms, field) {
  var delay = ms || 3000
  var seq = autoClearSeq.get(setFn)
  if (!seq) { seq = { n: 0 }; autoClearSeq.set(setFn, seq) }
  function clear(value) {
    if (field == null) { setFn(null); return }
    setFn(function (prev) {
      if (!prev || prev[field] !== value) return prev
      var next = {}
      Object.keys(prev).forEach(function (k) { next[k] = prev[k] })
      next[field] = ''
      return next
    })
  }
  return function (value) {
    var mine = ++seq.n
    if (field == null) setFn(value)
    else setFn(function (prev) {
      var next = {}
      Object.keys(prev || {}).forEach(function (k) { next[k] = prev[k] })
      next[field] = value
      return next
    })
    setTimeout(function () {
      if (mine === seq.n) clear(value)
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

// 场景3：字符串状态（setErr），轮询重设相同文本——旧定时器不得误清当前错误
state = null
const setErr = withAutoClear(rawSet, 50)
setErr('加载失败')
assert.equal(state, '加载失败', '错误文本立即生效')
await new Promise((r) => setTimeout(r, 25))
setErr('加载失败') // 3 秒轮询重设同一字符串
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

// 场景5：字段模式（field='err'）——校验错误只清 err 字段，弹窗对象其余部分保留
let form = { index: -1, fields: { alias: 'a', host: 'h' }, err: '' }
const setForm = (v) => { form = typeof v === 'function' ? v(form) : v }
const setFormErr = withAutoClear(setForm, 40, 'err')
const errText = '别名重复'
setFormErr(errText)
assert.equal(form.err, errText, '校验错误立即写入 err 字段')
await new Promise((r) => setTimeout(r, 60))
assert.equal(form.err, '', '3 秒后 err 字段被清空')
assert.equal(form.fields.alias, 'a', '弹窗其余字段（fields）保留')
assert.equal(form.index, -1, '弹窗其余字段（index）保留')

// 场景6：字段模式下期间 err 值变化，旧定时器不得误清；且 token 防误清新值
form = { alias: 'x', err: '' }
setFormErr('旧错误')
await new Promise((r) => setTimeout(r, 20))
setFormErr('新错误') // 再次校验，token 递增
await new Promise((r) => setTimeout(r, 25)) // 旧定时器此刻触发（值已变且非最后一次）
assert.equal(form.err, '新错误', 'err 值变化后，旧定时器不得误清新错误')
await new Promise((r) => setTimeout(r, 25))
assert.equal(form.err, '', '最后一条校验错误到点后清除')

// 场景7：跨渲染——用同一 setter 重新创建包装函数（模拟重渲染），旧定时器不得误清新包装设置的值。
state = null
const setReRender = withAutoClear(rawSet, 40)
setReRender('旧值')
await new Promise((r) => setTimeout(r, 20))
const setReRender2 = withAutoClear(rawSet, 40) // 重渲染：新的包装函数，闭包计数会从 0 开始
setReRender2('新值')
await new Promise((r) => setTimeout(r, 25)) // 旧定时器此刻触发
assert.equal(state, '新值', '跨渲染重建包装后，旧定时器不得误清新值')
await new Promise((r) => setTimeout(r, 25))
assert.equal(state, null, '新包装自己的定时器到点后清除')

console.log('test-with-auto-clear: ok')
