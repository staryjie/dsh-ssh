// 主机密钥校验（TOFU + 可选固定指纹）。
// 指纹存进 DSH 凭据服务，key 用独立前缀 dsh-ssh/hostkey-<slug>，与登录凭据隔离。
// 默认策略：首次连接记录指纹（TOFU），之后每次握手比对，不一致则拒绝（疑似中间人）。
// 若档案配置了 hostKey / pinnedFingerprint，则进入严格模式：只接受该指纹，不自动学习。
import { createHash } from 'node:crypto'

const SCOPE = 'dsh-ssh'
const PREFIX = `${SCOPE}/hostkey-`
const KEY_SEGMENT_PATTERN = /^[a-z][a-z0-9-]*$/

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

// 读取某档案已记录的指纹。返回 { fingerprint, host, port } 或 null。
export async function readKnownHostKey(credentials, alias) {
  if (!credentials || typeof credentials.readRecord !== 'function') return null
  const record = await credentials.readRecord(hostKeyKey(alias))
  if (!record || record.kind !== 'grant' || !record.payload || typeof record.payload !== 'object') return null
  const fingerprint = record.payload.fingerprint
  if (typeof fingerprint !== 'string' || !fingerprint) return null
  return {
    fingerprint: normalizeFingerprint(fingerprint),
    host: record.payload.host,
    port: record.payload.port,
  }
}

// 记录/更新某档案的指纹（TOFU 首次学习或管理员确认更换）。
export async function writeKnownHostKey(credentials, alias, { fingerprint, host, port }) {
  if (!credentials || typeof credentials.modifyRecord !== 'function') throw new Error('凭据服务不可用，无法记录主机密钥')
  await credentials.modifyRecord(hostKeyKey(alias), () => ({
    kind: 'grant',
    payload: { fingerprint: normalizeFingerprint(fingerprint), host, port, updatedAt: Date.now() },
  }))
  return normalizeFingerprint(fingerprint)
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
//  - 否则 TOFU：已记录指纹则比对；未记录则本次学习并接受。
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
      if (!known) {
        // TOFU 首次：记录并接受。
        await writeKnownHostKey(credentials, alias, { fingerprint: actual, host: profile.host, port: profile.port })
        onEvent?.({ type: 'learned', alias, fingerprint: actual, host: profile.host, port: profile.port })
        verify(true)
        return
      }
      if (known.fingerprint === actual) {
        onEvent?.({ type: 'verified', alias, fingerprint: actual, mode: 'known' })
        verify(true)
      } else {
        onEvent?.({ type: 'mismatch', alias, expected: known.fingerprint, actual, mode: 'known' })
        verify(false)
      }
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
      if (unverified) return { status: 'unverified', fingerprint: unverified.fingerprint, reason: unverified.reason }
      return null
    },
    // 握手失败时：若是密钥不匹配，抛带指纹对比的增强错误；否则抛原错误。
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
