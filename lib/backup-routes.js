// Host 侧 HTTP 路由：让插件配置卡（浏览器）调 Host 的备份服务。
// 明文凭据只在 Host 内流转；浏览器只拿到加密后的备份文本或摘要，
// 因此不能用 Client 的 remote.credentials（它读不到 value）。
const MAX_BODY_BYTES = 8 * 1024 * 1024

export const BACKUP_ROUTE_EXPORT = '/dsh-ssh/backup/export'
export const BACKUP_ROUTE_PREVIEW = '/dsh-ssh/backup/preview'
export const BACKUP_ROUTE_IMPORT = '/dsh-ssh/backup/import'

export function sendJson(res, status, payload) {
  res.statusCode = status
  res.setHeader('content-type', 'application/json; charset=utf-8')
  res.setHeader('cache-control', 'no-store')
  res.end(JSON.stringify(payload))
}

function sendMethodNotAllowed(res, allow) {
  res.statusCode = 405
  res.setHeader('allow', allow)
  res.end()
}

// 有界读取请求体。超限时把流 drain 掉，返回 { tooLarge: true }；
// 读取出错则抛异常，让调用方区分「413 体积超限」与「400 非法 JSON」。
async function readBoundedBody(req) {
  const chunks = []
  let size = 0
  for await (const chunk of req) {
    size += chunk.byteLength
    if (size > MAX_BODY_BYTES) {
      req.resume()
      return { tooLarge: true }
    }
    chunks.push(chunk)
  }
  return { text: Buffer.concat(chunks, size).toString('utf8') }
}

function parseBody(text) {
  if (!text) return null
  try {
    const body = JSON.parse(text)
    return body && typeof body === 'object' && !Array.isArray(body) ? body : null
  } catch {
    return null
  }
}

export async function postJson(req, res, peer, handler) {
  if (peer?.principal?.kind !== 'owner') {
    sendJson(res, 403, { code: 'forbidden', message: 'owner access required' })
    return
  }
  if (req.method !== 'POST') {
    sendMethodNotAllowed(res, 'POST')
    return
  }
  const essence = String(req.headers['content-type'] || '').split(';', 1)[0].trim().toLowerCase()
  if (essence !== 'application/json') {
    sendJson(res, 415, { code: 'unsupported-media-type', message: 'content-type must be application/json' })
    return
  }
  let raw
  try {
    raw = await readBoundedBody(req)
  } catch {
    sendJson(res, 400, { code: 'bad-request', message: 'request body unreadable' })
    return
  }
  if (raw.tooLarge) {
    sendJson(res, 413, { code: 'payload-too-large', message: 'request body is too large' })
    return
  }
  const body = parseBody(raw.text)
  if (body === null) {
    sendJson(res, 400, { code: 'bad-request', message: 'request body must be a JSON object' })
    return
  }
  try {
    await handler(body, res)
  } catch (error) {
    sendJson(res, 400, { code: 'bad-request', message: error?.message || String(error) })
  }
}

export function registerBackupRoutes(ctx, backupService, webServer) {
  if (!webServer || typeof webServer.register !== 'function') return
  ctx.effect(() => webServer.register({
    kind: 'exact',
    auth: 'required',
    path: BACKUP_ROUTE_EXPORT,
    handler: (req, res, peer) => postJson(req, res, peer, async (body, out) => {
      const text = await backupService.exportBackup(body.password)
      sendJson(out, 200, { ok: true, text })
    }),
  }), 'dsh-ssh: POST ' + BACKUP_ROUTE_EXPORT)

  ctx.effect(() => webServer.register({
    kind: 'exact',
    auth: 'required',
    path: BACKUP_ROUTE_PREVIEW,
    handler: (req, res, peer) => postJson(req, res, peer, async (body, out) => {
      if (typeof body.backup !== 'string') throw new Error('缺少备份内容 backup')
      const info = backupService.previewBackup(body.backup, body.password)
      sendJson(out, 200, { ok: true, ...info })
    }),
  }), 'dsh-ssh: POST ' + BACKUP_ROUTE_PREVIEW)

  ctx.effect(() => webServer.register({
    kind: 'exact',
    auth: 'required',
    path: BACKUP_ROUTE_IMPORT,
    handler: (req, res, peer) => postJson(req, res, peer, async (body, out) => {
      if (typeof body.backup !== 'string') throw new Error('缺少备份内容 backup')
      const result = await backupService.importBackup(body.backup, body.password)
      sendJson(out, 200, { ok: true, ...result })
    }),
  }), 'dsh-ssh: POST ' + BACKUP_ROUTE_IMPORT)
}
