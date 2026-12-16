// Host 侧 HTTP 路由：让配置卡的「审计日志」弹窗读取本机 JSONL 记录。
// 只开放只读查询；写入仍只由 Host 工具链完成，浏览器不接触日志文件路径。
import { postJson, sendJson } from './backup-routes.js'

export const AUDIT_ROUTE_READ = '/dsh-ssh/audit/read'

// 只放行审计服务认识的字段，避免把任意对象透传进去。
function readQuery(body) {
  const query = {}
  for (const key of ['agentId', 'alias', 'event']) {
    if (typeof body[key] === 'string' && body[key].trim()) query[key] = body[key].trim()
  }
  // 类别筛选：events 为事件类型数组，只放行非空字符串，去重后交给 audit.read。
  if (Array.isArray(body.events)) {
    const events = []
    for (const e of body.events) {
      if (typeof e === 'string' && e.trim() && events.indexOf(e.trim()) < 0) events.push(e.trim())
    }
    if (events.length > 0) query.events = events
  }
  if (Number.isFinite(body.limit)) query.limit = body.limit
  if (Number.isFinite(body.offset)) query.offset = body.offset
  return query
}

export function registerAuditRoutes(ctx, audit, webServer) {
  if (!webServer || typeof webServer.register !== 'function') return
  ctx.effect(() => webServer.register({
    kind: 'exact',
    auth: 'required',
    path: AUDIT_ROUTE_READ,
    handler: (req, res, peer) => postJson(req, res, peer, async (body, out) => {
      const entries = await audit.read(readQuery(body))
      sendJson(out, 200, { ok: true, entries })
    }),
  }), 'dsh-ssh: POST ' + AUDIT_ROUTE_READ)
}
