// 离线冒烟测试：用 mock SFTP session 验证 lib/sftp-ops.js 的读写/建目录/删除/重命名/stat。
// 运行： & "$env:DSH_NODE_EXECUTABLE" tests/smoke-sftp.mjs
import assert from 'node:assert/strict'
import { readFile, writeFile, mkdir, remove, rename, stat, chmod, chown, symlink, readlink } from '../lib/sftp-ops.js'

// 内存文件树：path -> { buffer, mode, isDir }
const files = new Map()
function norm(p) { return p.replace(/\/+$/, '') || '/' }

function statsFor(p) {
  const node = files.get(norm(p))
  if (!node) return null
  const mode = (node.isDir ? 0o040000 : 0o100000) | node.mode
  return {
    mode, uid: node.uid ?? 0, gid: node.gid ?? 0, size: node.buffer ? node.buffer.length : 0,
    atime: 1700000000, mtime: 1700000000,
    isDirectory: () => !!node.isDir,
    isFile: () => !node.isDir,
    isSymbolicLink: () => false,
  }
}

const handles = new Map()
let nextHandle = 1

const session = {
  open(p, flags, cb) {
    const key = norm(p)
    if (!files.has(key)) return cb(Object.assign(new Error('no such file'), { code: 'ENOENT' }))
    const h = nextHandle++
    handles.set(h, { path: key, pos: 0 })
    cb(null, h)
  },
  fstat(h, cb) {
    const entry = handles.get(h)
    if (!entry) return cb(new Error('bad handle'))
    cb(null, statsFor(entry.path))
  },
  read(h, buf, off, len, position, cb) {
    const entry = handles.get(h)
    if (!entry) return cb(new Error('bad handle'))
    const src = files.get(entry.path).buffer || Buffer.alloc(0)
    const n = Math.min(len, src.length - position)
    if (n <= 0) return cb(null, 0)
    src.copy(buf, off, position, position + n)
    cb(null, n)
  },
  close(h, cb) { handles.delete(h); cb(null) },
  writeFile(p, data, opts, cb) {
    const key = norm(p)
    if (opts.flag === 'wx' && files.has(key)) return cb(new Error('EEXIST'))
    const prev = files.get(key)
    let buffer = Buffer.from(data)
    if (opts.flag === 'a' && prev) buffer = Buffer.concat([prev.buffer || Buffer.alloc(0), buffer])
    files.set(key, { buffer, mode: opts.mode ?? 0o644, isDir: false })
    cb(null)
  },
  mkdir(p, attrs, cb) {
    files.set(norm(p), { buffer: null, mode: attrs?.mode ?? 0o755, isDir: true })
    cb(null)
  },
  rmdir(p, cb) {
    const key = norm(p)
    const node = files.get(key)
    if (!node || !node.isDir) return cb(new Error('not a directory'))
    if ([...files.keys()].some((k) => k !== key && k.startsWith(key + '/'))) return cb(new Error('ENOTEMPTY'))
    files.delete(key); cb(null)
  },
  unlink(p, cb) {
    const key = norm(p)
    if (!files.has(key)) return cb(new Error('ENOENT'))
    files.delete(key); cb(null)
  },
  readdir(p, cb) {
    const key = norm(p)
    const prefix = key === '/' ? '/' : key + '/'
    const seen = new Set()
    const list = []
    for (const k of files.keys()) {
      if (!k.startsWith(prefix) || k === key) continue
      const rest = k.slice(prefix.length).split('/')[0]
      if (seen.has(rest)) continue
      seen.add(rest)
      const st = statsFor(prefix + rest)
      list.push({ filename: rest, attrs: st })
    }
    cb(null, list)
  },
  stat(p, cb) {
    const st = statsFor(p)
    st ? cb(null, st) : cb(Object.assign(new Error('ENOENT'), { code: 'ENOENT' }))
  },
  lstat(p, cb) { session.stat(p, cb) },
  rename(oldP, newP, cb) {
    const from = norm(oldP), to = norm(newP)
    if (!files.has(from)) return cb(new Error('ENOENT'))
    files.set(to, files.get(from)); files.delete(from); cb(null)
  },
  chmod(p, mode, cb) {
    const node = files.get(norm(p))
    if (!node) return cb(new Error('ENOENT'))
    node.mode = mode; cb(null)
  },
  chown(p, uid, gid, cb) {
    const node = files.get(norm(p))
    if (!node) return cb(new Error('ENOENT'))
    if (uid >= 0) node.uid = uid
    if (gid >= 0) node.gid = gid
    cb(null)
  },
  symlink(target, link, cb) {
    files.set(norm(link), { buffer: null, mode: 0o777, isDir: false, linkTo: target })
    cb(null)
  },
  readlink(p, cb) {
    const node = files.get(norm(p))
    if (!node || !node.linkTo) return cb(new Error('EINVAL'))
    cb(null, node.linkTo)
  },
}

