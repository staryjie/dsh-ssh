// 覆盖 lib/connection-routes.js 的五条 webServer 路由：注册、owner 校验、
// sessionId 归属过滤、续期、断开的越权防护、连通性测试、主机指纹查看/清除。
import assert from 'node:assert/strict'

const {
  registerConnectionRoutes,
  CONN_ROUTE_LIST,
  CONN_ROUTE_RENEW,
  CONN_ROUTE_DISCONNECT,
  CONN_ROUTE_TEST,
  CONN_ROUTE_HOSTKEY,
} = await import('../lib/connection-routes.js')

function mockResponse() {
  return {
    statusCode: 0, headers: {}, body: undefined,
    setHeader(k, v) { this.headers[k.toLowerCase()] = v },
    end(chunk) { this.body = chunk === undefined ? '' : chunk },
  }
}
function mockRequest({ method = 'POST', type = 'application/json', body = '' } = {}) {
  const chunks = body ? [Buffer.from(body, 'utf8')] : []
  return {
    method, headers: { 'content-type': type },
    async *[Symbol.asyncIterator]() { for (const c of chunks) yield c },
    resume() {},
  }
}
function makeCtx() {
  const effects = []
  return { effects, effect(fn, label) { const d = fn(); effects.push({ fn, label, disposer: d }); return d } }
}

// 假 manager：两条连接，分别属于 s1 / s2。
const now = Date.now()
const entries = new Map([
  ['c1', { id: 'c1', agentId: 's1', alias: 'alpha', host: '10.0.0.1', port: 22, username: 'root', ttlMs: 3600000, createdAt: now, expiresAt: now + 3600000 }],
  ['c2', { id: 'c2', agentId: 's2', alias: 'beta', host: '10.0.0.2', port: 22, username: 'ubuntu', ttlMs: 7200000, createdAt: now, expiresAt: now + 7200000 }],
])
const manager = {
  list(agentId) {
    return [...entries.values()].filter(e => e.agentId === agentId).map(e => ({
      id: e.id, alias: e.alias, host: e.host, port: e.port, username: e.username,
      ttlMs: e.ttlMs, createdAt: e.createdAt, expiresAt: e.expiresAt,
      remainingMs: Math.max(0, e.expiresAt - Date.now()),
    }))
  },
  get(id, agentId) {
    const e = entries.get(id)
    if (!e) throw new Error('连接不存在：' + id)
    if (!agentId) throw new Error('缺少会话身份')
    if (e.agentId !== agentId) throw new Error('无权访问连接：' + id)
    return e
  },
  async renew(id, agentId, ttl) {
    const e = this.get(id, agentId)
    const map = { '1h': 3600000, '6h': 21600000, '1d': 86400000 }
    e.ttlMs = map[ttl] || e.ttlMs
    e.expiresAt = Date.now() + e.ttlMs
    return e
  },
  disconnect(id) { return entries.delete(id) },
  async testConnection({ profile }) { return { ok: true, host: profile.host, port: profile.port, elapsedMs: 42 } },
}
const testProfiles = {
  alpha: { alias: 'alpha', host: '10.0.0.1', port: 22, username: 'root', auth: 'password' },
}
const testCredentials = {
  async readRecord() { return null },
  async modifyRecord() {},
  async deleteRecord() {},
  async resolve() { return undefined },
}
const webServer = {
  routes: new Map(),
  register(route) {
    const key = route.kind + ' ' + route.path
    assert.ok(!this.routes.has(key), 'duplicate route')
    this.routes.set(key, route)
    return () => this.routes.delete(key)
  },
}

const ctx = makeCtx()
registerConnectionRoutes(ctx, manager, webServer, { credentials: testCredentials, getProfiles: () => testProfiles })
assert.equal(ctx.effects.length, 5, 'five route registrations')
assert.equal(webServer.routes.size, 5)
for (const p of [CONN_ROUTE_LIST, CONN_ROUTE_RENEW, CONN_ROUTE_DISCONNECT, CONN_ROUTE_TEST, CONN_ROUTE_HOSTKEY]) {
  const route = webServer.routes.get('exact ' + p)
  assert.ok(route, 'registered: ' + p)
  assert.equal(route.auth, 'required')
  assert.equal(route.kind, 'exact')
}
const owner = { principal: { kind: 'owner' } }

