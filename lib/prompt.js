// 给 Agent 的「远程主机访问」引导段：本插件已提供 ssh_* 工具，
// 让 Agent 连接/操作远程服务器时优先用插件工具，而不是在终端里跑原生 ssh/scp。
// 这样连接会纳入会话级时限管理、出现在右侧栏、可被续期/断开，凭据也不经过会话记录。
//
// 设计约束（tool-design.md / practices.md）：
// - 规则只在这里说一次，不写进每个工具的 description（Say each fact once）。
// - 用 ctx.systemPrompt.section() 追加一段，不设 complete，不替换 DSH 其余系统提示。
// - section 是 Cordis effect：卸载插件时自动回收，重新装时才重新注册。

// section 的稳定 name：同名只会被「最近的 scope、该 scope 内最新注册」覆盖，
// 用插件专属前缀避免与 DSH 或其它插件的 section 争 owner。
export const SECTION_NAME = 'dsh-ssh-remote-access'

// order 取一个明显靠后但仍在工作流区的数值：既不与 DSH 内置段（通常小数/百级）冲突，
// 也排在 Agent 工作流说明附近、真正执行动作之前，符合「关键约束要在动作前出现」。
export const SECTION_ORDER = 760

// 提示正文：中英互补，英文为主（系统提示多以英文模型为准），中文便于核对语义。
// 不含插值变量，不需要 interpolate。
export const SECTION_TEXT = [
  'Remote SSH/SFTP access - tool preference:',
  '- This session provides dedicated SSH/SFTP tools: ssh_connect, ssh_exec, ssh_batch_exec,',
  '  ssh_terminal_open/write/read/resize/close/terminals (interactive PTY shell, incremental output),',
  '  ssh_sftp_* (list/upload/download/upload_dir/download_dir/read/write/mkdir/remove/...), ssh_renew, ssh_connections, ssh_disconnect.',
  '- For long-running or interactive commands (tail -f, top, vim, compilers), use ssh_terminal_open then',
  '  ssh_terminal_write / ssh_terminal_read with nextSince cursor. Use ssh_exec for one-shot commands.',
  '- When you need to reach a configured remote host, use these tools instead of running `ssh`, `scp`,',
  '  `sftp`, `sshpass` or shell pipelines in the terminal. Start with ssh_connect (or ssh_batch_exec for',
  '  many hosts), then ssh_exec / ssh_sftp_* on the returned connectionId.',
  '- Reason: plugin-managed connections are tracked per session, expire on their own TTL, appear in the',
  '  SSH side panel for renew/disconnect, and keep login credentials out of the conversation. Raw shell',
  '  ssh bypasses all of that.',
  '- Server profiles and credentials are maintained in the plugin config card or the SSH side panel.',
  '',
  '远程 SSH/SFTP 访问 - 工具优先级：',
  '- 本会话提供专用工具：ssh_connect、ssh_exec、ssh_batch_exec、ssh_terminal_*（交互式终端，增量读取）、ssh_sftp_*、ssh_renew、ssh_connections、ssh_disconnect。',
  '- 交互/长驻命令（tail -f、top、vim、编译）用 ssh_terminal_open + write/read（带 nextSince 游标），一次性命令用 ssh_exec。',
  '- 需要连接已配置的远程主机时，请用这些工具，不要在终端里跑原生 ssh / scp / sftp 命令。',
  '- 原因：插件连接的连接按会话管理、到期自动断开、显示在右侧 SSH 面板可续期/断开，凭据不进会话记录。',
].join('\n')

// 生成传给 ctx.systemPrompt.section() 的定义。
export function createRemoteAccessSection() {
  return {
    name: SECTION_NAME,
    order: SECTION_ORDER,
    text: SECTION_TEXT,
  }
}
