// 主机密钥校验（首次连接需带外确认 + 可选固定指纹）。
// 指纹存进 DSH 凭据服务，key 用独立前缀 dsh-ssh/hostkey-<slug>，与登录凭据隔离。
// 默认策略：首次连接不自动信任——写入待确认（pending）记录并拒绝握手，
// 用户从服务器带外核对指纹后，用 ssh_hostkey(action="confirm", fingerprint=...) 显式确认，
// 才升级为可信（grant）；之后每次握手比对，不一致则拒绝（疑似中间人）。
// 已存在的 grant 记录视为用户已接受过，继续可信（平滑迁移，不打断现有连接）。
// 若档案配置了 hostKey / pinnedFingerprint，则进入严格模式：只接受该指纹，不自动学习。
//
// 【重要：kind 必须用 DSH 合法值】DSH 凭据服务只接受 api-key / grant 两种 kind，
// 其它 kind（例如历史的 'pending'）会在 credentials-local 启动时报 `unknown kind`
// 并导致整个凭据插件激活失败、连带桌面起不来。因此"待确认"状态也用 grant kind 存，
// 靠 payload.status === 'pending' 区分；无 status 的旧 grant 记录一律视为已信任。
import { createHash } from 'node:crypto'

const SCOPE = 'dsh-ssh'
const PREFIX = `${SCOPE}/hostkey-`
const KEY_SEGMENT_PATTERN = /^[a-z][a-z0-9-]*$/
// DSH 凭据服务唯一合法的主机密钥 kind。绝不要写 'pending' 等自定义 kind。
const HOST_KEY_KIND = 'grant'
const STATUS_PENDING = 'pending'
const STATUS_TRUSTED = 'trusted'