// 非 owner → 403
{
  const route = webServer.routes.get('exact ' + CONN_ROUTE_LIST)
  const res = mockResponse()
  await route.handler(mockRequest({ body: JSON.stringify({ sessionId: 's1' }) }), res, { principal: { kind: 'peer' } })
  assert.equal(res.statusCode, 403)
}

// list：只返回本会话的连接
{
  const route = webServer.routes.get('exact ' + CONN_ROUTE_LIST)
  const res = mockResponse()
  await route.handler(mockRequest({ body: JSON.stringify({ sessionId: 's1' }) }), res, owner)
  assert.equal(res.statusCode, 200)
  const data = JSON.parse(res.body)
  assert.equal(data.ok, true)
  assert.equal(data.connections.length, 1)
  assert.equal(data.connections[0].alias, 'alpha')
  assert.ok(typeof data.connections[0].remainingMs === 'number')
  assert.equal(data.connections[0].client, undefined, '不泄露 client 对象')
}

// list：缺 sessionId → 400
{
  const route = webServer.routes.get('exact ' + CONN_ROUTE_LIST)
  const res = mockResponse()
  await route.handler(mockRequest({ body: '{}' }), res, owner)
  assert.equal(res.statusCode, 400)
  assert.ok(JSON.parse(res.body).message.includes('sessionId'))
}

// renew：本会话 → 200，ttl 生效
{
  const route = webServer.routes.get('exact ' + CONN_ROUTE_RENEW)
  const res = mockResponse()
  await route.handler(mockRequest({ body: JSON.stringify({ sessionId: 's1', id: 'c1', ttl: '6h' }) }), res, owner)
  assert.equal(res.statusCode, 200)
  const data = JSON.parse(res.body)
  assert.equal(data.ok, true)
  assert.equal(data.connection.ttlMs, 21600000)
}

// renew：越权（s1 操作 s2 的连接）→ 400
{
  const route = webServer.routes.get('exact ' + CONN_ROUTE_RENEW)
  const res = mockResponse()
  await route.handler(mockRequest({ body: JSON.stringify({ sessionId: 's1', id: 'c2', ttl: '1h' }) }), res, owner)
  assert.equal(res.statusCode, 400)
  assert.ok(JSON.parse(res.body).message.includes('无权'))
  assert.equal(entries.get('c2').ttlMs, 7200000, '越权未改动 c2')
}

// disconnect：越权 → 400，连接仍在
{
  const route = webServer.routes.get('exact ' + CONN_ROUTE_DISCONNECT)
  const res = mockResponse()
  await route.handler(mockRequest({ body: JSON.stringify({ sessionId: 's1', id: 'c2' }) }), res, owner)
  assert.equal(res.statusCode, 400)
  assert.ok(entries.has('c2'), '越权未断开 c2')
}

// disconnect：本会话 → 200，连接移除
{
  const route = webServer.routes.get('exact ' + CONN_ROUTE_DISCONNECT)
  const res = mockResponse()
  await route.handler(mockRequest({ body: JSON.stringify({ sessionId: 's1', id: 'c1' }) }), res, owner)
  assert.equal(res.statusCode, 200)
  const data = JSON.parse(res.body)
  assert.equal(data.ok, true)
  assert.equal(data.removed, true)
  assert.ok(!entries.has('c1'))
}

// 无 webServer 时不注册
{
  const c2 = makeCtx()
  registerConnectionRoutes(c2, manager, undefined)
  assert.equal(c2.effects.length, 0)
}

// test：成功 → 200 + ok
{
  const route = webServer.routes.get('exact ' + CONN_ROUTE_TEST)
  const res = mockResponse()
  await route.handler(mockRequest({ body: JSON.stringify({ alias: 'alpha' }) }), res, owner)
  assert.equal(res.statusCode, 200)
  const data = JSON.parse(res.body)
  assert.equal(data.ok, true)
  assert.equal(data.host, '10.0.0.1')
  assert.equal(data.elapsedMs, 42)
}