files.set('/', { buffer: null, mode: 0o755, isDir: true })
files.set('/hello.txt', { buffer: Buffer.from('hello sftp'), mode: 0o644, isDir: false })
files.set('/bin.dat', { buffer: Buffer.from([0, 1, 2, 255]), mode: 0o644, isDir: false })

const results = []
function ok(name) { results.push(name); console.log('PASS', name) }

// read utf8
let r = await readFile(session, '/hello.txt')
assert.equal(r.content, 'hello sftp')
assert.equal(r.size, 10)
assert.equal(r.truncated, false)
ok('readFile utf8')

// read truncated
r = await readFile(session, '/hello.txt', { maxBytes: 5 })
assert.equal(r.content, 'hello')
assert.equal(r.truncated, true)
ok('readFile bounded/truncated')

// read base64
r = await readFile(session, '/bin.dat', { encoding: 'base64' })
assert.equal(r.content, Buffer.from([0, 1, 2, 255]).toString('base64'))
ok('readFile base64')

// write + read back
r = await writeFile(session, '/new.txt', 'written')
assert.equal(r.bytes, 7)
assert.equal((await readFile(session, '/new.txt')).content, 'written')
ok('writeFile w')

// append
await writeFile(session, '/new.txt', ' + more', { flag: 'a' })
assert.equal((await readFile(session, '/new.txt')).content, 'written + more')
ok('writeFile append')

// wx fails on existing
await assert.rejects(() => writeFile(session, '/new.txt', 'x', { flag: 'wx' }))
ok('writeFile wx rejects existing')

// stat
r = await stat(session, '/hello.txt')
assert.equal(r.type, 'file')
assert.equal(r.size, 10)
assert.equal(r.mode, '0644')
r = await stat(session, '/')
assert.equal(r.type, 'directory')
ok('stat file & directory')

// mkdir recursive
r = await mkdir(session, '/a/b/c', { recursive: true })
assert.equal(r.recursive, true)
assert.equal((await stat(session, '/a/b/c')).type, 'directory')
ok('mkdir recursive')

// remove file
r = await remove(session, '/new.txt')
assert.equal(r.removed, true)
assert.equal(await stat(session, '/new.txt').then(() => true, () => false), false)
ok('remove file')

// remove non-empty dir must be recursive
files.set('/a/b/c/deep.txt', { buffer: Buffer.from('x'), mode: 0o644, isDir: false })
await assert.rejects(() => remove(session, '/a/b'))
r = await remove(session, '/a/b', { recursive: true })
assert.equal(r.removed, true)
assert.equal(await stat(session, '/a/b').then(() => true, () => false), false)
ok('remove recursive guards non-empty dir')

// remove root rejected
await assert.rejects(() => remove(session, '/'))
ok('remove root rejected')

// rename
r = await rename(session, '/hello.txt', '/renamed.txt')
assert.equal(r.renamed, true)
assert.equal((await readFile(session, '/renamed.txt')).content, 'hello sftp')
ok('rename')

// rename overwrite
await writeFile(session, '/target.txt', 'old')
await writeFile(session, '/source.txt', 'new')
r = await rename(session, '/source.txt', '/target.txt', { overwrite: true })
assert.equal(r.overwrite, true)
assert.equal((await readFile(session, '/target.txt')).content, 'new')
ok('rename overwrite')

// chmod
r = await chmod(session, '/target.txt', 0o600)
assert.equal(r.mode, '0600')
assert.equal((await stat(session, '/target.txt')).mode, '0600')
ok('chmod')

// chown：-1 保持不变
await chown(session, '/target.txt', 1000, -1)
r = await stat(session, '/target.txt')
assert.equal(r.uid, 1000)
assert.equal(r.gid, 0, 'gid=-1 保持原值')
ok('chown with -1 unchanged')

// symlink + readlink
r = await symlink(session, '/target.txt', '/link.txt')
assert.equal(r.created, true)
assert.equal((await readlink(session, '/link.txt')).target, '/target.txt')
ok('symlink + readlink')

console.log('\nALL OK -', results.length, 'checks passed')
