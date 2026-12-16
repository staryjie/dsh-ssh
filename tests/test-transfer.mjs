// 递归传输测试：纯函数（限额、路径越界、续传计划）+ 目录遍历（注入假 fs/session，不碰真实磁盘）。
import assert from 'node:assert/strict'
import {
  makeLimits, isWithin, planTransfer, walkLocalTree, walkRemoteTree,
} from '../lib/transfer.js'

// ---- 规模上限 ----
assert.deepEqual(makeLimits({}), { maxFiles: 1000, maxDepth: 20, maxFileBytes: 100 * 1024 * 1024 })
assert.deepEqual(makeLimits({ maxFiles: 5000, maxDepth: 60, maxFileBytes: 2 * 1024 ** 3 }),
  { maxFiles: 5000, maxDepth: 50, maxFileBytes: 1024 ** 3 }, '夹在硬上限内')
assert.deepEqual(makeLimits({ maxFiles: -1, maxDepth: 'x', maxFileBytes: 0 }),
  { maxFiles: 1000, maxDepth: 20, maxFileBytes: 100 * 1024 * 1024 }, '非法值回退默认')

// ---- 路径越界防护 ----
const base = 'C:\\ws\\session'
assert.equal(isWithin(base, 'C:\\ws\\session\\a\\b.txt'), true)
assert.equal(isWithin(base, base), true, '根本身允许')
assert.equal(isWithin(base, 'C:\\ws\\session-evil\\x'), false, '前缀相同但不同目录，拒绝')
assert.equal(isWithin(base, 'C:\\ws\\other'), false)
assert.equal(isWithin('D:\\ws', 'C:\\ws\\x'), false, '跨盘符拒绝')

// ---- 续传计划 ----
const items = [
  { rel: 'a.txt', localSize: 100, remoteSize: null },   // 远端不存在 → 全量
  { rel: 'b.txt', localSize: 100, remoteSize: 100 },    // 相等 → 跳过
  { rel: 'c.txt', localSize: 100, remoteSize: 40 },     // 远端小 → 续传
  { rel: 'd.txt', localSize: 100, remoteSize: 200 },    // 远端大 → 跳过（默认）
]
const up = planTransfer(items, 'upload', false)
assert.deepEqual(up.map((p) => p.action), ['upload', 'skip', 'resume', 'skip'])
assert.equal(up[0].action === 'upload', true)
assert.equal(up[1].reason, 'same-size')
assert.equal(up[2].offset, 40, '续传从远端大小处开始')
assert.equal(up[3].reason, 'remote-larger')
const upOverwrite = planTransfer(items, 'upload', true)
assert.equal(upOverwrite[3].action, 'upload', 'overwrite 时远端大也全量覆盖')
assert.equal(upOverwrite[3].offset, undefined, '覆盖不从 offset 续')

// 下载方向对称
const down = planTransfer([
  { rel: 'x', localSize: null, remoteSize: 50 },
  { rel: 'y', localSize: 50, remoteSize: 50 },
  { rel: 'z', localSize: 20, remoteSize: 50 },
  { rel: 'w', localSize: 90, remoteSize: 50 },
], 'download', false)
assert.deepEqual(down.map((p) => p.action), ['download', 'skip', 'resume', 'skip'])
assert.equal(down[2].offset, 20, '下载续传从本地大小处开始')
assert.equal(down[3].reason, 'local-larger')

// ---- 本地目录遍历（注入假 fs） ----
const fakeFs = {
  async readdir(abs) {
    const map = {
      'C:\\ws\\root': [
        { name: 'a.txt', isFile: () => true, isDirectory: () => false, isSymbolicLink: () => false },
        { name: 'sub', isFile: () => false, isDirectory: () => true, isSymbolicLink: () => false },
        { name: 'link', isFile: () => false, isDirectory: () => false, isSymbolicLink: () => true },
      ],
      'C:\\ws\\root\\sub': [
        { name: 'b.bin', isFile: () => true, isDirectory: () => false, isSymbolicLink: () => false },
      ],
    }
    return map[abs] || []
  },
  async stat(abs) { return { size: abs.endsWith('a.txt') ? 100 : 200 } },
}
const local = await walkLocalTree('C:\\ws\\root', makeLimits(), fakeFs)
assert.deepEqual(local.files.map((f) => f.rel), ['a.txt', 'sub/b.bin'])
assert.deepEqual(local.dirs, ['sub'])
assert.equal(local.skipped.some((s) => s.rel === 'link' && s.reason === 'symlink'), true, '符号链接被跳过')

// 单文件超限被跳过
const limited = await walkLocalTree('C:\\ws\\root', makeLimits({ maxFileBytes: 150 }), fakeFs)
assert.deepEqual(limited.files.map((f) => f.rel), ['a.txt'], '超 150 字节的 b.bin 被跳过')
assert.equal(limited.skipped.some((s) => s.rel === 'sub/b.bin' && s.reason === 'too-large'), true)

// ---- 远端目录遍历（注入假 session） ----
const st = (kind, size) => ({
  isSymbolicLink: () => kind === 'symlink',
  isDirectory: () => kind === 'dir',
  isFile: () => kind === 'file',
  size,
})
function fakeSession(entries, stats) {
  return {
    readdir(p, cb) { cb(null, entries[p] || []) },
    lstat(p, cb) {
      const s = stats[p]
      s ? cb(null, s) : cb(Object.assign(new Error('missing'), { code: 'ENOENT' }))
    },
  }
}
const session = fakeSession(
  {
    '/srv': [
      { filename: 'a.txt' }, { filename: 'sub' },
      { filename: 'lnk' }, { filename: '.' }, { filename: '..' },
    ],
    '/srv/sub': [{ filename: 'b.bin' }],
  },
  {
    '/srv/a.txt': st('file', 100),
    '/srv/sub': st('dir', 0),
    '/srv/sub/b.bin': st('file', 200),
    '/srv/lnk': st('symlink', 0),
  },
)
const remote = await walkRemoteTree(session, '/srv', makeLimits())
assert.deepEqual(remote.files.map((f) => f.rel), ['a.txt', 'sub/b.bin'])
assert.deepEqual(remote.dirs, ['sub'])
assert.equal(remote.skipped.some((s) => s.rel === 'lnk' && s.reason === 'symlink'), true, '远端符号链接被跳过')

console.log('test-transfer: ok')
