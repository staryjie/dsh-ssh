// 离线单测：manager 的 TTL 解析、所有权隔离、连接数上限、到期销毁、有界 exec 输出。
// 用可注入的 clientFactory 造假 ssh2 Client，不需要真实服务器。
// 运行： & "C:\...\.desktop-bin\node.cmd" tests/smoke-manager.mjs
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { ConnectionManager, parseTtl, execCommand } from '../lib/manager.js'

const results = []
function ok(name) { results.push(name); console.log('PASS', name) }

// ---- parseTtl ----
assert.equal(parseTtl(undefined, 60 * 60 * 1000), 60 * 60 * 1000)
assert.equal(parseTtl('30m'), 30 * 60 * 1000)
assert.equal(parseTtl('6h'), 6 * 60 * 60 * 1000)
assert.equal(parseTtl('1d'), 24 * 60 * 60 * 1000)
assert.equal(parseTtl('2小时'), 2 * 60 * 60 * 1000)
assert.equal(parseTtl('90s'), 90 * 1000)
assert.equal(parseTtl('500ms'), 500)
assert.equal(parseTtl('999d'), 24 * 60 * 60 * 1000, '上限钳制到 24h')
assert.equal(parseTtl(''), 60 * 60 * 1000, '空串用默认值')
assert.throws(() => parseTtl('abc'))
ok('parseTtl 单位/默认/上限/非法值')

// ---- 假 Client ----
class FakeStream extends EventEmitter {
  constructor() {
    super()
    this.destroyed = false
    this.stderr = new EventEmitter()
  }
  destroy() { this.destroyed = true }
}

function makeClient() {
  const client = new EventEmitter()
  client.execCalls = []
  client.ended = false
  client.connect = () => setImmediate(() => client.emit('ready'))
  client.end = () => { client.ended = true }
  client.sftp = (cb) => cb(null, {})
  client.exec = (command, cb) => {
    const stream = new FakeStream()
    client.execCalls.push({ command, stream })
    cb(null, stream)
    // 模拟命令输出后正常关闭
    setImmediate(() => {
      stream.emit('data', Buffer.from('out'))
      stream.stderr.emit('data', Buffer.from('err'))
      stream.emit('close', 0, null)
    })
  }
  return client
}

const profile = { alias: 't', host: 'h', port: 22, username: 'u', auth: 'password' }
const credential = { password: 'pw' }

function newManager(options = {}) {
  return new ConnectionManager({ defaultTtl: () => '1h', clientFactory: makeClient, ...options })
}

// ---- connect / 所有权 / 上限 ----
{
  const m = newManager()
  await assert.rejects(
    () => m.connect({ profile, credential, agentId: undefined }),
    /归属于一个 Agent/,
  )
  ok('connect 拒绝无 agentId')

  const a = await m.connect({ profile, credential, agentId: 'agent-A' })
  assert.equal(m.get(a.id, 'agent-A'), a)
  assert.throws(() => m.get(a.id, 'agent-B'), /无权访问/)
  assert.throws(() => m.get(a.id, undefined), /缺少会话身份/)
  assert.equal(m.list('agent-B').length, 0)
  assert.equal(m.list('agent-A').length, 1)
  ok('所有权隔离：跨 agent 拒绝、list 按 owner 过滤')
  m.dispose()
}

{
  const m = newManager({ maxConnections: 2 })
  await m.connect({ profile, credential, agentId: 'a' })
  await m.connect({ profile, credential, agentId: 'b' })
  await assert.rejects(
    () => m.connect({ profile, credential, agentId: 'c' }),
    /上限 2/,
  )
  ok('连接数上限')
  m.dispose()
}

// ---- 到期自动断开 ----
{
  const m = newManager()
  const entry = await m.connect({ profile, credential, ttl: '80ms', agentId: 'a' })
  const client = entry.client
  await new Promise((r) => setTimeout(r, 140))
  assert.equal(client.ended, true, '到达 TTL 后 client.end 被调用')
  assert.equal(m.list('a').length, 0, '到期后连接被移除')
  ok('TTL 到期自动断开')
}

// ---- 断开时销毁活跃 exec stream ----
{
  const m = newManager()
  const entry = await m.connect({ profile, credential, ttl: '1h', agentId: 'a' })
  // 起一个不主动关闭的 exec，保持 stream 活跃
  const slowClient = entry.client
  slowClient.exec = (command, cb) => {
    const stream = new FakeStream()
    slowClient.execCalls.push({ command, stream })
    cb(null, stream)
  }
  const pending = execCommand(slowClient, 'sleep 999', 60000, entry.streams)
  await new Promise((r) => setImmediate(r))
  assert.equal(entry.streams.size, 1, 'exec 期间 stream 被跟踪')
  m.disconnect(entry.id)
  assert.equal(slowClient.execCalls[0].stream.destroyed, true, '断开时活跃 stream 被销毁')
  ok('断开销毁活跃 exec stream')
}

// ---- exec 有界输出 ----
{
  const client = makeClient()
  const big = Buffer.alloc(200 * 1024, 0x61)
  client.exec = (command, cb) => {
    const stream = new FakeStream()
    cb(null, stream)
    setImmediate(() => {
      stream.emit('data', big)
      stream.emit('close', 0, null)
    })
  }
  const r = await execCommand(client, 'big', 5000)
  assert.equal(r.stdout.length, 64 * 1024, 'stdout 截断到 64 KiB')
  assert.equal(r.truncated, true)
  ok('exec 输出有界截断')
}

// ---- exec 超时 ----
{
  const client = makeClient()
  client.exec = (command, cb) => {
    const stream = new FakeStream()
    cb(null, stream)
    // 不 emit close，等超时
  }
  const r = await execCommand(client, 'hang', 30)
  assert.equal(r.signal, 'timeout')
  assert.equal(r.exitCode, null)
  ok('exec 超时返回 timeout')
}

console.log('\nALL OK -', results.length, 'checks passed')
