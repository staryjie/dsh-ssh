// 验证危险命令审批弹窗挂到 root 级 shell.overlay 全局浮层，而不是 session 级会话头部。
// 这是 UI 结构回归测试：防止改回会话头部后再次出现"弹窗不出现、120 秒超时自动拒绝"。
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { join } from 'node:path'

const root = fileURLToPath(new URL('..', import.meta.url))
const src = readFileSync(join(root, 'client.js'), 'utf8')

// 1) 审批层注册在 shell.overlay，且该浮层组件同时挂了轮询和弹窗。
assert.match(src, /var OVERLAY_SLOT = 'shell\.overlay'/, '审批浮层使用 shell.overlay')
assert.match(src, /name: OVERLAY_SLOT/, '注册 slot 用的是 shell.overlay 常量')
const layer = src.match(/function ApprovalLayer\(\)\s*\{[\s\S]*?\n\s*\}/)
assert.ok(layer, '存在 ApprovalLayer 浮层组件')
assert.match(layer[0], /h\(ApprovalMonitor\)/, '浮层里挂载 ApprovalMonitor 轮询')
assert.match(layer[0], /h\(ApprovalDialog, \{ t: t \}\)/, '浮层里挂载 ApprovalDialog 弹窗')

// 2) 会话头部不再挂审批组件（只保留 SSH 按钮）。
const header = src.match(/function HeaderButton\(\)\s*\{[\s\S]*?\n\s*\}/)
assert.ok(header, '存在 HeaderButton')
assert.doesNotMatch(header[0], /ApprovalMonitor/, '会话头部不应再挂 ApprovalMonitor')
assert.doesNotMatch(header[0], /ApprovalDialog/, '会话头部不应再挂 ApprovalDialog')

// 3) 不再有多实例 owner 交接机制（弹窗随会话卸载而永久消失的根因）。
assert.doesNotMatch(src, /renderOwner/, '不应再有 renderOwner 交接逻辑')

// 4) 浮层默认 click-through，弹窗自身必须 opt back into pointer events。
const modalCss = src.match(/\.dshssh-modal\{[^}]*\}/)
assert.ok(modalCss, '存在 .dshssh-modal 样式')
assert.match(modalCss[0], /pointer-events:\s*auto/, '弹窗必须显式开启 pointer-events')

// 5) 弹窗在没有待审批项时不渲染；有则从共享 bus 取第一项。
assert.match(src, /if \(!items\.length\) return null/, '无待审批项时不渲染弹窗')

console.log('test-approval-overlay: ok')
