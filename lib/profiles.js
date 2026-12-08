// 服务器档案解析：档案只放非敏感连接信息（别名、地址、端口、用户名、认证方式）。
export function parseProfiles(config) {
  const raw = config?.profiles
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {}
  const profiles = {}
  for (const [alias, value] of Object.entries(raw)) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) continue
    const host = typeof value.host === 'string' ? value.host.trim() : ''
    const username = typeof value.username === 'string' ? value.username.trim() : ''
    if (!host || !username) continue
    const port = Number(value.port)
    profiles[alias] = {
      alias,
      host,
      port: Number.isInteger(port) && port > 0 && port <= 65535 ? port : 22,
      username,
      auth: value.auth === 'privateKey' ? 'privateKey' : 'password',
    }
  }
  return profiles
}
