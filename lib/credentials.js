// 凭据读写：只经 DSH credentials 服务，不把明文写进配置或日志。
// DSH 的 CredentialKey 严格是 "<scope>/<id>"，且两段都只能匹配 /^[a-z][a-z0-9-]*$/。
// 旧版写成 "dsh-ssh:profile:xxx"（冒号）会让凭据服务在启动加载时抛错，
// 连带 credentials 及其依赖的 7 个插件全部无法激活 —— 必须避免。
const SCOPE = 'dsh-ssh'
const KEY_SEGMENT_PATTERN = /^[a-z][a-z0-9-]*$/

// 把档案别名规范化成合法 key 段：小写、连字符分隔，挡掉大写/下划线/空格/中文等。
function slug(alias) {
  return String(alias ?? '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-+|-+$/g, '')
}

function keyFor(alias) {
  const id = `profile-${slug(alias) || 'default'}`
  const key = `${SCOPE}/${id}`
  // 防御：任何不符合 DSH 契约的键都在此就地报错，绝不写进凭据文件。
  if (!KEY_SEGMENT_PATTERN.test(SCOPE) || !KEY_SEGMENT_PATTERN.test(id)) {
    throw new Error(`凭据键「${key}」不符合 DSH 格式 <scope>/<id>，请检查档案别名`)
  }
  return key
}

const PREFIX = `${SCOPE}/profile-`

export async function readCredential(credentials, alias) {
  if (!credentials) return undefined
  const record = await credentials.readRecord(keyFor(alias))
  if (!record || record.kind !== 'grant') return undefined
  const payload = record.payload
  return payload && typeof payload === 'object' ? payload : undefined
}

export async function writeCredential(credentials, alias, payload) {
  if (!credentials) throw new Error('凭据服务不可用，无法保存登录信息')
  await credentials.modifyRecord(keyFor(alias), () => ({ kind: 'grant', payload }))
}

export async function deleteCredential(credentials, alias) {
  if (!credentials) throw new Error('凭据服务不可用，无法删除登录信息')
  await credentials.deleteRecord(keyFor(alias))
}

export async function listCredentialAliases(credentials) {
  if (!credentials) return []
  const entries = await credentials.listRecords()
  return entries
    .filter((entry) => typeof entry.key === 'string' && entry.key.startsWith(PREFIX))
    .map((entry) => entry.key.slice(PREFIX.length))
}
