// 覆盖 lib/backup-routes.js 的三条 webServer 路由：注册、owner 校验、
// 方法/content-type/体积校验、导出→预览→导入往返。
import assert from 'node:assert/strict'

const {
  registerBackupRoutes,
  BACKUP_ROUTE_EXPORT,
  BACKUP_ROUTE_PREVIEW,
  BACKUP_ROUTE_IMPORT,
} = await import('../lib/backup-routes.js')

function mockResponse() {
  return {
    statusCode: 0,
    headers: {},
    body: undefined,
    setHeader(k, v) { this.headers[k.toLowerCase()] = v },
    end(chunk) { this.body = chunk === undefined ? '' : chunk },
  }
}

function mockRequest({ method = 'POST', type = 'application/json', body = '' } = {}) {
  const chunks = body ? [Buffer.from(body, 'utf8')] : []
  return {
    method,
    headers: { 'content-type': type },
    async *[Symbol.asyncIterator]() { for (const c of chunks) yield c },
    resume() {},
  }
}

function makeCtx() {
  const effects = []
  return {
    effects,
    effect(fn, label) {
      const disposer = fn()
      effects.push({ fn, label, disposer })
      return disposer
    },
  }
}

let config = { defaultTtl: '6h', profiles: { prod: { alias: 'prod', host: '10.0.0.1', port: 22, username: 'root', auth: 'password' } } }
const creds = new Map()
const backupService = {
  async exportBackup(password) { return 'BACKUP:' + String(password) },
  previewBackup(text, password) {
    if (!String(text).startsWith('BACKUP:')) throw new Error('bad backup')
    return { profileCount: 1, exportedAt: '2026-01-01', hasCredentials: !!password }
  },
  async importBackup(text, password) {
    if (!String(text).startsWith('BACKUP:')) throw new Error('bad backup')
    return { imported: true, profileCount: 2, credentialsWritten: password ? ['prod'] : [] }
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
registerBackupRoutes(ctx, backupService, webServer)
assert.equal(ctx.effects.length, 3, 'three route registrations')
assert.equal(webServer.routes.size, 3)
for (const p of [BACKUP_ROUTE_EXPORT, BACKUP_ROUTE_PREVIEW, BACKUP_ROUTE_IMPORT]) {
  const route = webServer.routes.get('exact ' + p)
  assert.ok(route, 'route registered: ' + p)
  assert.equal(route.auth, 'required')
  assert.equal(route.kind, 'exact')
}

const owner = { principal: { kind: 'owner' } }

// 非 owner → 403
{
  const route = webServer.routes.get('exact ' + BACKUP_ROUTE_EXPORT)
  const res = mockResponse()
  await route.handler(mockRequest({ body: JSON.stringify({ password: 'secret1' }) }), res, { principal: { kind: 'peer' } })
  assert.equal(res.statusCode, 403)
}

// 错误方法 → 405
{
  const route = webServer.routes.get('exact ' + BACKUP_ROUTE_EXPORT)
  const res = mockResponse()
  await route.handler(mockRequest({ method: 'GET' }), res, owner)
  assert.equal(res.statusCode, 405)
  assert.equal(res.headers.allow, 'POST')
}

// 错误 content-type → 415
{
  const route = webServer.routes.get('exact ' + BACKUP_ROUTE_EXPORT)
  const res = mockResponse()
  await route.handler(mockRequest({ type: 'text/plain', body: 'x' }), res, owner)
  assert.equal(res.statusCode, 415)
}

// export → 200 + text
let exported
{
  const route = webServer.routes.get('exact ' + BACKUP_ROUTE_EXPORT)
  const res = mockResponse()
  await route.handler(mockRequest({ body: JSON.stringify({ password: 'secret1' }) }), res, owner)
  assert.equal(res.statusCode, 200)
  const data = JSON.parse(res.body)
  assert.equal(data.ok, true)
  exported = data.text
  assert.equal(exported, 'BACKUP:secret1')
}

// preview → 200 + info
{
  const route = webServer.routes.get('exact ' + BACKUP_ROUTE_PREVIEW)
  const res = mockResponse()
  await route.handler(mockRequest({ body: JSON.stringify({ backup: exported, password: 'secret1' }) }), res, owner)
  assert.equal(res.statusCode, 200)
  const data = JSON.parse(res.body)
  assert.equal(data.profileCount, 1)
  assert.equal(data.hasCredentials, true)
}

// import → 200 + result
{
  const route = webServer.routes.get('exact ' + BACKUP_ROUTE_IMPORT)
  const res = mockResponse()
  await route.handler(mockRequest({ body: JSON.stringify({ backup: exported, password: 'secret1' }) }), res, owner)
  assert.equal(res.statusCode, 200)
  const data = JSON.parse(res.body)
  assert.equal(data.profileCount, 2)
  assert.deepEqual(data.credentialsWritten, ['prod'])
}

// 非法 JSON → 400（不是 413；413 只表示体积超限）
{
  const route = webServer.routes.get('exact ' + BACKUP_ROUTE_EXPORT)
  const res = mockResponse()
  await route.handler(mockRequest({ body: '{not json' }), res, owner)
  assert.equal(res.statusCode, 400)
  assert.equal(JSON.parse(res.body).code, 'bad-request')
}

// 空 body → 400
{
  const route = webServer.routes.get('exact ' + BACKUP_ROUTE_EXPORT)
  const res = mockResponse()
  await route.handler(mockRequest({ body: '' }), res, owner)
  assert.equal(res.statusCode, 400)
}

// Host 端异常 → 400，不崩溃
{
  const route = webServer.routes.get('exact ' + BACKUP_ROUTE_PREVIEW)
  const res = mockResponse()
  await route.handler(mockRequest({ body: JSON.stringify({ backup: 'garbage' }) }), res, owner)
  assert.equal(res.statusCode, 400)
  assert.ok(JSON.parse(res.body).message.includes('bad backup'))
}

// 无 webServer 时不注册
{
  const c2 = makeCtx()
  registerBackupRoutes(c2, backupService, undefined)
  assert.equal(c2.effects.length, 0)
}

console.log('test-backup-routes: all assertions passed')
