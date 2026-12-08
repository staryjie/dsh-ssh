// 备份服务：Host 侧共享实现，Agent 工具与 GUI 都调用这里的方法。
// 关键：明文凭据只在 Host 内存里流转，绝不经过 Client / 会话记录。
import {
  createBackup,
  serializeBackup,
  parseBackup,
  describeBackup,
  decryptCredentials,
  mergeProfiles,
} from './backup.js'
import { readCredential, writeCredential, listCredentialAliases } from './credentials.js'
import { parseProfiles } from './profiles.js'

export function createBackupService({ credentials, getConfig, setConfig }) {
  // 读当前配置 + 所有已配置档案的明文凭据，生成加密备份包文本。
  async function exportBackup(password) {
    const config = getConfig()
    const rawProfiles = config?.profiles && typeof config.profiles === 'object' ? config.profiles : {}
    const profiles = parseProfiles({ profiles: rawProfiles })
    const aliases = Object.keys(profiles)
    const credentialMap = {}
    for (const alias of aliases) {
      const credential = await readCredential(credentials, alias)
      if (credential && typeof credential === 'object' && Object.keys(credential).length) {
        credentialMap[alias] = credential
      }
    }
    // 也带上孤儿凭据（有凭据但配置里已无档案），避免换机后丢失登录信息。
    const withCredentials = await listCredentialAliases(credentials, aliases)
    for (const alias of withCredentials) {
      if (credentialMap[alias]) continue
      const credential = await readCredential(credentials, alias)
      if (credential && typeof credential === 'object' && Object.keys(credential).length) {
        credentialMap[alias] = credential
      }
    }
    const payload = createBackup({
      defaultTtl: config?.defaultTtl,
      profiles: rawProfiles,
      credentials: credentialMap,
      password,
    })
    return serializeBackup(payload)
  }

  // 解析备份包，校验密码，返回将要导入的摘要（供 GUI 预览 / 工具确认）。
  function previewBackup(text, password) {
    const info = describeBackup(text)
    if (info.hasCredentials) {
      if (!password) throw new Error('此备份包含加密凭据，请提供备份密码以预览/导入')
      const parsed = parseBackup(text)
      const secrets = decryptCredentials(parsed.credentialsBlock, password)
      return { ...info, credentialAliases: Object.keys(secrets) }
    }
    return { ...info, credentialAliases: [] }
  }

  // 真正导入：合并配置 + 解密写回凭据。返回逐项结果。
  async function importBackup(text, password) {
    const parsed = parseBackup(text)
    const current = getConfig()
    const currentProfiles = current?.profiles && typeof current.profiles === 'object' ? current.profiles : {}
    const mergedProfiles = mergeProfiles(currentProfiles, parsed.profiles)
    const defaultTtl = parsed.defaultTtl || current?.defaultTtl || '1h'

    let secrets = {}
    if (parsed.hasCredentials) {
      if (!password) throw new Error('此备份包含加密凭据，必须提供备份密码')
      secrets = decryptCredentials(parsed.credentialsBlock, password)
    }

    // 合并后一次性写回配置。
    await setConfig({ defaultTtl, profiles: mergedProfiles })

    // 凭据逐别名写回（只写备份里出现的，本机多出的保留不动）。
    const written = []
    const failed = []
    for (const [alias, payload] of Object.entries(secrets)) {
      if (!payload || typeof payload !== 'object') continue
      try {
        await writeCredential(credentials, alias, payload)
        written.push(alias)
      } catch (error) {
        failed.push({ alias, error: error?.message || String(error) })
      }
    }

    return {
      imported: true,
      defaultTtl,
      profileCount: Object.keys(mergedProfiles).length,
      profiles: Object.keys(mergedProfiles),
      credentialsWritten: written,
      credentialsFailed: failed,
    }
  }

  return { exportBackup, previewBackup, importBackup }
}
