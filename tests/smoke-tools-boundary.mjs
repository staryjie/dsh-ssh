// 工具层边界与安全单测：跨 Agent 隔离、凭据删除后拒绝、非法档案别名拒绝、本机路径越界。
// 用可注入的 clientFactory + 内存凭据服务，不需要真实服务器。
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { ConnectionManager } from '../lib/manager.js'
import { createTools } from '../lib/tools.js'

const results = []
function ok(name) { results.push(name); console.log('PASS', name) }

// ---- 假 Client / SFTP session ----
class FakeStream extends EventEmitter {
  constructor() { super(); this.stderr = new EventEmitter() }
  destroy() {}
}

function makeSession() {
  return {
    readdir: (p, cb) => cb(null, [{ filename: 'a.txt', attrs: { size: 3, isDirectory: () => false, isSymbolicLink: () => false } }]),
    fastPut: (l, r, cb) => cb(null),
    fastGet: (r, l, cb) => cb(null),
  }
}

function makeClient() {
  const client = new EventEmitter()
  client.ended = false
  client.connect = () => setImmediate(() => client.emit('ready'))
  client.end = () => { client.ended = true }
  client.sftp = (cb) => cb(null, makeSession())
  client.exec = (command, cb) => {
    const stream = new FakeStream()
    cb(null, stream)
    setImmediate(() => {
      stream.emit('data', Buffer.from('ok'))
      stream.stderr.emit('data', Buffer.from(''))
      stream.emit('close', 0, null)
    })
  }
  return client
}

// ---- fixture ----
const profiles = {
  'prod-web': { alias: 'prod-web', host: 'h1', port: 22, username: 'u', auth: 'password' },
  'prod-key': { alias: 'prod-key', host: 'h2', port: 22, username: 'u', auth: 'privateKey' },
}
const store = new Map()
const credentials = {
  async readRecord(key) { return store.get(key) },
  async modifyRecord(key, fn) { store.set(key, fn(store.get(key))) },
  async deleteRecord(key) { store.delete(key) },
  async listRecords() { return [...store].map(([key]) => ({ key })) },
}
const manager = new ConnectionManager({ defaultTtl: () => '1h', clientFactory: makeClient })
const resolveLocalPath = async (_exec, value) => {
  if (String(value).includes('..')) throw new Error(`本机路径「${value}」超出会话工作区，已拒绝`)
  return `/workspace/${value}`
}
const tools = createTools({ manager, getProfiles: () => profiles, getDefaultTtl: () => '1h', credentials, resolveLocalPath })
const tool = (name) => tools.find((t) => t.name === name)
const ex = (id) => ({ agent: id ? { id } : undefined, signal: undefined })
async function setPassword(alias) {
  await tool('ssh_set_credential').execute({ profile: alias, password: 'pw' }, ex('admin'))
}

// ---- 1. 跨 Agent 隔离（工具层） ----
{
  await setPassword('prod-web')
  const conn = await tool('ssh_connect').execute({ profile: 'prod-web' }, ex('agent-A'))
  assert.ok(conn.connectionId, 'agent-A 连接成功')

  const aList = await tool('ssh_connections').execute({}, ex('agent-A'))
  const bList = await tool('ssh_connections').execute({}, ex('agent-B'))
  assert.equal(aList.connections.length, 1, 'A 能看到自己的连接')
  assert.equal(bList.connections.length, 0, 'B 看不到 A 的连接')

  const attempts = [
    ['ssh_exec', { connectionId: conn.connectionId, command: 'id' }],
    ['ssh_sftp_list', { connectionId: conn.connectionId, path: '/tmp' }],
    ['ssh_sftp_read', { connectionId: conn.connectionId, path: '/etc/hostname' }],
    ['ssh_renew', { connectionId: conn.connectionId, ttl: '2h' }],
    ['ssh_disconnect', { connectionId: conn.connectionId }],
  ]
  for (const [name, args] of attempts) {
    await assert.rejects(() => tool(name).execute(args, ex('agent-B')), /无权访问|缺少会话身份/, `B 不能用 ${name} 访问 A 的连接`)
  }
  await assert.rejects(
    () => tool('ssh_exec').execute({ connectionId: conn.connectionId, command: 'id' }, ex(undefined)),
    /缺少会话身份/, '无身份调用被拒',
  )
  await assert.rejects(
    () => tool('ssh_connect').execute({ profile: 'prod-web' }, ex(undefined)),
    /归属于一个 Agent/, '无身份不能建连接',
  )

  const r = await tool('ssh_exec').execute({ connectionId: conn.connectionId, command: 'id' }, ex('agent-A'))
  assert.equal(r.stdout, 'ok', 'B 的越权尝试没破坏 A 的连接')
  const closed = await tool('ssh_disconnect').execute({ connectionId: conn.connectionId }, ex('agent-A'))
  assert.equal(closed.closed, true, 'A 能断开自己的连接')
  ok('跨 Agent 隔离：列表/exec/sftp/renew/disconnect 越权均被拒，无身份被拒')
}

