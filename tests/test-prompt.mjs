// 覆盖 lib/prompt.js 的引导段定义，以及 index.js apply() 中
// 对可选 systemPrompt 服务的注册 / 缺失降级 / disposer 交给 effect 的行为。
import assert from 'node:assert/strict'

const {
  SECTION_NAME, SECTION_ORDER, SECTION_TEXT, createRemoteAccessSection,
} = await import('../lib/prompt.js')

// 1) section 定义字段完整、类型正确。
const section = createRemoteAccessSection()
assert.equal(section.name, SECTION_NAME)
assert.equal(section.order, SECTION_ORDER)
assert.equal(section.text, SECTION_TEXT)
assert.match(SECTION_NAME, /^[a-z][a-z0-9-]*$/, 'section 名只用安全字符，避免与内置段冲突')
assert.equal(typeof SECTION_ORDER, 'number')
assert.ok(Number.isFinite(SECTION_ORDER) && SECTION_ORDER >= 0)

// 2) 正文含关键引导：工具清单、优先于原生 ssh、理由、中文段。
for (const fragment of [
  'ssh_connect', 'ssh_exec', 'ssh_batch_exec', 'ssh_sftp_',
  'ssh_renew', 'ssh_connections', 'ssh_disconnect',
  'instead of running `ssh`', 'TTL', 'side panel',
  '远程 SSH/SFTP 访问', '不要在终端里跑原生 ssh',
]) {
  assert.ok(SECTION_TEXT.includes(fragment), `正文缺少引导片段：${fragment}`)
}
// 不设 complete / replacement：只是追加一段，不替换 DSH 其余系统提示。
assert.equal(section.complete, undefined)
assert.equal(section.replacement, undefined)

// 3) apply() 注册行为。用最小 ctx 替身，捕获 effect 收到的 section 与 disposer。
const { apply } = await import('../index.js')

function makeCtx({ withSystemPrompt = true } = {}) {
  const effects = []
  let registered = null
  let disposed = 0
  const ctx = {
    credentials: {},
    tools: { register(tool) { return () => {} } },
    get(name) {
      if (name === 'systemPrompt' && withSystemPrompt) {
        return {
          section(def) {
            registered = def
            return () => { disposed++ }
          },
        }
      }
      return undefined
    },
    effect(fn) {
      const d = fn()
      effects.push(d)
      return d
    },
    on() {},
  }
  return { ctx, effects, getRegistered: () => registered, getDisposed: () => disposed }
}

{
  const { ctx, getRegistered, effects } = makeCtx({ withSystemPrompt: true })
  apply(ctx, {})
  const registered = getRegistered()
  assert.ok(registered, '有 systemPrompt 服务时应注册 section')
  assert.equal(registered.name, SECTION_NAME)
  assert.equal(registered.text, SECTION_TEXT)
  // section 的 disposer 必须进入 effect（插件卸载时自动回收）。
  assert.ok(effects.length >= 1 && typeof effects[0] === 'function')
}

{
  const { ctx, getRegistered } = makeCtx({ withSystemPrompt: false })
  // 旧版 DSH 没有 systemPrompt 服务：不应抛错，也不注册。
  assert.doesNotThrow(() => apply(ctx, {}))
  assert.equal(getRegistered(), null)
}

console.log('test-prompt ok')
