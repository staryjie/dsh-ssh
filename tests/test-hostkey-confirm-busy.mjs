// 回归：确认主机指纹失败时，必须清掉 busy，否则弹窗永久停在忙碌态，
// 确认/取消按钮和遮罩点击全被禁用，表现为"整个界面卡死、只能强退"。
// 这是 2026-12-15 真机事故的根因（用户输入不完整指纹 "SHA" 点确认后锁死）。
// 本测试静态核对 submitHkConfirm 的错误回调：既要有 setHkErr，也要把 busy 清成 ''。
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { join } from 'node:path'

const root = fileURLToPath(new URL('..', import.meta.url))
const src = readFileSync(join(root, 'client.js'), 'utf8')

const start = src.indexOf('var submitHkConfirm = function ()')
assert.ok(start >= 0, '应能定位 submitHkConfirm')

// 取函数体：从起点到下一个同级函数定义（var connMap）之间的片段。
const end = src.indexOf('var connMap =', start)
assert.ok(end > start, '应能定位 submitHkConfirm 结束位置')
const body = src.slice(start, end)

// 起手把 busy 设为 '1'。
assert.match(body, /busy:\s*'1'/, '提交时应进入 busy 态')

// 成功回调关闭弹窗（setHkConfirm(null)）——这是既有行为。
assert.match(body, /setHkConfirm\(null\)/, '成功时应关闭弹窗')

// 关键：错误回调里必须显式把 busy 清成 ''。
// 允许 \n 与 CRLF，允许 Object.assign 或展开写法，但必须出现 busy: ''。
const errBranchMatch = body.match(/\},\s*function\s*\(e\)\s*\{([\s\S]*?)\n\s*\}\)/)
assert.ok(errBranchMatch, '应能定位 submitHkConfirm 的错误回调')
const errBranch = errBranchMatch[1]
assert.match(errBranch, /setHkErr/, '错误回调应显示错误信息')
assert.match(
  errBranch,
  /setHkConfirm[\s\S]{0,120}busy:\s*''/,
  '错误回调必须把 busy 清成空串，否则弹窗永久锁死'
)

console.log('submitHkConfirm 失败清 busy 回归检查通过')
