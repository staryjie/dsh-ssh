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

// GUI（静态 bundle client）只能经 ctx.remote.credentials 写 ref 空间，
// ref 语法是 ^[A-Za-z_][A-Za-z0-9_]*$（大写 env 风格），和上面的 record key 不通。
// 这里给出与 client.js 一致的命名规则；Host 连接时把 ref 值读回并合并。
function refSlug(alias) {
  const s = slug(alias).toUpperCase().replace(/-/g, '_')
  return /^[A-Za-z_][A-Za-z0-9_]*$/.test(s) ? s : 'DEFAULT'
}

export function refNamesFor(alias) {
  const p = `DSH_SSH_${refSlug(alias)}_`
  return {
    password: `${p}PASSWORD`,
    privateKey: `${p}PRIVATE_KEY`,
    privateKeyPath: `${p}PRIVATE_KEY_PATH`,
    passphrase: `${p}PASSPHRASE`,
  }
}

async function readRefCredential(credentials, alias) {
  if (!credentials || typeof credentials.resolve !== 'function') return undefined
  const names = refNamesFor(alias)
  const out = {}
  for (const [field, ref] of Object.entries(names)) {
    try {
      const resolved = await credentials.resolve(ref)
      if (resolved && typeof resolved.value === 'string' && resolved.value) out[field] = resolved.value
    } catch (_) { /* 单一 ref 读取失败不影响其他字段 */ }
  }
  return Object.keys(out).length ? out : undefined
}

export async function readCredential(credentials, alias) {
  if (!credentials) return undefined
  const record = await credentials.readRecord(keyFor(alias))
  const fromRecord = (record && record.kind === 'grant' && record.payload && typeof record.payload === 'object')
    ? record.payload : undefined
  const fromRef = await readRefCredential(credentials, alias)
  if (!fromRef) return fromRecord
  if (!fromRecord) return fromRef
  // ref 由 GUI 显式写入，视为更新，字段级覆盖会话工具写入的 record。
  const merged = {}
  Object.keys(fromRecord).forEach(function (k) { merged[k] = fromRecord[k] })
  Object.keys(fromRef).forEach(function (k) { merged[k] = fromRef[k] })
  return merged
}

export async function writeCredential(credentials, alias, payload) {
  if (!credentials) throw new Error('凭据服务不可用，无法保存登录信息')
  await credentials.modifyRecord(keyFor(alias), () => ({ kind: 'grant', payload }))
}

export async function deleteCredential(credentials, alias) {
  if (!credentials) throw new Error('凭据服务不可用，无法删除登录信息')
  await credentials.deleteRecord(keyFor(alias))
  if (typeof credentials.unset === 'function') {
    const names = refNamesFor(alias)
    for (const ref of Object.values(names)) {
      try { await credentials.unset(ref) } catch (_) { /* 无值/unset 失败可忽略 */ }
    }
  }
}

export async function listCredentialAliases(credentials) {
  if (!credentials) return []
  const entries = await credentials.listRecords()
  return entries
    .filter((entry) => typeof entry.key === 'string' && entry.key.startsWith(PREFIX))
    .map((entry) => entry.key.slice(PREFIX.length))
}
