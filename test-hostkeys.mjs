// 覆盖 lib/hostkeys.js：指纹计算、TOFU 学习/校验、固定指纹、异常处理。
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import {
  fingerprintOf, normalizeFingerprint, readKnownHostKey, writeKnownHostKey,
  deleteKnownHostKey, createHostKeyGate, makeHostVerifier,
} from './lib/hostkeys.js'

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
// TOFU 首次：记录并接受，事件 learned。
{
  const creds = memCredentials()
  const events = []
  const verifier = makeHostVerifier({ credentials: creds, profile, onEvent: (e) => events.push(e) })
  let permitted = null
  await verifier(keyBlobA, (v) => { permitted = v })
  assert.equal(permitted, true, '首次接受')
  const known = await readKnownHostKey(creds, 'srv')
  assert.equal(known.fingerprint, fpA, '指纹被记录')
  assert.equal(known.host, '10.0.0.9')
  assert.equal(events[0].type, 'learned')
}
// 已知指纹匹配 → 接受，事件 verified；不匹配 → 拒绝，事件 mismatch。
{
  const creds = memCredentials({ 'dsh-ssh/hostkey-srv': { kind: 'grant', payload: { fingerprint: fpA, host: '10.0.0.9', port: 22 } } })
  const events = []
  const verifier = makeHostVerifier({ credentials: creds, profile, onEvent: (e) => events.push(e) })
  let p1 = null
  await verifier(keyBlobA, (v) => { p1 = v })
  assert.equal(p1, true)
  assert.equal(events[0].type, 'verified')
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
  const known = await readKnownHostKey(creds, 'srv')
  assert.equal(known, null, '固定模式不写记录')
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
  assert.equal(p, false, 'TOFU 写失败拒绝')
}
// 清除 → 记录消失。
{
  const creds = memCredentials({ 'dsh-ssh/hostkey-srv': { kind: 'grant', payload: { fingerprint: fpA, host: 'h', port: 22 } } })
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
  assert.equal(p, true)
  assert.equal(gate.describe().status, 'learned')

  const creds2 = memCredentials({ 'dsh-ssh/hostkey-srv': { kind: 'grant', payload: { fingerprint: fpA, host: 'h', port: 22 } } })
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
