// 交互终端纯逻辑测试：环形缓冲增量读取、溢出截断、边界校验。
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import {
  RingBuffer, openTerminal, writeTerminal, readTerminal,
  resizeTerminal, closeTerminal, describeTerminal,
} from '../lib/terminal.js'

// ---- 环形缓冲 ------------------------------------------------------------
{
  const ring = new RingBuffer(10)
  ring.push(Buffer.from('hello'))
  let r = ring.read(0)
  assert.equal(r.data.toString(), 'hello')
  assert.equal(r.nextSince, 5)
  assert.equal(r.truncated, false)
  r = ring.read(5)
  assert.equal(r.data.length, 0)
  assert.equal(r.nextSince, 5)
}
{
  const ring = new RingBuffer(8)
  ring.push(Buffer.from('abcdefghij')) // 10 字节，裁到后 8 字节 'cdefghij'
  let r = ring.read(0)
  assert.equal(r.data.toString(), 'cdefghij')
  assert.equal(r.truncated, true)
  assert.equal(r.oldestKept, 2)
  ring.push(Buffer.from('kl')) // total=12，整块裁掉旧的，只剩 'kl'
  r = ring.read(9)
  assert.equal(r.data.toString(), 'kl')
  assert.equal(r.nextSince, 12)
  r = ring.read(0)
  assert.equal(r.truncated, true)
  assert.equal(r.data.toString(), 'kl')
}
{
  const ring = new RingBuffer(16)
  ring.push(Buffer.from('a'))
  ring.push(Buffer.from('bc'))
  ring.push(Buffer.from('def'))
  const r = ring.read(1)
  assert.equal(r.data.toString(), 'bcdef')
  assert.equal(r.nextSince, 6)
}

// ---- 终端会话（假 ssh2 客户端） -----------------------------------------
function fakeClient({ shellError = null } = {}) {
  const client = new EventEmitter()
  client.shellCalls = []
  client.shell = (opts, cb) => {
    client.shellCalls.push(opts)
    if (shellError) return cb(shellError)
    const stream = new EventEmitter()
    stream.chunks = []
    stream.write = (data) => { stream.chunks.push(data); stream.emit('data', Buffer.from('echo:' + data)) }
    stream.destroy = () => { if (!stream.__dshAborted) stream.emit('close', null, undefined); stream.__dshAborted = true }
    stream.setWindow = (rows, cols) => { stream.window = [rows, cols] }
    cb(null, stream)
    return stream
  }
  return client
}

{
  const client = fakeClient()
  const session = await openTerminal(client, { cols: 100, rows: 30, term: 'xterm', connectionId: 'c1', agentId: 'a1' })
  assert.equal(client.shellCalls[0].cols, 100)
  assert.equal(client.shellCalls[0].rows, 30)
  assert.equal(client.shellCalls[0].term, 'xterm')
  assert.equal(session.alive, true)
  const w = writeTerminal(session, 'pwd\n')
  assert.equal(w.writtenBytes, 4)
  const r1 = readTerminal(session, 0)
  assert.equal(r1.data, 'echo:pwd\n')
  assert.equal(r1.nextSince, 9)
  const r2 = readTerminal(session, r1.nextSince)
  assert.equal(r2.data, '')
  session.stream.emit('data', Buffer.from('more\n'))
  const r3 = readTerminal(session, r2.nextSince)
  assert.equal(r3.data, 'more\n')
  assert.equal(r3.nextSince, 14)
  const rs = resizeTerminal(session, 120, 40)
  assert.equal(rs.cols, 120)
  assert.deepEqual(session.stream.window, [40, 120])
  assert.equal(closeTerminal(session), true)
  assert.equal(session.alive, false)
  assert.equal(session.stream.__dshAborted, true)
  assert.equal(closeTerminal(session), false)
  const d = describeTerminal(session)
  assert.equal(d.terminalId, session.id)
  assert.equal(d.alive, false)
}
{
  const client = fakeClient({ shellError: new Error('no pty') })
  await assert.rejects(() => openTerminal(client, {}), /no pty/)
}
{
  const client = fakeClient()
  const session = await openTerminal(client, {})
  assert.throws(() => writeTerminal(session, ''), /非空字符串/)
  assert.throws(() => writeTerminal(session, 'x'.repeat(70000)), /64 KiB/)
  assert.throws(() => resizeTerminal(session, NaN, 1), /期望整数/)
}

console.log('test-terminal: PASS')
