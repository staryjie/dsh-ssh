// Host 侧 HTTP 路由：让右侧栏连接面板读取当前会话的连接并续期/断开。
// 凭据不参与这些操作；所有操作都按 sessionId（== agent.id）做归属校验。
import { postJson, sendJson } from './backup-routes.js'
import { readCredential } from './credentials.js'
import {
  createHostKeyGate, readKnownHostKey, readPendingHostKey, deleteKnownHostKey,
  confirmHostKey, normalizeFingerprint,
} from './hostkeys.js'

export const CONN_ROUTE_LIST = '/dsh-ssh/connections/list'
export const CONN_ROUTE_RENEW = '/dsh-ssh/connections/renew'
export const CONN_ROUTE_DISCONNECT = '/dsh-ssh/connections/disconnect'
export const CONN_ROUTE_TEST = '/dsh-ssh/connections/test'
export const CONN_ROUTE_HOSTKEY = '/dsh-ssh/connections/hostkey'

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

export function registerConnectionRoutes(ctx, manager, webServer, { credentials, getProfiles } = {}) {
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

  // 配置卡「测试连接」：只探测连通性，不建立受管连接。
  // 弹窗可传临时 profile + 临时 credential（仅本次探测、不落盘）；未传的凭据字段沿用已保存值。
  ctx.effect(() => webServer.register({
    kind: 'exact',
    auth: 'required',
    path: CONN_ROUTE_TEST,
    handler: (req, res, peer) => postJson(req, res, peer, async (body, out) => {
      const alias = typeof body.alias === 'string' ? body.alias.trim() : ''
      if (!alias) throw new Error('缺少档案别名 alias')
      const profiles = getProfiles ? getProfiles() : {}
      const saved = profiles[alias]
      let profile
      if (body.profile && typeof body.profile === 'object') {
        // 测试尚未保存的档案：用弹窗当前字段构造档案，不写回配置。
        const p = body.profile
        const host = typeof p.host === 'string' ? p.host.trim() : ''
        const username = typeof p.username === 'string' ? p.username.trim() : ''
        const port = Number(p.port)
        if (!host || !username || !Number.isInteger(port) || port < 1 || port > 65535) {
          throw new Error('档案信息不完整：请填写主机、端口和用户名')
        }
        profile = {
          alias,
          host,
          port,
          username,
          auth: p.auth === 'privateKey' ? 'privateKey' : 'password',
          hostKey: typeof p.hostKey === 'string' ? p.hostKey.trim() : '',
        }
      } else {
        profile = saved
        if (!profile) throw new Error(`未知档案「${alias}」`)
      }
      if (!credentials) throw new Error('凭据服务不可用')
      // 先读已保存凭据（编辑时留空即沿用），再用弹窗填了的字段覆盖；临时值只在内存使用，绝不写回。
      let credential = (await readCredential(credentials, alias)) || {}
      if (body.credential && typeof body.credential === 'object') {
        credential = Object.assign({}, credential)
        for (const k of ['password', 'privateKey', 'privateKeyPath', 'passphrase']) {
          if (typeof body.credential[k] === 'string' && body.credential[k]) {
            credential[k] = body.credential[k]
          }
        }
      }
      try {
        const gate = createHostKeyGate(credentials, profile)
        try {
          const result = await manager.testConnection({ profile, credential, hostVerifier: gate.verifier })
          sendJson(out, 200, { ok: true, ...result, hostKey: gate.describe() })
        } catch (verifyError) {
          gate.throwIfMismatch(verifyError)
        }
      } catch (error) {
        // 探测失败是正常的业务结果（非请求错误），仍以 200 返回，让 UI 显示可读原因。
        sendJson(out, 200, { ok: false, host: profile.host, port: profile.port, error: error?.message || String(error) })
      }
    }),
  }), 'dsh-ssh: POST ' + CONN_ROUTE_TEST)

  // 配置卡「查看/清除已记录指纹」：只按配置里存在的档案操作，避免探测任意键。
  ctx.effect(() => webServer.register({
    kind: 'exact',
    auth: 'required',
    path: CONN_ROUTE_HOSTKEY,
    handler: (req, res, peer) => postJson(req, res, peer, async (body, out) => {
      if (typeof body.alias !== 'string' || !body.alias.trim()) throw new Error('缺少档案别名 alias')
      const alias = body.alias.trim()
      const profiles = getProfiles ? getProfiles() : {}
      const profile = profiles[alias]
      if (!profile) throw new Error(`未知档案「${alias}」`)
      const action = ['clear', 'confirm'].includes(body.action) ? body.action : 'show'
      if (action === 'clear') {
        await deleteKnownHostKey(credentials, profile.alias)
      } else if (action === 'confirm') {
        if (typeof body.fingerprint !== 'string' || !body.fingerprint.trim()) throw new Error('缺少指纹 fingerprint')
        await confirmHostKey(credentials, profile.alias, body.fingerprint.trim())
      }
      const known = await readKnownHostKey(credentials, profile.alias)
      const pending = await readPendingHostKey(credentials, profile.alias)
      const pinned = profile.hostKey || profile.pinnedFingerprint || ''
      sendJson(out, 200, {
        ok: true,
        recorded: known ? normalizeFingerprint(known.fingerprint) : null,
        pending: pending ? normalizeFingerprint(pending.fingerprint) : null,
        pinned: pinned ? normalizeFingerprint(pinned) : null,
        mode: pinned ? 'pinned' : (known ? 'known' : (pending ? 'pending' : 'unrecorded')),
      })
    }),
  }), 'dsh-ssh: POST ' + CONN_ROUTE_HOSTKEY)
}
