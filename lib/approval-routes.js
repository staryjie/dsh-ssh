// Host 侧 HTTP 路由：把自建危险命令审批队列暴露给浏览器弹窗。
// list 只读查询待审批项；decide 只允许 owner 提交「允许一次 / 拒绝」。
// 复用 backup-routes 的 postJson（owner 鉴权 + 有界读 + content-type 校验）。
import { postJson, sendJson } from './backup-routes.js'

export const APPROVAL_ROUTE_LIST = '/dsh-ssh/approval/list'
export const APPROVAL_ROUTE_DECIDE = '/dsh-ssh/approval/decide'

function readId(body) {
  return typeof body?.id === 'string' && body.id.trim() ? body.id.trim() : ''
}

export function registerApprovalRoutes(ctx, gate, webServer) {
  if (!gate || !webServer || typeof webServer.register !== 'function') return
  ctx.effect(() => webServer.register({
    kind: 'exact',
    auth: 'required',
    path: APPROVAL_ROUTE_LIST,
    handler: (req, res, peer) => postJson(req, res, peer, async (_body, out) => {
      sendJson(out, 200, { ok: true, pending: gate.list() })
    }),
  }), 'dsh-ssh: POST ' + APPROVAL_ROUTE_LIST)

  ctx.effect(() => webServer.register({
    kind: 'exact',
    auth: 'required',
    path: APPROVAL_ROUTE_DECIDE,
    handler: (req, res, peer) => postJson(req, res, peer, async (body, out) => {
      const id = readId(body)
      if (!id) {
        sendJson(out, 400, { ok: false, message: '缺少审批 id' })
        return
      }
      const ok = gate.decide(id, body.outcome)
      sendJson(out, ok ? 200 : 400, {
        ok,
        message: ok ? undefined : '审批不存在、已处理或 outcome 非法',
      })
    }),
  }), 'dsh-ssh: POST ' + APPROVAL_ROUTE_DECIDE)
}
