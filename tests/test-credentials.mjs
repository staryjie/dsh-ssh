import assert from 'node:assert/strict'
import { readCredential, writeCredential, deleteCredential, listCredentialAliases, refNamesFor } from '../lib/credentials.js'

// 模拟 Host credentials 服务：ref 空间 + record 空间
function makeCred(seed = {}) {
  const refs = { ...(seed.refs || {}) }
  const records = { ...(seed.records || {}) }
  return {
    refs, records,
    async resolve(ref) { return refs[ref] === undefined ? undefined : { value: refs[ref], source: 'managed' } },
    async describe(ref) { return { configured: refs[ref] !== undefined, writable: true } },
    async set(ref, value) { if (!value) throw new Error('empty'); refs[ref] = value },
    async unset(ref) { delete refs[ref] },
    async readRecord(key) { return records[key] },
    async modifyRecord(key, mutate) { records[key] = mutate(records[key]) },
    async deleteRecord(key) { delete records[key] },
    async listRecords() { return Object.keys(records).map(key => ({ key, record: records[key] })) },
  }
}

// 1. ref 命名符合 DSH 语法且跨别名不冲突
const n1 = refNamesFor('prod-web')
const n2 = refNamesFor('Prod_Web 大厅')
assert.equal(n1.password, 'DSH_SSH_PROD_WEB_PASSWORD')
assert.match(n2.password, /^[A-Za-z_][A-Za-z0-9_]*$/)
assert.equal(refNamesFor('!!!').password, 'DSH_SSH_DEFAULT_PASSWORD')
console.log('refNamesFor OK', n1.password)

// 2. 只有 record（会话工具写入的）→ 原样返回
{
  const c = makeCred({ records: { 'dsh-ssh/profile-prod-web': { kind: 'grant', payload: { password: 'record-pw' } } } })
  assert.deepEqual(await readCredential(c, 'prod-web'), { password: 'record-pw' })
  console.log('record-only OK')
}

// 3. 只有 ref（GUI 写入的）→ 按字段返回
{
  const c = makeCred({ refs: { DSH_SSH_PROD_WEB_PASSWORD: 'gui-pw', DSH_SSH_PROD_WEB_PASSPHRASE: 'gui-ph' } })
  const got = await readCredential(c, 'prod-web')
  assert.equal(got.password, 'gui-pw')
  assert.equal(got.passphrase, 'gui-ph')
  assert.equal(got.privateKey, undefined)
  console.log('ref-only OK')
}

// 4. 两者并存 → ref 字段级覆盖 record，record 独有字段保留
{
  const c = makeCred({
    refs: { DSH_SSH_STG_PASSWORD: 'new-pw' },
    records: { 'dsh-ssh/profile-stg': { kind: 'grant', payload: { password: 'old-pw', privateKeyPath: '/k/id_ed25519' } } },
  })
  const got = await readCredential(c, 'stg')
  assert.equal(got.password, 'new-pw')
  assert.equal(got.privateKeyPath, '/k/id_ed25519')
  console.log('merge OK')
}

// 5. writeCredential 仍写 record，且 key 合法
{
  const c = makeCred()
  await writeCredential(c, 'My Host', { password: 'x' })
  assert.ok(c.records['dsh-ssh/profile-my-host'])
  assert.deepEqual(await listCredentialAliases(c), ['my-host'])
  console.log('write/list OK')
}

// 6. deleteCredential 同时清 record 与 ref
{
  const c = makeCred({
    refs: { DSH_SSH_A_PASSWORD: 'p', DSH_SSH_A_PRIVATE_KEY: 'k', DSH_SSH_A_PRIVATE_KEY_PATH: '/x', DSH_SSH_A_PASSPHRASE: 'ph' },
    records: { 'dsh-ssh/profile-a': { kind: 'grant', payload: { password: 'p' } } },
  })
  await deleteCredential(c, 'a')
  assert.equal(c.records['dsh-ssh/profile-a'], undefined)
  assert.deepEqual(c.refs, {})
  console.log('delete OK')
}

// 7. listCredentialAliases 同时列出 record 与 ref（GUI 写入）的档案
{
  const c = makeCred({
    refs: { DSH_SSH_GUI_HOST_PASSWORD: 'pw' },
    records: { 'dsh-ssh/profile-cli-host': { kind: 'grant', payload: { password: 'p' } } },
  })
  const got = await listCredentialAliases(c, ['gui-host', 'cli-host', 'empty-host'])
  assert.deepEqual(new Set(got), new Set(['gui-host', 'cli-host']))
  console.log('list ref+record OK', got)
}

console.log('ALL PASS')
