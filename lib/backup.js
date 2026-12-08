// 配置与凭据备份的核心逻辑（纯函数，不依赖 DSH 运行时）。
// GUI 与 Agent 工具共用本模块：Host 侧读明文凭据→加密→生成备份包；
// 导入时解析→校验→解密→合并。浏览器侧读不到明文凭据，故加解密必须在这里做。
import crypto from 'node:crypto'

export const BACKUP_FORMAT = 'dsh-ssh-backup'
export const BACKUP_VERSION = 1
const ALGORITHM = 'aes-256-gcm'
const KDF = 'pbkdf2-sha256'
const ITERATIONS = 210000
const KEY_LENGTH = 32
const SALT_LENGTH = 16
const IV_LENGTH = 12
const TAG_LENGTH = 16
const MAX_BACKUP_BYTES = 2 * 1024 * 1024

function assertPassword(password) {
  if (typeof password !== 'string' || password.length < 6) {
    throw new Error('备份密码必须是至少 6 个字符的字符串')
  }
  return password
}

function deriveKey(password, salt) {
  return crypto.pbkdf2Sync(Buffer.from(password, 'utf8'), salt, ITERATIONS, KEY_LENGTH, 'sha256')
}

// 把凭据对象加密成可放进 JSON 的元数据块。salt/iv/tag/ciphertext 都 base64。
export function encryptCredentials(credentials, password) {
  assertPassword(password)
  const payload = credentials && typeof credentials === 'object' && !Array.isArray(credentials)
    ? credentials : {}
  const salt = crypto.randomBytes(SALT_LENGTH)
  const iv = crypto.randomBytes(IV_LENGTH)
  const cipher = crypto.createCipheriv(ALGORITHM, deriveKey(password, salt), iv)
  const ciphertext = Buffer.concat([
    cipher.update(Buffer.from(JSON.stringify(payload), 'utf8')),
    cipher.final(),
  ])
  const tag = cipher.getAuthTag()
  return {
    algorithm: ALGORITHM,
    kdf: KDF,
    iterations: ITERATIONS,
    salt: salt.toString('base64'),
    iv: iv.toString('base64'),
    tag: tag.toString('base64'),
    ciphertext: ciphertext.toString('base64'),
  }
}

// 解密凭据块。密码错误或数据被篡改时 getAuthTag 校验会失败并抛错。
export function decryptCredentials(block, password) {
  assertPassword(password)
  if (!block || typeof block !== 'object') throw new Error('备份包中没有有效的凭据块')
  if (block.algorithm !== ALGORITHM || block.kdf !== KDF) {
    throw new Error(`不支持的凭据加密算法：${block.algorithm || '?'} / ${block.kdf || '?'}`)
  }
  const iterations = Number(block.iterations)
  if (!Number.isInteger(iterations) || iterations < 100000 || iterations > 1000000) {
    throw new Error(`凭据 KDF 迭代次数不合法：${block.iterations}`)
  }
  const salt = Buffer.from(block.salt || '', 'base64')
  const iv = Buffer.from(block.iv || '', 'base64')
  const tag = Buffer.from(block.tag || '', 'base64')
  const ciphertext = Buffer.from(block.ciphertext || '', 'base64')
  if (salt.length !== SALT_LENGTH || iv.length !== IV_LENGTH || tag.length !== TAG_LENGTH) {
    throw new Error('凭据块已损坏：salt / iv / tag 长度不对')
  }
  const decipher = crypto.createDecipheriv(ALGORITHM, deriveKey(password, salt), iv)
  decipher.setAuthTag(tag)
  let plaintext
  try {
    plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()])
  } catch (error) {
    throw new Error('备份密码错误，或凭据数据已被篡改')
  }
  let parsed
  try {
    parsed = JSON.parse(plaintext.toString('utf8'))
  } catch {
    throw new Error('凭据数据格式非法')
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('凭据数据格式非法')
  }
  return parsed
}

// 生成备份对象。password 为空则只导出配置（credentials 为 null）。
export function createBackup({ defaultTtl, profiles, credentials, password, now }) {
  const payload = {
    format: BACKUP_FORMAT,
    version: BACKUP_VERSION,
    exportedAt: (now ? new Date(now) : new Date()).toISOString(),
    config: {
      defaultTtl: typeof defaultTtl === 'string' && defaultTtl ? defaultTtl : '1h',
      profiles: profiles && typeof profiles === 'object' && !Array.isArray(profiles) ? profiles : {},
    },
    credentials: null,
  }
  const hasCredentials = credentials && typeof credentials === 'object' && Object.keys(credentials).length > 0
  if (hasCredentials) {
    if (!password) throw new Error('备份包含凭据时必须提供备份密码')
    payload.credentials = encryptCredentials(credentials, password)
  }
  return payload
}

// 序列化成可保存为文件的文本（末尾带换行）。
export function serializeBackup(payload) {
  return JSON.stringify(payload, null, 2) + '\n'
}

// 解析并严格校验备份文本；不解密凭据，以便先做预览/元数据检查。
export function parseBackup(text) {
  if (typeof text !== 'string' || !text.trim()) throw new Error('备份内容不能为空')
  if (Buffer.byteLength(text, 'utf8') > MAX_BACKUP_BYTES) throw new Error('备份文件超过 2 MiB 上限')
  let payload
  try {
    payload = JSON.parse(text)
  } catch {
    throw new Error('备份文件不是合法 JSON')
  }
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    throw new Error('备份文件格式非法')
  }
  if (payload.format !== BACKUP_FORMAT) throw new Error('这不是 dsh-ssh 备份文件')
  if (payload.version !== BACKUP_VERSION) {
    throw new Error(`不支持的备份版本：${payload.version}（当前支持 ${BACKUP_VERSION}）`)
  }
  const config = payload.config
  if (!config || typeof config !== 'object' || Array.isArray(config)) {
    throw new Error('备份文件缺少 config 段')
  }
  if (typeof config.defaultTtl !== 'string' || !config.defaultTtl) {
    throw new Error('备份文件缺少 defaultTtl')
  }
  if (!config.profiles || typeof config.profiles !== 'object' || Array.isArray(config.profiles)) {
    throw new Error('备份文件缺少 profiles 段')
  }
  return {
    exportedAt: payload.exportedAt || null,
    defaultTtl: config.defaultTtl,
    profiles: config.profiles,
    hasCredentials: !!(payload.credentials && typeof payload.credentials === 'object'),
    credentialsBlock: payload.credentials || null,
  }
}

// 只读取备份元数据，供 GUI 预览（不泄露凭据内容）。
export function describeBackup(text) {
  const backup = parseBackup(text)
  return {
    exportedAt: backup.exportedAt,
    defaultTtl: backup.defaultTtl,
    profileCount: Object.keys(backup.profiles).length,
    profiles: Object.keys(backup.profiles),
    hasCredentials: backup.hasCredentials,
  }
}

// 合并策略：同名以导入为准（覆盖），新增档案追加，本机多出的保留。
export function mergeProfiles(current, incoming) {
  const base = current && typeof current === 'object' && !Array.isArray(current) ? current : {}
  const extra = incoming && typeof incoming === 'object' && !Array.isArray(incoming) ? incoming : {}
  return { ...base, ...extra }
}

// 凭据同样按别名合并：导入的别名覆盖同名的，其余保留。
export function mergeCredentials(current, incoming) {
  return mergeProfiles(current, incoming)
}
