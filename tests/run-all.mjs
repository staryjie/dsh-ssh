// 串行运行 tests/ 下所有 .mjs 测试，逐个报告结果，任一失败则整体失败。
// 失败时显示该测试的具体断言错误：子进程输出重定向到临时文件，避开沙箱下 pipe 触发的 EPERM。
import { readdir } from 'node:fs/promises'
import { openSync, closeSync, readFileSync, mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'
import { spawnSync } from 'node:child_process'

const here = fileURLToPath(new URL('.', import.meta.url))
const root = join(here, '..')
const testsDir = join(root, 'tests')
const files = (await readdir(testsDir)).filter((f) => f.endsWith('.mjs') && f !== 'run-all.mjs').sort()

// DSH 内 process.execPath 指向 Electron 主程序；沙箱下 spawn 默认 pipe 会 EPERM。
// resolveNode 用 stdio:'ignore' 探测；实际测试用临时文件重定向，保留输出供失败时展示。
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

const scratch = mkdtempSync(join(tmpdir(), 'dsh-ssh-tests-'))
const MAX_DETAIL = 8000

function tail(text, max = MAX_DETAIL) {
  const t = String(text || '').replace(/\r\n/g, '\n').trimEnd()
  return t.length > max ? `...(仅显示末尾 ${max} 字符)\n${t.slice(-max)}` : t
}

function runOne(file, index) {
  const outPath = join(scratch, `${index}.out`)
  const errPath = join(scratch, `${index}.err`)
  const out = openSync(outPath, 'w')
  const err = openSync(errPath, 'w')
  let r
  try {
    r = spawnSync(nodeBin, [join(testsDir, file)], {
      cwd: root,
      stdio: ['ignore', out, err],
      windowsHide: true,
    })
  } finally {
    closeSync(out)
    closeSync(err)
  }
  const detail = tail(readFileSync(outPath, 'utf8') + readFileSync(errPath, 'utf8'))
  if (r.status === 0 && !r.error) {
    console.log(`[ok]   ${file}`)
    return false
  }
  const reason = r.error ? `spawn 失败: ${r.error.message}` : `exit=${r.status}`
  console.error(`[FAIL] ${file} (${reason})`)
  if (detail) console.error(detail)
  return true
}

let failed = 0
try {
  files.forEach((file, i) => {
    if (runOne(file, i)) failed++
  })
} finally {
  rmSync(scratch, { recursive: true, force: true })
}

console.log(`\n${files.length - failed}/${files.length} passed`)
if (failed) process.exitCode = 1
