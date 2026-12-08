import { readCredential, writeCredential, deleteCredential, listCredentialAliases } from 'file:///D:/Code/tools/dsh-ssh/lib/credentials.js'

const store = new Map()
const mock = {
  async readRecord(key) { return store.get(key) },
  async modifyRecord(key, fn) { store.set(key, fn(store.get(key))) },
  async deleteRecord(key) { store.delete(key) },
  async listRecords() { return [...store].map(([key]) => ({ key })) },
}

const SEG = /^[a-z][a-z0-9-]*$/
function assert(cond, msg) { if (!cond) throw new Error('FAIL: ' + msg); console.log('PASS: ' + msg) }

await writeCredential(mock, 'test-local', { kind: 'password', value: 'pw' })
assert([...store.keys()].join() === 'dsh-ssh/profile-test-local', '写键为 dsh-ssh/profile-test-local（与用户手改一致）')
for (const k of store.keys()) {
  const [scope, id] = k.split('/')
  assert(store.size > 0 && k.split('/').length === 2 && SEG.test(scope) && SEG.test(id), `键 ${k} 符合 <scope>/<id>`)
}
assert((await listCredentialAliases(mock)).join() === 'test-local', '别名往返一致')
assert(JSON.stringify(await readCredential(mock, 'test-local')) === JSON.stringify({ kind: 'password', value: 'pw' }), '读回 payload 正确')

await writeCredential(mock, 'Prod Web_01', { kind: 'privateKey', value: 'k' })
assert([...store.keys()].includes('dsh-ssh/profile-prod-web-01'), '脏别名被规范化为合法段')

await deleteCredential(mock, 'test-local')
assert(![...store.keys()].includes('dsh-ssh/profile-test-local'), '删除键正确')

console.log('ALL OK')
