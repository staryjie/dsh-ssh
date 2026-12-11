import assert from 'node:assert/strict'
import {
  createBackup,
  serializeBackup,
  parseBackup,
  describeBackup,
  encryptCredentials,
  decryptCredentials,
  mergeProfiles,
  mergeCredentials,
  BACKUP_FORMAT,
  BACKUP_VERSION,
} from '../lib/backup.js'

// 1. 加密往返：明文完全还原
{
  const secrets = {
    'prod-web': { password: 's3cr3t!', passphrase: 'ph' },
    fnos: { privateKeyPath: 'C:\\keys\\fnos_ed25519' },
  }
  const block = encryptCredentials(secrets, 'my-backup-pw')
  assert.equal(block.algorithm, 'aes-256-gcm')
  assert.equal(block.kdf, 'pbkdf2-sha256')
  assert.deepEqual(decryptCredentials(block, 'my-backup-pw'), secrets)
  console.log('encrypt/decrypt roundtrip OK')
}

// 2. 密码错误 / 篡改 → 拒绝
{
  const block = encryptCredentials({ a: { password: 'x' } }, 'correct-pw')
  assert.throws(() => decryptCredentials(block, 'wrong-pw'), /密码错误|篡改/)
  const tampered = { ...block, ciphertext: block.ciphertext.slice(0, -4) + 'AAAA' }
  assert.throws(() => decryptCredentials(tampered, 'correct-pw'), /密码错误|篡改|损坏/)
  console.log('wrong password / tamper detection OK')
}

// 3. 弱密码拒绝
{
  assert.throws(() => encryptCredentials({}, '123'), /至少 6/)
  console.log('weak password rejection OK')
}

// 4. 完整备份往返：配置 + 凭据
{
  const profiles = {
    'prod-web': { host: '192.0.2.10', port: 22, username: 'deploy', auth: 'privateKey' },
    staging: { host: 'staging.example.com', username: 'ubuntu', auth: 'password' },
  }
  const credentials = { 'prod-web': { passphrase: 'key-phrase' } }
  const payload = createBackup({
    defaultTtl: '6h', profiles, credentials, password: 'backup-pw', now: '2026-12-08T00:00:00.000Z',
  })
  assert.equal(payload.format, BACKUP_FORMAT)
  assert.equal(payload.version, BACKUP_VERSION)
  assert.equal(payload.config.defaultTtl, '6h')
  assert.ok(payload.credentials)

  const text = serializeBackup(payload)
  const parsed = parseBackup(text)
  assert.equal(parsed.defaultTtl, '6h')
  assert.deepEqual(parsed.profiles, profiles)
  assert.equal(parsed.hasCredentials, true)
  assert.deepEqual(decryptCredentials(parsed.credentialsBlock, 'backup-pw'), credentials)
  console.log('full backup roundtrip OK')
}

// 5. 无凭据的纯配置备份
{
  const payload = createBackup({ defaultTtl: '1h', profiles: { a: { host: 'h' } } })
  assert.equal(payload.credentials, null)
  const parsed = parseBackup(serializeBackup(payload))
  assert.equal(parsed.hasCredentials, false)
  console.log('config-only backup OK')
}

// 6. 有凭据但不给密码 → 拒绝生成
{
  assert.throws(
    () => createBackup({ profiles: {}, credentials: { a: { password: 'p' } } }),
    /必须提供备份密码/,
  )
  console.log('credentials require password OK')
}

// 7. describeBackup 摘要不含凭据明文
{
  const text = serializeBackup(createBackup({
    profiles: { a: {}, b: {} }, credentials: { a: { password: 'secretshouldnotleak' } }, password: 'pw123456',
  }))
  const desc = describeBackup(text)
  assert.equal(desc.profileCount, 2)
  assert.deepEqual(desc.profiles.sort(), ['a', 'b'])
  assert.equal(desc.hasCredentials, true)
  assert.ok(!JSON.stringify(desc).includes('secretshouldnotleak'))
  console.log('describeBackup no leak OK')
}

// 8. 非法备份输入拒绝
{
  assert.throws(() => parseBackup(''), /不能为空/)
  assert.throws(() => parseBackup('not json'), /合法 JSON/)
  assert.throws(() => parseBackup('{}'), /dsh-ssh/)
  assert.throws(() => parseBackup(JSON.stringify({ format: BACKUP_FORMAT, version: 99 })), /版本/)
  console.log('invalid backup rejection OK')
}

// 9. 合并策略：导入覆盖同名 + 追加新增 + 保留本机多出的
{
  const current = { a: { v: 1 }, keep: { v: 9 } }
  const incoming = { a: { v: 2 }, b: { v: 3 } }
  assert.deepEqual(mergeProfiles(current, incoming), {
    a: { v: 2 }, keep: { v: 9 }, b: { v: 3 },
  })
  assert.deepEqual(mergeCredentials(current, incoming), {
    a: { v: 2 }, keep: { v: 9 }, b: { v: 3 },
  })
  console.log('merge strategy OK')
}

console.log('ALL backup tests passed')
