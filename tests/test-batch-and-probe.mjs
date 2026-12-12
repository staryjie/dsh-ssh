// 覆盖两个新能力：ConnectionManager.testConnection 与 ssh_batch_exec 工具。
// 全部用注入替身，不发真实网络请求。
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { ConnectionManager } from '../lib/manager.js'
import { createTools } from '../lib/tools.js'

// ---------- testConnection ----------
function readyClient() {
  const c = new EventEmitter()
  c.endCalls = 0
  c.connectCalls = 0
  c.connect = function () {
    c.connectCalls++
    process.nextTick(() => c.emit('ready'))
  }
  c.end = function () { c.endCalls++ }
  return c
}
function failingClient() {
  const c = new EventEmitter()
  c.endCalls = 0
  c.connect = function () { process.nextTick(() => c.emit('error', new Error('handshake failed'))) }
  c.end = function () { c.endCalls++ }
  return c
}
const profile = { alias: 'a', host: '10.0.0.1', port: 22, username: 'root', auth: 'password' }
const credential = { password: 'x' }

{
  const client = readyClient()
  const mgr = new ConnectionManager({ clientFactory: () => client })
  const result = await mgr.testConnection({ profile, credential })
  assert.equal(result.ok, true)
  assert.equal(result.host, '10.0.0.1')
  assert.ok(result.elapsedMs >= 0)
  assert.equal(client.endCalls, 1, '探测连接必须断开')
  assert.equal(mgr.connections.size, 0, '探测连接不进连接池')
  assert.equal(mgr.pendingConnections, 0, '探测连接不占配额')
}
{
  const client = failingClient()
  const mgr = new ConnectionManager({ clientFactory: () => client })
  let errored = false
  try { await mgr.testConnection({ profile, credential }) } catch (e) { errored = true; assert.ok(e.message.includes('handshake failed')) }
  assert.equal(errored, true, '握手失败应抛出')
  assert.equal(client.endCalls, 1, '失败也要断开探测连接')
  assert.equal(mgr.connections.size, 0)
}
{
  // 缺凭据时不握手即报错，且不留连接。
  const client = readyClient()
  const mgr = new ConnectionManager({ clientFactory: () => client })
  let errored = false
  try { await mgr.testConnection({ profile, credential: {} }) } catch (e) { errored = true; assert.ok(e.message.includes('缺少密码凭据')) }
  assert.equal(errored, true)
  assert.equal(mgr.connections.size, 0)
}

// ---------- ssh_batch_exec ----------
function execClient(stdout, exitCode, stderr = '') {
  return {
    exec(command, cb) {
      const stream = new EventEmitter()
      stream.stderr = new EventEmitter()
      stream.destroy = () => {}
      cb(null, stream)
      process.nextTick(() => {
        if (stdout) stream.emit('data', Buffer.from(stdout))
        if (stderr) stream.stderr.emit('data', Buffer.from(stderr))
        stream.emit('close', exitCode)
      })
    },
    on() {}, off() {}, end() {},
  }
}
const batchProfiles = {
  alpha: { alias: 'alpha', host: '10.0.0.1', port: 22, username: 'root', auth: 'password' },
  beta: { alias: 'beta', host: '10.0.0.2', port: 22, username: 'root', auth: 'password' },
  gamma: { alias: 'gamma', host: '10.0.0.3', port: 22, username: 'root', auth: 'password' },
}
const batchCreds = {
  async readRecord() { return { kind: 'grant', payload: { password: 'x' } } },
  async resolve() { return undefined },
}
function makeBatchManager() {
  const connected = []
  const disconnected = []
  return {
    connected, disconnected,
    async connect({ profile, agentId }) {
      connected.push({ alias: profile.alias, agentId })
      if (profile.alias === 'beta') throw new Error('emulated connect failure')
      return {
        id: 'conn-' + profile.alias,
        client: execClient('OK ' + profile.alias, 0),
        streams: new Set(),
      }
    },
    disconnect(id) { disconnected.push(id); return true },
  }
}
function getBatchTool(manager) {
  const tools = createTools({
    manager,
    getProfiles: () => batchProfiles,
    getDefaultTtl: () => '1h',
    credentials: batchCreds,
  })
  const tool = tools.find((t) => t.name === 'ssh_batch_exec')
  assert.ok(tool, 'ssh_batch_exec tool registered')
  return tool
}
const execCtx = { agent: { id: 's1' }, signal: undefined }

{
  const mgr = makeBatchManager()
  const tool = getBatchTool(mgr)
  const out = await tool.execute({ profiles: ['alpha', 'beta', 'gamma'], command: 'uptime' }, execCtx)
  assert.equal(out.total, 3)
  assert.equal(out.succeeded, 2)
  assert.equal(out.failed, 1)
  const byAlias = {}
  out.results.forEach((r) => { byAlias[r.alias] = r })
  assert.equal(byAlias.alpha.ok, true)
  assert.ok(byAlias.alpha.stdout.includes('OK alpha'))
  assert.equal(byAlias.beta.ok, false)
  assert.ok(byAlias.beta.error.includes('emulated connect failure'))
  assert.equal(byAlias.gamma.ok, true)
  assert.equal(mgr.disconnected.length, 2, '成功的连接都被断开（失败那台没有 entry）')
  assert.ok(mgr.connected.every((c) => c.agentId === 's1'), '连接归属当前会话')
}
{
  // 去重 + 保序
  const mgr = makeBatchManager()
  const tool = getBatchTool(mgr)
  const out = await tool.execute({ profiles: ['gamma', 'alpha', 'gamma'], command: 'id' }, execCtx)
  assert.equal(out.total, 2, '重复别名被去重')
  assert.equal(out.results[0].alias, 'gamma', '保持输入顺序')
  assert.equal(out.results[1].alias, 'alpha')
}
{
  // 参数校验
  const mgr = makeBatchManager()
  const tool = getBatchTool(mgr)
  let e1 = false, e2 = false, e3 = false
  try { await tool.execute({ profiles: [], command: 'x' }, execCtx) } catch (e) { e1 = true }
  try { await tool.execute({ profiles: ['alpha'] }, execCtx) } catch (e) { e2 = true }
  try { await tool.execute({ profiles: ['ghost'], command: 'x' }, execCtx) } catch (e) { e3 = true }
  assert.equal(e1, true, '空 profiles 被拒绝')
  assert.equal(e2, true, '空 command 被拒绝')
  assert.equal(e3, true, '未知档案被拒绝')
}
{
  // 缺少会话身份 → 拒绝
  const mgr = makeBatchManager()
  const tool = getBatchTool(mgr)
  let errored = false
  try { await tool.execute({ profiles: ['alpha'], command: 'x' }, { agent: undefined, signal: undefined }) } catch (e) { errored = true; assert.ok(e.message.includes('会话身份')) }
  assert.equal(errored, true)
}

console.log('test-batch-and-probe: all assertions passed')
