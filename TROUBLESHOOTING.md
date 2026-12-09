# 故障排查

按现象分组。先看「通用排查」的几步，再对号入座。

## 通用排查

1. **确认改动是否真的加载了。** generation 是文件快照，改源码不会自动生效；同步后必须重启 DSH（ESM 启动时加载，不热更新）。若怀疑是旧代码在跑，用 `ssh_connections()` 看行为是否与预期一致，或比对 generation 内文件的 SHA256。
2. **确认档案和凭据都配好了。** 档案在配置卡（右侧栏或插件页），凭据在 DSH 凭据服务。Agent 不能连接未预先定义的主机。
3. **跑一遍冒烟测试**排除代码本身的问题，见 [DEVELOPMENT.md](DEVELOPMENT.md)「本地验证」。
4. 报错原文很有价值——把完整报错（不是摘要）发出来，能快速定位是连接层、凭据层还是配置层。

## DSH 起不来 / 插件全部激活失败

**现象**：启动弹窗 `dsh: startup failed: 8 required plugins did not activate`，`credentials (required)` 排第一，报 `TypeError: credential key "..." must be "<scope>/<id>"`，后面 authorization、config-manager、dsh-ssh 等一串 pending。

**根因**：凭据服务加载凭据文件时发现非法键名。凭据键必须是 `<scope>/<id>`，两段都匹配 `^[a-z][a-z0-9-]*$`。曾因手工把键写成 `dsh-ssh:profile:xxx`（冒号）触发。凭据服务是启动基础依赖，它一崩，依赖它的 7 个插件全起不来，安全模式也救不了。

**修复**：把凭据文件里所有 `dsh-ssh:profile:*` 改成 `dsh-ssh/profile-<slug>`（`slug` 小写、连字符分隔），然后正常重启。本插件的所有凭据写入都走 `lib/credentials.js:keyFor()`，正常路径不会写出非法键；只有手工编辑凭据文件才会踩到。

**同类现象（kind 非法，`fd5b5a7` 已修复）**：报 `credentials-local: record "dsh-ssh/hostkey-xxx" ... has unknown kind "pending"`，同样 8 个插件 pending、桌面起不来。根因是旧版主机密钥逻辑把"待确认"写成 `kind: 'pending'`，而 DSH 凭据服务的 `parseRecord` 只接受 `api-key` / `grant`。

- **应急**：编辑凭据文件（macOS 在 `~/Library/Application Support/dsh-desktop/harness/.credentials.yaml`，Windows 在 `%APPDATA%\dsh-desktop\harness\.credentials.yaml`），把 `dsh-ssh/hostkey-*` 记录里的 `kind: pending` 改成 `kind: grant`（或删掉整条 hostkey 记录），重启即可恢复。
- **根本**：升级到含 `fd5b5a7` 的版本后，待确认状态改用合法的 `grant` kind + `payload.status: 'pending'` 表达，不会再写出非法 kind。插件`apply()` 在凭据服务之后加载，无法自愈已存在的坏记录——所以升级前必须先按上面应急改一次。

## 配置卡看不到 / 保存无效

- **配置卡不显示**：Host 只为导出带 volatile 字段 Config schema 的插件注册 settings namespace。检查 `index.js` 的 `Config` 两个字段是否都带 `.volatile()`，以及 `cordis.patch.yml` 里 insert 的 `id: dsh-ssh` 是否与插件名一致。
- **保存后 Agent 用的还是旧值**：`apply()` 用 getter 实时读配置，正常无需重挂。若仍读到旧值，多半是运行目录还是旧代码——同步 generation 并重启。
- **右侧栏没有 SSH 标签**：`client.js` 的 `dsh.client.inject` 必须包含 `@deepseek-ai/dsh-client-ui-sidebar-right` 等依赖服务，缺哪个就加载失败；在插件页若无报错、右侧栏无入口，检查这些 inject 项。

## 连接失败

按报错关键词分：

