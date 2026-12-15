// 覆盖 lib/audit-routes.js：只读审计查询路由的注册、owner 校验、查询白名单。
import assert from 'node:assert/strict'

const { registerAuditRoutes, AUDIT_ROUTE_READ } = await import('../lib/audit-routes.js')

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

const captured = []
const audit = {
  async read(query) {
    captured.push(query)
    return [
      { ts: '2026-12-11T10:00:00.000Z', event: 'connect', alias: 'alpha', agentId: 's1', host: '10.0.0.1' },
      { ts: '2026-12-11T10:01:00.000Z', event: 'danger-blocked', agentId: 's1', command: 'rm -rf /' },
    ]
  },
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
registerAuditRoutes(ctx, audit, webServer)
assert.equal(ctx.effects.length, 1, 'one route registration')
const route = webServer.routes.get('exact ' + AUDIT_ROUTE_READ)
assert.ok(route, 'route registered')
assert.equal(route.kind, 'exact')
assert.equal(route.auth, 'required')

const owner = { principal: { kind: 'owner' } }

// 非 owner → 403
{
  const res = mockResponse()
  await route.handler(mockRequest({ body: '{}' }), res, { principal: { kind: 'peer' } })
  assert.equal(res.statusCode, 403)
}

// 正常读取 → 200，查询字段白名单放行
{
  const res = mockResponse()
  await route.handler(mockRequest({ body: JSON.stringify({ event: 'connect', limit: 50 }) }), res, owner)
  assert.equal(res.statusCode, 200)
  const data = JSON.parse(res.body)
  assert.equal(data.ok, true)
  assert.equal(data.entries.length, 2)
  assert.deepEqual(captured[captured.length - 1], { event: 'connect', limit: 50 })
}

// 未知字段不透传；非数字 limit 被忽略
{
  const res = mockResponse()
  await route.handler(mockRequest({
    body: JSON.stringify({ agentId: 's1', alias: 'alpha', evil: 'x', limit: 'x', offset: 20 }),
  }), res, owner)
  assert.equal(res.statusCode, 200)
  const q = captured[captured.length - 1]
  assert.deepEqual(q, { agentId: 's1', alias: 'alpha', offset: 20 })
  assert.equal(q.evil, undefined)
}

// 类别筛选：events 数组放行、去重、去空白；与 event 单选取交集
{
  const res = mockResponse()
  await route.handler(mockRequest({
    body: JSON.stringify({
      events: ['danger-prompt', 'danger-blocked', 'danger-prompt', ' ', 3],
      event: 'danger-blocked', limit: 50,
    }),
  }), res, owner)
  assert.equal(res.statusCode, 200)
  const q = captured[captured.length - 1]
  assert.deepEqual(q, {
    event: 'danger-blocked',
    events: ['danger-prompt', 'danger-blocked'],
    limit: 50,
  })
}

// events 全为空时不下发该字段
{
  const res = mockResponse()
  await route.handler(mockRequest({ body: JSON.stringify({ events: ['', '  ', 5] }) }), res, owner)
  assert.equal(res.statusCode, 200)
  const q = captured[captured.length - 1]
  assert.equal(q.events, undefined)
}

// webServer 缺失：注册跳过、不抛错
{
  const c = makeCtx()
  registerAuditRoutes(c, audit, undefined)
  assert.equal(c.effects.length, 0)
}

console.log('test-audit-routes: ok')
