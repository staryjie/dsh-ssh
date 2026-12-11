// 串行运行 tests/ 下所有 .mjs 测试，逐个报告结果，任一失败则整体失败。
import { readdir } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { spawnSync } from 'node:child_process'

const here = fileURLToPath(new URL('.', import.meta.url))
const root = join(here, '..')
const testsDir = join(root, 'tests')
const files = (await readdir(testsDir)).filter((f) => f.endsWith('.mjs') && f !== 'run-all.mjs').sort()

// DSH 内 process.execPath 指向 Electron 主程序；且沙箱下 spawn 只能用 stdio:ignore/inherit（pipe 会 EPERM）。
// 用 status 判断通过与否，测试文件自身的 console.log 由 runner 统一汇总输出。
function resolveNode() {
  const candidates = [process.env.DSH_NODE_BIN, 'D:\\nodejs\\node.exe', 'node']
  for (const c of candidates) {
    if (!c) continue
    const r = spawnSync(c, ['--version'], { stdio: 'ignore', windowsHide: true })
    if (r.status === 0) return c
  }
  throw new Error('找不到可用的 node 可执行文件；可设置 DSH_NODE_BIN 指定路径')
}
const nodeBin = resolveNode()

let failed = 0
for (const file of files) {
  const r = spawnSync(nodeBin, [join(testsDir, file)], { cwd: root, stdio: 'ignore', windowsHide: true })
  if (r.status === 0) {
    console.log(`[ok]   ${file}`)
  } else {
    failed++
    console.error(`[FAIL] ${file} (exit=${r.status})`)
  }
}

console.log(`\n${files.length - failed}/${files.length} passed`)
if (failed) process.exitCode = 1
