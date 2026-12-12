// 覆盖 lib/hostkeys.js：指纹计算、首次连接待确认(pending)、带外确认(confirm)、已知指纹校验、固定指纹、异常处理。
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import {
  fingerprintOf, normalizeFingerprint, readKnownHostKey, readPendingHostKey,
  writePendingHostKey, writeKnownHostKey, deleteKnownHostKey, confirmHostKey, createHostKeyGate, makeHostVerifier,
} from '../lib/hostkeys.js'

// 简易内存凭据服务：模拟 readRecord/modifyRecord/deleteRecord。
function memCredentials(seed = {}) {
  const records = new Map(Object.entries(seed))
  let failRead = false, failWrite = false
  return {
    records,
    set failRead(v) { failRead = v },
    set failWrite(v) { failWrite = v },
    async readRecord(key) {
      if (failRead) throw new Error('read boom')
      return records.get(key) || null
    },
    async modifyRecord(key, fn) {
      if (failWrite) throw new Error('write boom')
      records.set(key, fn(records.get(key) || null))
    },
    async deleteRecord(key) { records.delete(key) },
  }
}
const keyBlobA = Buffer.from('fake-public-key-alpha')
const keyBlobB = Buffer.from('fake-public-key-beta-DIFFERENT')
const fpA = 'SHA256:' + createHash('sha256').update(keyBlobA).digest('base64url')
const fpB = 'SHA256:' + createHash('sha256').update(keyBlobB).digest('base64url')
const profile = { alias: 'srv', host: '10.0.0.9', port: 22, username: 'root', auth: 'password' }
// 合法的待确认记录：grant kind + payload.status='pending'（旧的 kind:'pending' 会拖垮 DSH，绝不再用）。
const pendingSeed = (fingerprint) => ({ 'dsh-ssh/hostkey-srv': { kind: 'grant', payload: { fingerprint, host: '10.0.0.9', port: 22, status: 'pending' } } })
const grantSeed = (fingerprint) => ({ 'dsh-ssh/hostkey-srv': { kind: 'grant', payload: { fingerprint, host: '10.0.0.9', port: 22 } } })

// 回归：写出的记录必须是 DSH 合法 kind（grant），待确认靠 payload.status 区分。
{
  const creds = memCredentials()
  await writePendingHostKey(creds, 'srv', { fingerprint: fpA, host: '10.0.0.9', port: 22 })
  const rec = creds.records.get('dsh-ssh/hostkey-srv')
  assert.equal(rec.kind, 'grant', '待确认记录也必须用合法 grant kind')
  assert.equal(rec.payload.status, 'pending')
  assert.equal(Object.keys(rec).sort().join(','), 'kind,payload', '记录只有 kind/payload 两个顶层字段')
  const creds2 = memCredentials()
  await writeKnownHostKey(creds2, 'srv', { fingerprint: fpA, host: '10.0.0.9', port: 22 })
  const rec2 = creds2.records.get('dsh-ssh/hostkey-srv')
  assert.equal(rec2.kind, 'grant')
  assert.equal(rec2.payload.status, 'trusted')
}

// 指纹计算与 OpenSSH 格式一致（base64url，无尾部 =）。
{
  assert.equal(fingerprintOf(keyBlobA), fpA)
  assert.ok(!fpA.endsWith('='), '无尾部 =')
  assert.ok(fpA.startsWith('SHA256:'))
  let threw = false
  try { fingerprintOf('not a buffer') } catch (e) { threw = true }
  assert.equal(threw, true, '非 Buffer 被拒绝')
}
// normalize：大小写前缀、hex、空格。
{
  assert.equal(normalizeFingerprint(fpA.slice(7)), fpA, '无前缀补齐')
  assert.equal(normalizeFingerprint('  ' + fpA + '  '), fpA, '去空格')
  assert.equal(normalizeFingerprint('sha256:' + fpA.slice(7).toUpperCase()), 'SHA256:' + fpA.slice(7).toUpperCase(), '前缀大小写不敏感')
}