- **`连接必须归属于一个 Agent 会话`**：直接调用工具时没带 `agentId`。所有连接必须由 Agent 会话发起，不能无主连接。
- **`档案「xxx」缺少密码凭据` / `缺少私钥凭据`**：档案的 `auth` 是 `password` 却没存密码，或 `auth: privateKey` 却没存私钥/私钥路径。在配置卡「登录凭据」区补上，或用 `ssh_set_credential`。
- **`连接数已达上限 32`**：全局上限 32，先 `ssh_disconnect` 掉不用的连接。上限是 `lib/manager.js` 的 `DEFAULT_MAX_CONNECTIONS` 常量。
- **连接超时**：SSH 握手超时是 20 秒（`CONNECT_TIMEOUT_MS`）。检查主机可达、端口（默认 22）、防火墙；私钥方式再确认 passphrase 是否填了。
- **`无法确定会话工作区` / `本机路径超出会话工作区`**：upload/download 的本机路径必须在会话工作区内。用相对工作区的路径，或确认 `workingDirectory` 服务可用（缺失时回退进程 cwd）。

## 凭据相关

- **GUI 配的凭据，Agent 连不上（或反之）**：有两套凭据空间。GUI 配置卡通过 `ctx.remote.credentials` 写 ref 空间（`DSH_SSH_<别名>_PASSWORD` 等，大写 env 风格）；会话工具 `ssh_set_credential` 写 record 空间（`dsh-ssh/profile-<slug>`）。`readCredential()` 会同时读两边并合并，ref 视为更新、字段级覆盖 record。若某边没读到，检查别名——两套空间对别名的规范化规则不同（record 小写连字符，ref 大写下划线）。
- **`listCredentialAliases` 少列了某个档案**：ref 空间没有枚举接口，只能拿配置里的已知别名逐个 `describe()`。所以「已删配置但还留着 ref」的孤儿凭据列不出来（已知限制）。档案本身在配置里就能被列出。
- **中文/空格/下划线的别名异常**：别名会被规范化——record 键里变成小写连字符，ref 名里变成大写下划线；若规范化后为空则回退 `default`。建议别名直接用小写字母、数字、连字符。

## 备份导入导出

- **导出失败 / 密码相关**：密码至少 6 字符。密码不写进备份文件；忘了密码无法恢复凭据（GCM tag 校验会拒绝错误密码）。
- **浏览器里点导出没反应 / 报无权限**：明文凭据只在 Host 侧流转，GUI 经同源 webServer 路由（`lib/backup-routes.js`）调用备份服务。若 `webServer` 服务缺失，GUI 备份不可用（但 Agent 的 `ssh_export_backup` / `ssh_import_backup` 工具仍可用）。
- **预览备份**：工具名是 `ssh_import_backup`，带 `previewOnly: true` 时只读取档案数/凭据数、不写配置。没有单独的 `ssh_preview_backup` 工具。
- **导入后少了档案**：导入采用合并策略——同名档案以备份为准覆盖，新档案追加，本机独有的保留。若某档案没出现，先 `previewOnly` 看备份里到底有什么。

## 时限（TTL）

- **格式**：`30m`、`1h`、`6h`、`1d`，也接受 `90 分钟`、`2 小时`、`500ms`；纯数字按小时计，最大 24 小时（超过会被截断）。无法识别的格式直接报错。
- **到期就断**：每条连接独立计时，从建立时算；`ssh_renew` 从调用时刻重新计时。到期会销毁该连接上仍在运行的命令流，中断的 exec 返回 `signal: 'aborted'`。
- **默认值**：不传 ttl 时用配置卡的默认时限（默认 `6h`）。
- **并发建连上限**：上限检查把「正在握手」的连接也计入，避免并发 `ssh_connect` 绕过 32 条上限。

## exec 输出被截断

`ssh_exec` 的 stdout/stderr 各累积到 64 KiB 就停止读取，返回里带 `truncated: true`。这是内存有界的保护，不是 bug。要看完整大输出，让远程命令把结果写到文件，再用 `ssh_sftp_download` 拉回来。