// test：临时档案（未保存）+ 临时凭据 —— 用弹窗字段探测，不要求档案已存在。
// 捕获 manager 收到的 profile/credential，验证字段来源与不落盘。
{
  let seen = null
  const capManager = {
    ...manager,
    async testConnection(args) { seen = args; return { ok: true, host: args.profile.host, port: args.profile.port, elapsedMs: 7 } },
  }
  // 已保存凭据：密码 oldpass；临时凭据传入 newpass 应覆盖。
  const savedCred = { kind: 'grant', payload: { password: 'oldpass' } }
  const stored = new Map([['dsh-ssh/profile-draft', savedCred]])
  const creds = {
    async readRecord(k) { return stored.get(k) || null },
    async modifyRecord(k, f) { stored.set(k, f(stored.get(k) || null)) },
    async deleteRecord(k) { stored.delete(k) },
    async resolve() { return undefined },
  }
  const ctxT = makeCtx()
  const wsT = { routes: new Map(), register(r) { this.routes.set(r.kind + ' ' + r.path, r); return () => {} } }
  registerConnectionRoutes(ctxT, capManager, wsT, { credentials: creds, getProfiles: () => ({}) })
  const route = wsT.routes.get('exact ' + CONN_ROUTE_TEST)

  // 临时档案 + 临时密码：profile 用弹窗字段，password 用临时值覆盖已保存。
  let res = mockResponse()
  await route.handler(mockRequest({ body: JSON.stringify({
    alias: 'draft',
    profile: { host: '192.0.2.9', port: 2222, username: 'alice', auth: 'password', hostKey: 'SHA256:abc' },
    credential: { password: 'newpass' },
  }) }), res, owner)
  assert.equal(res.statusCode, 200)
  assert.equal(JSON.parse(res.body).ok, true)
  assert.equal(seen.profile.host, '192.0.2.9')
  assert.equal(seen.profile.port, 2222)
  assert.equal(seen.profile.username, 'alice')
  assert.equal(seen.profile.alias, 'draft')
  assert.equal(seen.credential.password, 'newpass', '临时凭据覆盖已保存')
  // 凭据未落盘：store 仍是 oldpass。
  assert.equal(stored.get('dsh-ssh/profile-draft').payload.password, 'oldpass', '临时凭据不写回')

  // 临时档案凭据留空：沿用已保存 password（编辑场景）。
  res = mockResponse()
  await route.handler(mockRequest({ body: JSON.stringify({
    alias: 'draft',
    profile: { host: '192.0.2.9', port: 2222, username: 'alice', auth: 'password' },
    credential: {},
  }) }), res, owner)
  assert.equal(res.statusCode, 200)
  assert.equal(seen.credential.password, 'oldpass', '留空沿用已保存凭据')
}

// test：临时档案字段不全 → 400
{
  const route = webServer.routes.get('exact ' + CONN_ROUTE_TEST)
  const res = mockResponse()
  await route.handler(mockRequest({ body: JSON.stringify({
    alias: 'draft', profile: { host: '', port: 22, username: 'alice', auth: 'password' },
  }) }), res, owner)
  assert.equal(res.statusCode, 400)
  assert.ok(JSON.parse(res.body).message.includes('档案信息不完整'))
}

// test：未知档案 → 400
{
  const route = webServer.routes.get('exact ' + CONN_ROUTE_TEST)
  const res = mockResponse()
  await route.handler(mockRequest({ body: JSON.stringify({ alias: 'ghost' }) }), res, owner)
  assert.equal(res.statusCode, 400)
  assert.ok(JSON.parse(res.body).message.includes('未知档案'))
}

// test：缺 alias → 400
{
  const route = webServer.routes.get('exact ' + CONN_ROUTE_TEST)
  const res = mockResponse()
  await route.handler(mockRequest({ body: '{}' }), res, owner)
  assert.equal(res.statusCode, 400)
  assert.ok(JSON.parse(res.body).message.includes('alias'))
}

// test：非 owner → 403
{
  const route = webServer.routes.get('exact ' + CONN_ROUTE_TEST)
  const res = mockResponse()
  await route.handler(mockRequest({ body: JSON.stringify({ alias: 'alpha' }) }), res, { principal: { kind: 'peer' } })
  assert.equal(res.statusCode, 403)
}

