import assert from 'node:assert/strict'
import { createBackupService } from '../lib/backup-service.js'

// 模拟 Host credentials 服务（ref + record 空间），与 test-credentials.mjs 同构。
function makeCred(seed = {}) {
  const refs = { ...(seed.refs || {}) }
  const records = { ...(seed.records || {}) }
  return {
    refs, records,
    async resolve(ref) { return refs[ref] === undefined ? undefined : { value: refs[ref], source: 'managed' } },
    async describe(ref) { return { configured: refs[ref] !== undefined, writable: true } },
    async set(ref, value) { refs[ref] = value },
    async unset(ref) { delete refs[ref] },
    async readRecord(key) { return records[key] },
    async modifyRecord(key, mutate) { records[key] = await mutate(records[key]) },
    async deleteRecord(key) { delete records[key] },
    async listRecords() { return Object.keys(records).map(key => ({ key, record: records[key] })) },
  }
}

// 1. 导出：配置 + 两类凭据（record 与 ref）都被收进加密备份
{
  let config = {
    defaultTtl: '6h',
    profiles: {
      'prod-web': { host: '1.2.3.4', port: 22, username: 'deploy', auth: 'privateKey' },
      staging: { host: 'staging.example.com', username: 'ubuntu', auth: 'password' },
    },
  }
  const cred = makeCred({
    records: { 'dsh-ssh/profile-prod-web': { kind: 'grant', payload: { passphrase: 'key-ph' } } },
    refs: { DSH_SSH_STAGING_PASSWORD: 'gui-pw' },
  })
  let saved = null
  const svc = createBackupService({
    credentials: cred,
    getConfig: () => config,
    setConfig: async (next) => { saved = next; config = next },
  })
  const text = await svc.exportBackup('backup-pw')
  const preview = svc.previewBackup(text, 'backup-pw')
  assert.equal(preview.profileCount, 2)
  assert.equal(preview.hasCredentials, true)
  assert.deepEqual(preview.credentialAliases.sort(), ['prod-web', 'staging'])
  console.log('service export OK')
}

// 2. 完整往返：A 机导出 → B 机导入，配置与凭据都还原
{
  const configA = {
    defaultTtl: '1d',
    profiles: { server: { host: '10.0.0.1', port: 2222, username: 'root', auth: 'password' } },
  }
  const credA = makeCred({
    records: { 'dsh-ssh/profile-server': { kind: 'grant', payload: { password: 'srv-pw' } } },
  })
  const svcA = createBackupService({
    credentials: credA, getConfig: () => configA, setConfig: async () => {},
  })
  const text = await svcA.exportBackup('pwd123456')

  // B 机：空配置 + 空凭据
  let configB = { defaultTtl: '1h', profiles: {} }
  const credB = makeCred()
  let savedB = null
  const svcB = createBackupService({
    credentials: credB,
    getConfig: () => configB,
    setConfig: async (next) => { savedB = next; configB = next },
  })
  const previewB = svcB.previewBackup(text, 'pwd123456')
  assert.equal(previewB.profileCount, 1)

  const result = await svcB.importBackup(text, 'pwd123456')
  assert.equal(result.imported, true)
  assert.equal(result.defaultTtl, '1d')
  assert.equal(configB.profiles.server.host, '10.0.0.1')
  assert.deepEqual(result.credentialsWritten, ['server'])
  assert.equal(result.credentialsFailed.length, 0)
  // 凭据写回到 B 机的 record 空间
  assert.deepEqual(credB.records['dsh-ssh/profile-server'].payload, { password: 'srv-pw' })
  console.log('service roundtrip OK')
}

// 3. 合并语义：导入覆盖同名 + 追加新增 + 本机多出保留
{
  const configB = {
    defaultTtl: '1h',
    profiles: {
      shared: { host: 'old-host' },
      localOnly: { host: 'local' },
    },
  }
  const credB = makeCred({
    records: { 'dsh-ssh/profile-shared': { kind: 'grant', payload: { password: 'old' } } },
  })
  const text = JSON.stringify({
    format: 'dsh-ssh-backup', version: 1, exportedAt: null,
    config: {
      defaultTtl: '12h',
      profiles: { shared: { host: 'new-host' }, incoming: { host: 'new' } },
    },
    credentials: null,
  })
  const svcB = createBackupService({
    credentials: credB,
    getConfig: () => configB,
    setConfig: async (next) => { configB.defaultTtl = next.defaultTtl; configB.profiles = next.profiles },
  })
  await svcB.importBackup(text)
  assert.equal(configB.defaultTtl, '12h')
  assert.equal(configB.profiles.shared.host, 'new-host')  // 同名覆盖
  assert.equal(configB.profiles.localOnly.host, 'local')  // 本机多出保留
  assert.equal(configB.profiles.incoming.host, 'new')      // 新增追加
  console.log('service merge OK')
}

// 4. 含凭据备份不给密码 → 拒绝；密码错误 → 拒绝
{
  let config = { defaultTtl: '1h', profiles: { a: { host: 'h' } } }
  const cred = makeCred({ records: { 'dsh-ssh/profile-a': { kind: 'grant', payload: { password: 'x' } } } })
  const svc = createBackupService({ credentials: cred, getConfig: () => config, setConfig: async () => {} })
  const text = await svc.exportBackup('right-pw')
  assert.throws(() => svc.previewBackup(text), /密码/)
  assert.throws(() => svc.previewBackup(text, 'wrong-pw'), /密码错误/)
  await assert.rejects(() => svc.importBackup(text, 'wrong-pw'), /密码错误/)
  console.log('service password guard OK')
}

console.log('ALL backup-service tests passed')
