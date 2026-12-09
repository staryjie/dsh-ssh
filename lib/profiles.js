// 服务器档案解析：档案只放非敏感连接信息（别名、地址、端口、用户名、认证方式）。
export function parseProfiles(config) {
  const raw = config?.profiles
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {}
  // 用无原型对象承载，避免 alias='__proto__'/'constructor' 等命中原型 setter 导致档案丢失。
  const profiles = Object.create(null)
  for (const [alias, value] of Object.entries(raw)) {
    // 跳过空/纯空格别名（无法作为凭据键，也无法在界面里定位）。
    if (typeof alias !== 'string' || !alias.trim()) continue
    if (!value || typeof value !== 'object' || Array.isArray(value)) continue
    const host = typeof value.host === 'string' ? value.host.trim() : ''
    const username = typeof value.username === 'string' ? value.username.trim() : ''
    if (!host || !username) continue
    const port = Number(value.port)
    const hostKey = typeof value.hostKey === 'string' && value.hostKey.trim() ? value.hostKey.trim() : ''
    const pinnedFingerprint = typeof value.pinnedFingerprint === 'string' && value.pinnedFingerprint.trim() ? value.pinnedFingerprint.trim() : ''
    profiles[alias] = {
      alias,
      host,
      port: Number.isInteger(port) && port > 0 && port <= 65535 ? port : 22,
      username,
      auth: value.auth === 'privateKey' ? 'privateKey' : 'password',
      hostKey,
      pinnedFingerprint,
    }
  }
  return profiles
}