// 首次连接：写 pending 记录并拒绝握手，事件 pending（不再自动信任）。
{
  const creds = memCredentials()
  const events = []
  const verifier = makeHostVerifier({ credentials: creds, profile, onEvent: (e) => events.push(e) })
  let permitted = null
  await verifier(keyBlobA, (v) => { permitted = v })
  assert.equal(permitted, false, '首次拒绝握手')
  assert.equal(events[0].type, 'pending')
  assert.equal(events[0].fingerprint, fpA)
  assert.equal(await readKnownHostKey(creds, 'srv'), null, '未写成 grant')
  const pending = await readPendingHostKey(creds, 'srv')
  assert.equal(pending.fingerprint, fpA, '写入待确认记录')
  assert.equal(pending.host, '10.0.0.9')
}
// 重复连接（pending 已存在、指纹一致）：仍拒绝，事件 pending，不重复写。
{
  const creds = memCredentials(pendingSeed(fpA))
  const events = []
  const verifier = makeHostVerifier({ credentials: creds, profile, onEvent: (e) => events.push(e) })
  let permitted = null
  await verifier(keyBlobA, (v) => { permitted = v })
  assert.equal(permitted, false, '待确认期间仍拒绝')
  assert.equal(events[0].type, 'pending')
  assert.equal(events[0].expected, undefined, '指纹未变，无 expected')
}
// pending 期间指纹变化：拒绝、事件 pending 带 expected（旧指纹）。
{
  const creds = memCredentials(pendingSeed(fpA))
  const events = []
  const verifier = makeHostVerifier({ credentials: creds, profile, onEvent: (e) => events.push(e) })
  let permitted = null
  await verifier(keyBlobB, (v) => { permitted = v })
  assert.equal(permitted, false)
  assert.equal(events[0].expected, fpA, '记录旧指纹供提示')
  assert.equal(events[0].fingerprint, fpB, '更新为新指纹')
  assert.equal((await readPendingHostKey(creds, 'srv')).fingerprint, fpB)
}
// 带外确认 confirm：填入一致 → 升级为 grant；确认后连接放行。
{
  const creds = memCredentials(pendingSeed(fpA))
  const result = await confirmHostKey(creds, 'srv', fpA)
  assert.equal(result.fingerprint, fpA)
  assert.equal(await readPendingHostKey(creds, 'srv'), null, 'pending 已清除')
  assert.equal((await readKnownHostKey(creds, 'srv')).fingerprint, fpA, '升级为 grant')
  const events = []
  const verifier = makeHostVerifier({ credentials: creds, profile, onEvent: (e) => events.push(e) })
  let permitted = null
  await verifier(keyBlobA, (v) => { permitted = v })
  assert.equal(permitted, true, '确认后放行')
  assert.equal(events[0].type, 'verified')
}
// confirm 指纹不一致 → 拒绝确认，且不升级。
{
  const creds = memCredentials({ 'dsh-ssh/hostkey-srv': { kind: 'grant', payload: { fingerprint: fpA, host: 'h', port: 22, status: 'pending' } } })
  let err = null
  try { await confirmHostKey(creds, 'srv', fpB) } catch (e) { err = e }
  assert.equal(err?.code, 'HOST_KEY_CONFIRM_MISMATCH')
  assert.ok(err.message.includes(fpA) && err.message.includes(fpB), '错误含两端指纹')
  assert.equal(await readKnownHostKey(creds, 'srv'), null, '未升级')
  assert.equal((await readPendingHostKey(creds, 'srv')).fingerprint, fpA, 'pending 保持')
}
// confirm 无 pending → 拒绝确认。
{
  const creds = memCredentials()
  let threw = false
  try { await confirmHostKey(creds, 'srv', fpA) } catch (e) { threw = true }
  assert.equal(threw, true, '无待确认记录时拒绝')
}
// 迁移：已有 grant（历史上自动信任的）继续可信，事件 verified。
{
  const creds = memCredentials(grantSeed(fpA))
  const events = []
  const verifier = makeHostVerifier({ credentials: creds, profile, onEvent: (e) => events.push(e) })
  let p = null
  await verifier(keyBlobA, (v) => { p = v })
  assert.equal(p, true, '已有 grant 保留信任')
  assert.equal(events[0].type, 'verified')
}
// 已知指纹匹配 → 放行；不匹配 → 拒绝、事件 mismatch。
{
  const creds = memCredentials(grantSeed(fpA))
  const verifier = makeHostVerifier({ credentials: creds, profile, onEvent: () => {} })
  let p1 = null
  await verifier(keyBlobA, (v) => { p1 = v })
  assert.equal(p1, true)
  const events2 = []
  const verifier2 = makeHostVerifier({ credentials: creds, profile, onEvent: (e) => events2.push(e) })
  let p2 = null
  await verifier2(keyBlobB, (v) => { p2 = v })
  assert.equal(p2, false, '不匹配拒绝')
  assert.equal(events2[0].type, 'mismatch')
  assert.equal(events2[0].expected, fpA)
  assert.equal(events2[0].actual, fpB)
}
// 固定指纹模式：只认固定值，不自动学习。
{
  const creds = memCredentials()
  const pinnedProfile = { ...profile, hostKey: fpA }
  const events = []
  const verifier = makeHostVerifier({ credentials: creds, profile: pinnedProfile, onEvent: (e) => events.push(e) })
  let p1 = null
  await verifier(keyBlobA, (v) => { p1 = v })
  assert.equal(p1, true, '固定指纹匹配接受')
  assert.equal(events[0].mode, 'pinned')
  assert.equal(await readKnownHostKey(creds, 'srv'), null, '固定模式不写记录')
  let p2 = null
  const verifier2 = makeHostVerifier({ credentials: creds, profile: pinnedProfile, onEvent: () => {} })
  await verifier2(keyBlobB, (v) => { p2 = v })
  assert.equal(p2, false, '固定指纹不匹配拒绝')
}
// 凭据服务不可用 → 接受但告警（不阻断），事件 unverified。
{
  const events = []
  const verifier = makeHostVerifier({ credentials: null, profile, onEvent: (e) => events.push(e) })
  let p = null
  await verifier(keyBlobA, (v) => { p = v })
  assert.equal(p, true)
  assert.equal(events[0].type, 'unverified')
}
// 读/写凭据失败 → 拒绝握手（不冒险放行）。
{
  const creds = memCredentials()
  creds.failRead = true
  const verifier = makeHostVerifier({ credentials: creds, profile, onEvent: () => {} })
  let p = null
  await verifier(keyBlobA, (v) => { p = v })
  assert.equal(p, false, '读失败拒绝')
}
{
  const creds = memCredentials()
  creds.failWrite = true
  const verifier = makeHostVerifier({ credentials: creds, profile, onEvent: () => {} })
  let p = null
  await verifier(keyBlobA, (v) => { p = v })
  assert.equal(p, false, '写 pending 失败拒绝')
}
// 清除 → 记录消失。
{
  const creds = memCredentials(grantSeed(fpA))
  assert.ok(await readKnownHostKey(creds, 'srv'))
  await deleteKnownHostKey(creds, 'srv')
  assert.equal(await readKnownHostKey(creds, 'srv'), null)
}
// createHostKeyGate：describe() 与 throwIfMismatch()。
{
  const creds = memCredentials()
  const gate = createHostKeyGate(creds, profile)
  let p = null
  await gate.verifier(keyBlobA, (v) => { p = v })
  assert.equal(p, false)
  assert.equal(gate.describe().status, 'pending')
  let pendingErr = null
  try { gate.throwIfMismatch(new Error('fallback')) } catch (e) { pendingErr = e }
  assert.equal(pendingErr.code, 'HOST_KEY_PENDING')
  assert.ok(pendingErr.message.includes(fpA), '待确认错误含指纹')

  const creds2 = memCredentials(grantSeed(fpA))
  const gate2 = createHostKeyGate(creds2, profile)
  await gate2.verifier(keyBlobB, (v) => {})
  let mismatchErr = null
  try { gate2.throwIfMismatch(new Error('fallback')) } catch (e) { mismatchErr = e }
  assert.equal(mismatchErr.code, 'HOST_KEY_MISMATCH')
  assert.ok(mismatchErr.message.includes(fpA) && mismatchErr.message.includes(fpB), '增强错误含两端指纹')

  const gate3 = createHostKeyGate(memCredentials(), profile)
  let fallbackErr = null
  try { gate3.throwIfMismatch(new Error('plain fallback')) } catch (e) { fallbackErr = e }
  assert.equal(fallbackErr.message, 'plain fallback', '无事件时抛原错误')
}

// 非法档案别名不会生成违规 key。
{
  const creds = memCredentials()
  await writeKnownHostKey(creds, '__proto__', { fingerprint: fpA, host: 'h', port: 22 })
  // slug('__proto__') -> 'proto'（下划线转连字符、去首尾连字符），符合 DSH key 格式。
  assert.ok(creds.records.has('dsh-ssh/hostkey-proto'), '别名规范化为合法 key 段')
  const chinese = memCredentials()
  await writeKnownHostKey(chinese, '中文主机', { fingerprint: fpA, host: 'h', port: 22 })
  assert.ok(chinese.records.has('dsh-ssh/hostkey-default'), '纯非 ASCII 别名退化到 default')
}

console.log('test-hostkeys: all assertions passed')
