// Host 侧 HTTP 路由：让右侧栏连接面板读取当前会话的连接并续期/断开。
// 凭据不参与这些操作；所有操作都按 sessionId（== agent.id）做归属校验。
import { postJson, sendJson } from './backup-routes.js'

export const CONN_ROUTE_LIST = '/dsh-ssh/connections/list'
export const CONN_ROUTE_RENEW = '/dsh-ssh/connections/renew'
export const CONN_ROUTE_DISCONNECT = '/dsh-ssh/connections/disconnect'

// manager 的 entry 含 client/streams/timer，不能直接 JSON 化，取可序列化视图。
function toView(entry) {
  return {
    id: entry.id,
    alias: entry.alias,
    host: entry.host,
    port: entry.port,
    username: entry.username,
    ttlMs: entry.ttlMs,
    createdAt: entry.createdAt,
    expiresAt: entry.expiresAt,
    remainingMs: Math.max(0, entry.expiresAt - Date.now()),
  }
}

function requireSessionId(body) {
  if (typeof body.sessionId !== 'string' || !body.sessionId.trim()) {
    throw new Error('缺少会话身份 sessionId')
  }
  return body.sessionId.trim()
}

function requireId(body) {
  if (typeof body.id !== 'string' || !body.id) throw new Error('缺少连接 id')
  return body.id
}

export function registerConnectionRoutes(ctx, manager, webServer) {
  if (!webServer || typeof webServer.register !== 'function') return

  ctx.effect(() => webServer.register({
    kind: 'exact',
    auth: 'required',
    path: CONN_ROUTE_LIST,
    handler: (req, res, peer) => postJson(req, res, peer, async (body, out) => {
      const connections = manager.list(requireSessionId(body))
      sendJson(out, 200, { ok: true, connections })
    }),
  }), 'dsh-ssh: POST ' + CONN_ROUTE_LIST)

  ctx.effect(() => webServer.register({
    kind: 'exact',
    auth: 'required',
    path: CONN_ROUTE_RENEW,
    handler: (req, res, peer) => postJson(req, res, peer, async (body, out) => {
      const sessionId = requireSessionId(body)
      const entry = await manager.renew(requireId(body), sessionId, body.ttl)
      sendJson(out, 200, { ok: true, connection: toView(entry) })
    }),
  }), 'dsh-ssh: POST ' + CONN_ROUTE_RENEW)

  ctx.effect(() => webServer.register({
    kind: 'exact',
    auth: 'required',
    path: CONN_ROUTE_DISCONNECT,
    handler: (req, res, peer) => postJson(req, res, peer, async (body, out) => {
      const sessionId = requireSessionId(body)
      const id = requireId(body)
      manager.get(id, sessionId) // 归属校验：越权会抛错，不触碰别人的连接
      const removed = manager.disconnect(id)
      sendJson(out, 200, { ok: true, removed })
    }),
  }), 'dsh-ssh: POST ' + CONN_ROUTE_DISCONNECT)
}