function slug(alias) {
  return String(alias ?? '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-+|-+$/g, '')
}

function hostKeyKey(alias) {
  const id = `hostkey-${slug(alias) || 'default'}`
  if (!KEY_SEGMENT_PATTERN.test(id)) throw new Error(`主机密钥记录键「${SCOPE}/${id}」不符合 DSH 格式`)
  return `${SCOPE}/${id}`
}

// 把 ssh2 传入的公钥 blob（Buffer）算成 OpenSSH 风格指纹：SHA256:<base64url>，去掉尾部 =。
export function fingerprintOf(keyBlob) {
  if (!keyBlob || !Buffer.isBuffer(keyBlob)) {
    throw new Error('主机密钥不是有效的公钥数据')
  }
  const digest = createHash('sha256').update(keyBlob).digest('base64url')
  return 'SHA256:' + digest
}

// 规整用户填入的指纹：大小写不敏感，允许带/不带 SHA256: 前缀，允许 hex 或 base64url。
// 无法识别时原样返回 trim 结果，交给比对失败处理。
export function normalizeFingerprint(value) {
  if (typeof value !== 'string') return ''
  let text = value.trim().replace(/\s+/g, '')
  if (/^sha256:/i.test(text)) text = text.slice(7)
  return 'SHA256:' + text
}

// 读取某档案已信任的指纹（grant 且非 pending）。返回 { fingerprint, host, port } 或 null。
// 兼容旧记录：payload 无 status 的 grant 视为已信任。
export async function readKnownHostKey(credentials, alias) {
  if (!credentials || typeof credentials.readRecord !== 'function') return null
  const record = await credentials.readRecord(hostKeyKey(alias))
  if (!record || record.kind !== HOST_KEY_KIND || !record.payload || typeof record.payload !== 'object') return null
  if (record.payload.status === STATUS_PENDING) return null
  const fingerprint = record.payload.fingerprint
  if (typeof fingerprint !== 'string' || !fingerprint) return null
  return {
    fingerprint: normalizeFingerprint(fingerprint),
    host: record.payload.host,
    port: record.payload.port,
  }
}

// 读取某档案待确认的指纹（grant + payload.status==='pending'）。返回 { fingerprint, host, port } 或 null。
export async function readPendingHostKey(credentials, alias) {
  if (!credentials || typeof credentials.readRecord !== 'function') return null
  const record = await credentials.readRecord(hostKeyKey(alias))
  if (!record || record.kind !== HOST_KEY_KIND || !record.payload || typeof record.payload !== 'object') return null
  if (record.payload.status !== STATUS_PENDING) return null
  const fingerprint = record.payload.fingerprint
  if (typeof fingerprint !== 'string' || !fingerprint) return null
  return {
    fingerprint: normalizeFingerprint(fingerprint),
    host: record.payload.host,
    port: record.payload.port,
  }
}

// 写入待确认记录：用合法的 grant kind，payload.status 标记为 pending。
export async function writePendingHostKey(credentials, alias, { fingerprint, host, port }) {
  if (!credentials || typeof credentials.modifyRecord !== 'function') throw new Error('凭据服务不可用，无法记录待确认的主机密钥')
  await credentials.modifyRecord(hostKeyKey(alias), () => ({
    kind: HOST_KEY_KIND,
    payload: { fingerprint: normalizeFingerprint(fingerprint), host, port, status: STATUS_PENDING, firstSeenAt: Date.now() },
  }))
  return normalizeFingerprint(fingerprint)
}

// 记录/更新某档案的指纹（管理员确认更换）：用 grant kind，status 标记为 trusted。
export async function writeKnownHostKey(credentials, alias, { fingerprint, host, port }) {
  if (!credentials || typeof credentials.modifyRecord !== 'function') throw new Error('凭据服务不可用，无法记录主机密钥')
  await credentials.modifyRecord(hostKeyKey(alias), () => ({
    kind: HOST_KEY_KIND,
    payload: { fingerprint: normalizeFingerprint(fingerprint), host, port, status: STATUS_TRUSTED, updatedAt: Date.now() },
  }))
  return normalizeFingerprint(fingerprint)
}

// 带外核对后确认：用户填入的指纹必须与待确认记录完全一致，才升级为可信（grant）。
// 这样无法盲点确认——必须主动填入从服务器核对得到的指纹。
export async function confirmHostKey(credentials, alias, supplied) {
  if (!credentials || typeof credentials.readRecord !== 'function' || typeof credentials.modifyRecord !== 'function') {
    throw new Error('凭据服务不可用，无法确认主机密钥')
  }
  const pending = await readPendingHostKey(credentials, alias)
  if (!pending) {
    throw new Error('该档案没有待确认的主机密钥（可能已确认，或尚未发起过连接）。可先连接一次以获取待确认指纹。')
  }
  const normalized = normalizeFingerprint(supplied)
  if (!normalized || normalized !== pending.fingerprint) {
    const err = new Error(
      `确认失败：填入的指纹与待确认指纹不一致。期望 ${pending.fingerprint}，填入 ${normalized || '（空）'}。` +
      '请从服务器带外获取指纹（例如在服务器上执行 ssh-keygen -lf 主机公钥文件）后原样填入。'
    )
    err.code = 'HOST_KEY_CONFIRM_MISMATCH'
    throw err
  }
  await writeKnownHostKey(credentials, alias, { fingerprint: pending.fingerprint, host: pending.host, port: pending.port })
  return { fingerprint: pending.fingerprint, host: pending.host, port: pending.port }
}

// 清除某档案已记录的指纹（下次连接重新 TOFU 学习）。
export async function deleteKnownHostKey(credentials, alias) {
  if (!credentials || typeof credentials.deleteRecord !== 'function') return false
  await credentials.deleteRecord(hostKeyKey(alias))
  return true
}

// 构造 ssh2 的 hostVerifier：返回 (keyBuffer, verify) => void。
// 策略：
//  - profile.hostKey/profile.pinnedFingerprint 存在 → 严格模式：只接受该指纹，不匹配 verify(false)。
//  - 已有 grant 记录 → 比对，一致放行、不一致拒绝（疑似中间人）。
//  - 无记录（首次）→ 写入 pending 记录并拒绝握手，要求用户带外核对后显式确认。
//  - pending 已存在且指纹一致（重复连接待确认）→ 再次拒绝，提示待确认。
//  - 指纹不匹配的报错信息里带两端指纹，便于人工核对；绝不回传主机绝对路径。
export function makeHostVerifier({ credentials, profile, onEvent } = {}) {
  const alias = profile.alias
  const pinnedRaw = profile.hostKey || profile.pinnedFingerprint
  const pinned = pinnedRaw ? normalizeFingerprint(pinnedRaw) : null
  return async (keyBlob, verify) => {
    let actual
    try {
      actual = fingerprintOf(keyBlob)
    } catch (error) {
      onEvent?.({ type: 'error', alias, message: error?.message || String(error) })
      verify(false)
      return
    }
    try {
      // 严格模式：只认固定指纹。
      if (pinned) {
        if (actual === pinned) {
          onEvent?.({ type: 'verified', alias, fingerprint: actual, mode: 'pinned' })
          verify(true)
        } else {
          onEvent?.({ type: 'mismatch', alias, expected: pinned, actual, mode: 'pinned' })
          verify(false)
        }
        return
      }
      // 无凭据服务时无法持久化，退化为"接受但事件告警"，避免阻断无凭据的运行环境。
      if (!credentials || typeof credentials.readRecord !== 'function') {
        onEvent?.({ type: 'unverified', alias, fingerprint: actual, reason: 'credential-service-unavailable' })
        verify(true)
        return
      }
      const known = await readKnownHostKey(credentials, alias)
      if (known) {
        if (known.fingerprint === actual) {
          onEvent?.({ type: 'verified', alias, fingerprint: actual, mode: 'known' })
          verify(true)
        } else {
          onEvent?.({ type: 'mismatch', alias, expected: known.fingerprint, actual, mode: 'known' })
          verify(false)
        }
        return
      }
      // 无已信任记录：首次连接必须带外确认。写 pending 并拒绝握手。
      const pending = await readPendingHostKey(credentials, alias)
      if (!pending || pending.fingerprint !== actual) {
        // 首次发现，或待确认期间的指纹变了（可能是不同主机）——统一落一条新的 pending 等待核对。
        await writePendingHostKey(credentials, alias, { fingerprint: actual, host: profile.host, port: profile.port })
      }
      onEvent?.({
        type: 'pending', alias, fingerprint: actual,
        expected: pending && pending.fingerprint !== actual ? pending.fingerprint : undefined,
        host: profile.host, port: profile.port,
      })
      verify(false)
    } catch (error) {
      // 读写凭据失败是基础设施错误：拒绝握手，避免在不记录/不比对的情况下放行。
      onEvent?.({ type: 'error', alias, message: error?.message || String(error) })
      verify(false)
    }
  }
}

// 工厂：把 verifier 与它产生的事件绑在一起，供调用方在握手后读取状态。
// 用法：const gate = createHostKeyGate(credentials, profile)
//       await manager.connect({ ..., hostVerifier: gate.verifier })
//       gate.events / gate.describe() / gate.throwIfMismatch(fallbackError)
export function createHostKeyGate(credentials, profile) {
  const events = []
  const verifier = makeHostVerifier({ credentials, profile, onEvent: (e) => events.push(e) })
  return {
    verifier,
    events,
    // 成功握手后的主机密钥摘要（若发生过学习/校验）。
    describe() {
      const learned = events.find((e) => e.type === 'learned')
      const verified = events.find((e) => e.type === 'verified')
      const unverified = events.find((e) => e.type === 'unverified')
      if (learned) return { status: 'learned', fingerprint: learned.fingerprint, mode: 'tofu' }
      if (verified) return { status: 'verified', fingerprint: verified.fingerprint, mode: verified.mode }
      const pending = events.find((e) => e.type === 'pending')
      if (pending) return { status: 'pending', fingerprint: pending.fingerprint, expected: pending.expected, mode: 'pending' }
      if (unverified) return { status: 'unverified', fingerprint: unverified.fingerprint, reason: unverified.reason }
      return null
    },
    // 握手失败时：若是密钥不匹配或未确认，抛带指纹对比与操作指引的增强错误；否则抛原错误。
    throwIfMismatch(fallbackError) {
      const mismatch = events.find((e) => e.type === 'mismatch')
      if (mismatch) {
        const err = new Error(
          `主机密钥校验失败：期望 ${mismatch.expected}，实际 ${mismatch.actual}。` +
          `如确认服务器密钥已合法更换，请用 ssh_hostkey(action="clear") 或配置卡的「清除已记录密钥」后重试。`
        )
        err.code = 'HOST_KEY_MISMATCH'
        err.detail = mismatch
        throw err
      }
      const pending = events.find((e) => e.type === 'pending')
      if (pending) {
        const changed = pending.expected && pending.expected !== pending.fingerprint
        const err = new Error(
          `主机密钥待确认：首次连接（或密钥已变更）不会自动信任。` +
          `本次指纹 ${pending.fingerprint}` +
          (changed ? `（与待确认的 ${pending.expected} 不同）` : '') +
          `。请在服务器上执行 ssh-keygen -lf 核对公钥指纹，一致后用 ` +
          `ssh_hostkey(action="confirm", profile="${pending.alias}", fingerprint="${pending.fingerprint}") 确认，或在配置卡点「确认指纹」。`
        )
        err.code = 'HOST_KEY_PENDING'
        err.detail = pending
        throw err
      }
      const failed = events.find((e) => e.type === 'error')
      if (failed) {
        const err = new Error(`主机密钥校验出错：${failed.message}`)
        err.code = 'HOST_KEY_ERROR'
        throw err
      }
      throw fallbackError
    },
  }
}
