// 覆盖「新连取代旧连」：同一会话 + 同一别名只保留一条活动连接。
// 全部用注入的 client 替身，不发真实网络请求。
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { ConnectionManager } from '../lib/manager.js'

function readyClient() {
  const c = new EventEmitter()
  c.endCalls = 0
  c.connect = function () { process.nextTick(() => c.emit('ready')) }
  c.end = function () { c.endCalls++; this.emit('close') }
  return c
}
function failingClient() {
  const c = new EventEmitter()
  c.endCalls = 0
  c.connect = function () { process.nextTick(() => c.emit('error', new Error('handshake failed'))) }
  c.end = function () { c.endCalls++ }
  return c
}
const clients = []
const mgr = new ConnectionManager({ clientFactory: () => { const c = readyClient(); clients.push(c); return c } })
const profile = (alias) => ({ alias, host: '10.0.0.' + alias.length, port: 22, username: 'root', auth: 'password' })
const credential = { password: 'x' }

// 1) 同会话 + 同别名连两次：旧连被断开，列表只剩新 id。
{
  const a = await mgr.connect({ profile: profile('alpha'), credential, agentId: 's1', ttl: '6h' })
  const oldId = a.id
  const b = await mgr.connect({ profile: profile('alpha'), credential, agentId: 's1', ttl: '1d' })
  assert.notEqual(b.id, oldId)
  const list = mgr.list('s1')
  assert.equal(list.length, 1, '同会话同别名只保留一条')
  assert.equal(list[0].id, b.id, '保留的是新连接')
  assert.equal(list[0].ttlMs, 86400000, '新连接的 ttl 生效')
  assert.equal(clients[0].endCalls, 1, '旧连接 client 被断开')
}

// 2) 不同别名、不同 agentId 的旧连接不受影响。
{
  await mgr.connect({ profile: profile('beta'), credential, agentId: 's1', ttl: '1h' })
  await mgr.connect({ profile: profile('alpha'), credential, agentId: 's2', ttl: '1h' })
  assert.equal(mgr.list('s1').length, 2, 's1 有 alpha(新) + beta')
  assert.equal(mgr.list('s2').length, 1, 's2 的 alpha 不被 s1 的 alpha 取代')
}

// 3) 同一 manager：新连握手失败时旧连保留，不会两头落空。
{
  let n = 0
  const mixed = new ConnectionManager({
    clientFactory: () => (n++ === 0 ? readyClient() : failingClient()),
  })
  const first = await mixed.connect({ profile: profile('gamma'), credential, agentId: 's4', ttl: '6h' })
  let errored = false
  try { await mixed.connect({ profile: profile('gamma'), credential, agentId: 's4', ttl: '6h' }) }
  catch (e) { errored = true; assert.ok(e.message.includes('handshake failed')) }
  assert.equal(errored, true, '新连握手失败应抛出')
  const list = mixed.list('s4')
  assert.equal(list.length, 1, '握手失败不得清掉旧连')
  assert.equal(list[0].id, first.id, '保留的仍是原连接')
}

// 4) 满员时仍可重连某个档案：被取代的旧连不计入上限。
{
  const capped = new ConnectionManager({ maxConnections: 1, clientFactory: () => readyClient() })
  const first = await capped.connect({ profile: profile('alpha'), credential, agentId: 's3', ttl: '1h' })
  let errored = false
  let second
  try { second = await capped.connect({ profile: profile('alpha'), credential, agentId: 's3', ttl: '1h' }) }
  catch (e) { errored = true }
  assert.equal(errored, false, '满员时同别名重连应被允许')
  assert.equal(capped.list('s3').length, 1)
  assert.notEqual(second.id, first.id)
  // 不同别名在满员时仍应被拒绝
  let rejected = false
  try { await capped.connect({ profile: profile('beta'), credential, agentId: 's3', ttl: '1h' }) }
  catch (e) { rejected = true; assert.ok(e.message.includes('上限')) }
  assert.equal(rejected, true)
}

// 5) 取代保护：旧连仍有活动 exec 流时拒绝重连，旧连和流都保留，新连被清理。
{
  const guarded = new ConnectionManager({ clientFactory: () => readyClient() })
  const first = await guarded.connect({ profile: profile('delta'), credential, agentId: 's5', ttl: '1h' })
  const liveStream = { destroy() { this.destroyed = true } }
  first.streams.add(liveStream)
  let errored = false
  try { await guarded.connect({ profile: profile('delta'), credential, agentId: 's5', ttl: '1h' }) }
  catch (e) {
    errored = true
    assert.ok(e.message.includes('正在执行'), '拒绝信息应说明原因')
  }
  assert.equal(errored, true, '旧连有活动任务时应拒绝重连')
  const list = guarded.list('s5')
  assert.equal(list.length, 1, '旧连应保留')
  assert.equal(list[0].id, first.id, '保留的是原连接')
  assert.equal(guarded.connections.get(first.id).streams.has(liveStream), true, '活动流未被销毁')
  assert.equal(liveStream.destroyed, undefined, '活动流未被 destroy')
}

console.log('test-manager-replace: all assertions passed')