// ---- 2. 凭据删除后连不上 ----
{
  await setPassword('prod-web')
  const before = await tool('ssh_connect').execute({ profile: 'prod-web' }, ex('agent-C'))
  assert.ok(before.connectionId, '有凭据时能连接')
  manager.disconnect(before.connectionId)

  const del = await tool('ssh_delete_credential').execute({ profile: 'prod-web' }, ex('admin'))
  assert.equal(del.deleted, true)
  await assert.rejects(
    () => tool('ssh_connect').execute({ profile: 'prod-web' }, ex('agent-C')),
    /缺少密码凭据/, '密码凭据删除后连接被拒',
  )

  await tool('ssh_delete_credential').execute({ profile: 'prod-key' }, ex('admin'))
  await assert.rejects(
    () => tool('ssh_connect').execute({ profile: 'prod-key' }, ex('agent-C')),
    /缺少私钥凭据/, '私钥凭据缺失时连接被拒',
  )

  await setPassword('prod-web')
  const after = await tool('ssh_connect').execute({ profile: 'prod-web' }, ex('agent-C'))
  assert.ok(after.connectionId, '重设凭据后恢复连接')
  manager.disconnect(after.connectionId)
  ok('凭据删除后连接被拒（密码/私钥两种认证），重设后恢复')
}

// ---- 3. 非法档案别名拒绝 ----
{
  for (const bad of [undefined, '', '   ', 'no-such-host']) {
    await assert.rejects(
      () => tool('ssh_connect').execute({ profile: bad }, ex('agent-D')),
      /profile 必须是|未知档案/, `非法档案别名 ${JSON.stringify(bad)} 被拒`,
    )
  }
  for (const name of ['ssh_set_credential', 'ssh_delete_credential']) {
    await assert.rejects(
      () => tool(name).execute({ profile: 'no-such-host', password: 'pw' }, ex('admin')),
      /未知档案/, `${name} 拒绝未知档案`,
    )
  }
  await assert.rejects(
    () => tool('ssh_set_credential').execute({ profile: 123, password: 'pw' }, ex('admin')),
    /未知档案/, '非字符串档案别名被拒',
  )
  ok('非法档案别名拒绝：未知/空/非字符串均被拒')
}

// ---- 4. 本机路径越界（upload/download 注入解析器） ----
{
  await setPassword('prod-web')
  const conn = await tool('ssh_connect').execute({ profile: 'prod-web' }, ex('agent-E'))
  await assert.rejects(
    () => tool('ssh_sftp_upload').execute({ connectionId: conn.connectionId, localPath: '../../etc/passwd', remotePath: '/tmp/x' }, ex('agent-E')),
    /超出会话工作区/, 'upload 拒绝工作区外路径',
  )
  await assert.rejects(
    () => tool('ssh_sftp_download').execute({ connectionId: conn.connectionId, remotePath: '/etc/passwd', localPath: '../../etc/passwd' }, ex('agent-E')),
    /超出会话工作区/, 'download 拒绝工作区外路径',
  )
  const up = await tool('ssh_sftp_upload').execute({ connectionId: conn.connectionId, localPath: 'ok.txt', remotePath: '/tmp/ok.txt' }, ex('agent-E'))
  assert.equal(up.localPath, '/workspace/ok.txt', '合法路径经解析器透传')
  manager.disconnect(conn.connectionId)
  ok('本机路径越界被拒、合法路径透传解析器')
}

manager.dispose()
console.log('\nALL OK -', results.length, 'checks passed')