// hostkey：缺 alias → 400
{
  const route = webServer.routes.get('exact ' + CONN_ROUTE_HOSTKEY)
  const res = mockResponse()
  await route.handler(mockRequest({ body: '{}' }), res, owner)
  assert.equal(res.statusCode, 400)
}

// hostkey：未知档案 → 400
{
  const route = webServer.routes.get('exact ' + CONN_ROUTE_HOSTKEY)
  const res = mockResponse()
  await route.handler(mockRequest({ body: JSON.stringify({ alias: 'ghost' }) }), res, owner)
  assert.equal(res.statusCode, 400)
  assert.ok(JSON.parse(res.body).message.includes('ghost'))
}

// hostkey：show 未记录 → recorded=null, pending=null, mode=unrecorded
{
  const route = webServer.routes.get('exact ' + CONN_ROUTE_HOSTKEY)
  const res = mockResponse()
  await route.handler(mockRequest({ body: JSON.stringify({ alias: 'alpha', action: 'show' }) }), res, owner)
  assert.equal(res.statusCode, 200)
  const data = JSON.parse(res.body)
  assert.equal(data.ok, true)
  assert.equal(data.recorded, null)
  assert.equal(data.pending, null)
  assert.equal(data.mode, 'unrecorded')
}

// hostkey：confirm 流程 —— 先有 pending，填入一致指纹 → 升级为 recorded。
{
  const fp = 'SHA256:confirmtest0123456789abcdef'
  const records = new Map([['dsh-ssh/hostkey-alpha', {
    kind: 'grant', payload: { fingerprint: fp, host: '10.0.0.1', port: 22, status: 'pending' },
  }]])
  const creds = {
    async readRecord(k) { return records.get(k) || null },
    async modifyRecord(k, f) { records.set(k, f(records.get(k) || null)) },
    async deleteRecord(k) { records.delete(k) },
    async resolve() { return undefined },
  }
  const ctxH = makeCtx()
  const wsH = { routes: new Map(), register(r) { this.routes.set(r.kind + ' ' + r.path, r); return () => {} } }
  registerConnectionRoutes(ctxH, manager, wsH, { credentials: creds, getProfiles: () => testProfiles })
  const route = wsH.routes.get('exact ' + CONN_ROUTE_HOSTKEY)

  // show → pending
  let res = mockResponse()
  await route.handler(mockRequest({ body: JSON.stringify({ alias: 'alpha', action: 'show' }) }), res, owner)
  let data = JSON.parse(res.body)
  assert.equal(data.mode, 'pending')
  assert.equal(data.pending, fp)

  // confirm 缺指纹 → 400
  res = mockResponse()
  await route.handler(mockRequest({ body: JSON.stringify({ alias: 'alpha', action: 'confirm' }) }), res, owner)
  assert.equal(res.statusCode, 400)

  // confirm 错误指纹 → 400，未升级
  res = mockResponse()
  await route.handler(mockRequest({ body: JSON.stringify({ alias: 'alpha', action: 'confirm', fingerprint: 'SHA256:wrong' }) }), res, owner)
  assert.equal(res.statusCode, 400)
  assert.equal(records.get('dsh-ssh/hostkey-alpha').payload.status, 'pending', '错误指纹后仍为 pending')
  assert.equal(records.get('dsh-ssh/hostkey-alpha').kind, 'grant', 'kind 始终合法')

  // confirm 正确指纹 → 200，升级为 recorded
  res = mockResponse()
  await route.handler(mockRequest({ body: JSON.stringify({ alias: 'alpha', action: 'confirm', fingerprint: fp }) }), res, owner)
  assert.equal(res.statusCode, 200)
  data = JSON.parse(res.body)
  assert.equal(data.mode, 'known')
  assert.equal(data.recorded, fp)
  assert.equal(data.pending, null)
  assert.equal(records.get('dsh-ssh/hostkey-alpha').kind, 'grant')
}

// hostkey：非 owner → 403
{
  const route = webServer.routes.get('exact ' + CONN_ROUTE_HOSTKEY)
  const res = mockResponse()
  await route.handler(mockRequest({ body: JSON.stringify({ alias: 'alpha' }) }), res, { principal: { kind: 'peer' } })
  assert.equal(res.statusCode, 403)
}

console.log('test-connection-routes: all assertions passed')
