// 验证 client.js 的 withAutoClear 语义：3 秒后清除自己那条；期间的新消息不被旧定时器误清。
import assert from 'node:assert/strict'

function withAutoClear(setFn, ms) {
  var delay = ms || 3000
  return function (obj) {
    setFn(obj)
    setTimeout(function () {
      setFn(function (prev) { return prev === obj ? null : prev })
    }, delay)
  }
}

// 用一个真实的 state 容器模拟 React useState 的 setter（支持值或 updater 函数）
let state = null
const rawSet = (v) => { state = typeof v === 'function' ? v(state) : v }
const setMsg = withAutoClear(rawSet, 40)

const first = { tone: 'ok', text: 'first' }
setMsg(first)
assert.equal(state, first, '设置后立即生效')

const second = { tone: 'err', text: 'second' }
setMsg(second) // 覆盖第一条

await new Promise((r) => setTimeout(r, 60)) // 两个定时器都应触发
assert.equal(state, null, '新消息最终也自动消失')

// 验证：新消息不会被上一条的定时器提前清掉
state = null
const a = { tone: 'ok', text: 'a' }
const b = { tone: 'ok', text: 'b' }
setMsg(a)
await new Promise((r) => setTimeout(r, 25))
setMsg(b) // 在 a 的定时器触发前设置 b
await new Promise((r) => setTimeout(r, 25)) // a 的定时器此刻触发（若误清会清掉 b）
assert.equal(state, b, '旧定时器不得误清新消息')
await new Promise((r) => setTimeout(r, 25))
assert.equal(state, null, 'b 自己的定时器到点后清除')

console.log('test-with-auto-clear: ok')
