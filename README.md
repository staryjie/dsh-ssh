# DSH SSH/SFTP 插件

**dsh-ssh** 是 DeepSeek（DSH）Desktop 的 SSH/SFTP 插件，让 AI Agent 能在会话中主动连接远程服务器。

## 项目简介

- **核心能力**
  - 按预配置档案连接服务器，支持密码与私钥两种认证
  - 25 个 Agent 工具：远程命令执行、多主机批量执行、SSH 主机密钥校验，以及 SFTP 列目录、上传、下载、读写、建目录、删除、重命名、stat、chmod/chown、符号链接等全套操作
  - 每条连接独立计时，支持 `10m` / `30m` / `1h` / `3h` / `6h` / `12h` / `18h` / `24h` 等自定义时限，到期自动断开，可随时续期
  - 配置导入/导出：把主机档案与登录凭据打包成加密备份，换机或换 profile 时一键迁移
- **安全设计**：凭据存于 DSH 凭据服务而非明文配置，连接按会话隔离，本机路径限制在会话工作区内（详见下方「设计要点」）
- **技术栈**：基于 `ssh2`，面向 DSH `^0.2.3-alpha.3`

## 设计要点

- **Agent 不接触明文凭据**：档案只存地址、端口、用户名和认证方式；密码或私钥保存在 DSH 凭据服务里，Agent 只按别名连接。
- **会话隔离**：连接归属于创建它的 Agent（DSH 保证 `agent.id === session.id`，与右侧栏注入的 `sessionId` 一致）；会话销毁时自动断开该会话的连接。子 Agent 是独立会话，其连接归属子会话、对父会话不可见——这是刻意的隔离边界，不是连接丢失。
- **独立时限**：每条连接从建立时计时，可单独续期；到期自动关闭。
- **连接状态可视化**：配置卡的主机列表与右侧栏「SSH 连接」面板会显示本会话的活跃连接——有连接的主机行绿色高亮，标签显示「已连接 · 租期还剩 5h59m」的倒计时；续期按钮为橘色、断开按钮为红色；点续期/断开后的提示 3 秒后自动消失。
- **本地路径受控**：`ssh_sftp_upload` / `ssh_sftp_download` 的本机路径必须在会话工作区内，`..` 越界会被拒绝。

## 安装

在 DSH 插件管理器中安装本目录（bundle）。安装后需要在插件配置中添加服务器档案并配置登录凭据，工具才会可用。

## 配置入口

有两个入口，配置内容相同，改一处另一处立即生效：

- **会话内右侧栏（推荐）**：正在查看某个会话时，点会话标题栏右侧的 **SSH** 按钮，会打开右侧栏的「SSH / SFTP 配置」标签页，直接管理档案与凭据。适合边用边配。
- **插件 / 扩展页**：打开 DSH 的「插件 / 扩展」页，找到本插件的配置卡，同样可以管理档案与凭据。

## 配置服务器档案

在任一入口的配置卡里直接设置：

- **默认连接时限**：从 `10m / 30m / 1h / 3h / 6h / 12h / 18h / 24h` 八个选项里选，默认 `1h`；界面不提供手动输入。
- **主机档案**：列表显示已添加的主机，点「添加主机」打开弹窗，填写名称（别名）、地址、端口、用户名、认证方式。
- **危险命令拦截**：通过配置卡的「管理关键词」弹窗增删改查关键词，Agent 执行远程命令命中时必须经 DSH 审批框确认；留空不启用。详见下文「危险命令拦截」。

弹窗里有「登录凭据」区，按认证方式输入：

- 选**密码**：填密码框。
- 选**私钥**：可填私钥文件路径（`C:\Users\me\.ssh\id_ed25519`），或直接粘贴 PEM 私钥内容；可选填私钥口令。

凭据留空表示不改动已保存的值；点「保存主机」时档案写入配置、凭据写入 DSH 凭据服务。列表里每台主机有「编辑」「删除」。凭据不进配置文件、不回显明文（界面只显示是否「已配置」），可用「清除」删除。保存后立即生效——Agent 下一次调用工具就会用到新档案和新时限，无需重启。也可以在会话里用下面的凭据工具设置，两种方式等价。

**可选：YAML。** 也可以编辑用户 profile 的 `cordis.patch.yml` 对应插入行：

```yaml
- insert:
    - id: dsh-ssh
      name: '@staryjie/dsh-ssh'
      config:
        defaultTtl: 6h
        dangerousKeywords:
          - rm -rf
          - shutdown
        profiles:
          prod-web:
            host: 192.0.2.10
            port: 22
            username: deploy
            auth: privateKey
          staging:
            host: staging.example.com
            username: ubuntu
            auth: password
```

字段说明：

| 字段 | 必填 | 说明 |
| --- | --- | --- |
| `host` | 是 | 服务器地址 |
| `port` | 否 | SSH 端口，默认 22 |
| `username` | 是 | 登录用户名 |
| `auth` | 否 | `password`（默认）或 `privateKey` |
| `dangerousKeywords` | 否 | 危险命令关键词数组；命中时弹窗确认，留空/缺省不启用 |

`defaultTtl` 是未指定时限时采用的默认值，配置卡里只能从 `10m`、`30m`、`1h`、`3h`、`6h`、`12h`、`18h`、`24h` 选，默认 `1h`。若手工改 YAML 写了非预设值，配置卡加载时会回退显示为 `1h`。

## 配置备份与恢复（迁移）

换机或换 profile 时，可以把主机档案和登录凭据打包迁移。在任一配置入口的「配置备份 / 恢复」卡片里：

- **导出**：输入备份密码（至少 6 位），点「导出备份」，浏览器会下载一个 `dsh-ssh-backup-*.json` 文件。密码不写进文件；凭据用该密码派生密钥做 AES-256-GCM 加密，没有密码解不开。
- **恢复**：把备份 JSON 粘进文本框或点「选择文件」，先点「预览」确认档案数和凭据是否包含，再点「导入」。同名档案以备份为准覆盖，其余档案保留，即「合并」策略。含凭据的备份必须输入导出时的密码才能解出凭据；密码错只会让凭据无法恢复，档案仍可导入。

也可以让 Agent 通过工具完成同样的事（`ssh_export_backup` / `ssh_import_backup`；后者带 `previewOnly=true` 时只预览、不写入），参数与界面一致，适合自动化。注意备份文件含加密凭据，请妥善保管，别提交到公开仓库。

## 列出已配置凭据的档案

`ssh_list_credentials` 会同时列出两种来源的档案别名：会话工具写入的凭据记录，以及配置卡写入 DSH 凭据服务的 GUI 凭据。返回的是别名列表，不含任何密码或私钥内容。注意：配置里已删除、且只存在于 GUI ref 的孤儿凭据无法被枚举（凭据服务没有 ref 目录接口），如需保留档案请在配置里保留它。

## 配置登录凭据

配置卡的「登录凭据」区与下面的工具写同一份 DSH 凭据服务，任选其一。界面输入不会把值带进会话记录，更安全；工具方式适合自动化。

推荐用本机私钥路径（只存路径，不把密钥内容放进会话）：

```
ssh_set_credential {
  "profile": "prod-web",
  "privateKeyPath": "C:\\Users\\me\\.ssh\\id_ed25519",
  "passphrase": "可选口令"
}
```

密码方式可用，但 `ssh_set_credential` 的参数会留在会话记录中，请自行评估风险：

```
ssh_set_credential {
  "profile": "staging",
  "password": "..."
}
```

## Agent 工具

| 工具 | 用途 |
| --- | --- |
| `ssh_connect` | 按档案别名建立连接，可带 `ttl` |
| `ssh_exec` | 在指定连接上执行远程命令 |
| `ssh_batch_exec` | 在多台主机上并发执行同一条命令，逐台返回结果（单台失败不影响其他主机） |
| `ssh_terminal_open` | 打开交互式 PTY 终端（可跑 top/vim/编译等），输出进入有界环形缓冲 |
| `ssh_terminal_write` | 向终端写入输入（命令末尾带 `\n`） |
| `ssh_terminal_read` | 增量读取终端输出（传 `nextSince` 只取新增；溢出时 `truncated=true`） |
| `ssh_terminal_resize` | 调整终端窗口大小（cols/rows） |
| `ssh_terminal_close` | 关闭一条终端（不影响 SSH 连接） |
| `ssh_terminals` | 列出连接上的所有终端状态 |
| `ssh_sftp_list` | 列出远程目录（最多 500 条） |
| `ssh_sftp_upload` | 上传本机文件到远程路径 |
| `ssh_sftp_download` | 下载远程文件到本机路径 |
| `ssh_sftp_upload_dir` | 递归上传整个本地目录内容（自动续传、跳过符号链接、有规模上限） |
| `ssh_sftp_download_dir` | 递归下载整个远程目录内容（自动续传、有规模上限） |
| `ssh_sftp_read` | 读取远程文件内容（文本或 base64，默认上限 64 KiB） |
| `ssh_sftp_write` | 把文本写入远程文件（覆盖/追加/仅新建，上限 1 MiB） |
| `ssh_sftp_mkdir` | 创建远程目录（可递归创建父目录） |
| `ssh_sftp_remove` | 删除远程文件或目录（删非空目录须 `recursive=true`） |
| `ssh_sftp_rename` | 重命名或移动远程文件/目录（可选覆盖） |
| `ssh_sftp_stat` | 查看远程文件/目录的类型、大小、权限、时间等元信息 |
| `ssh_sftp_chmod` | 修改远程文件/目录的权限位 |
| `ssh_sftp_chown` | 修改远程文件/目录的属主/属组（可能需要 sudo） |
| `ssh_sftp_symlink` | 创建远程符号链接 |
| `ssh_sftp_readlink` | 读取远程符号链接的目标 |
| `ssh_renew` | 从当前时刻重新计算连接时限 |
| `ssh_connections` | 列出当前会话的连接与剩余时间 |
| `ssh_disconnect` | 关闭一条连接 |
| `ssh_set_credential` | 为档案写入登录信息到凭据服务 |
| `ssh_delete_credential` | 删除某个档案已保存的登录凭据 |
| `ssh_list_credentials` | 列出已配置凭据的档案别名（不含密码/私钥） |
| `ssh_hostkey` | 查看/确认/清除某档案的 SSH 主机指纹（带外确认；防中间人） |
| `ssh_export_backup` | 导出主机档案与加密凭据的备份 JSON（需密码） |
| `ssh_import_backup` | 导入备份；带 `previewOnly=true` 时只预览不写入，正常导入时同名档案以备份为准 |

时限字符串支持配置卡的全部预设（`10m`、`30m`、`1h`、`3h`、`6h`、`12h`、`18h`、`24h`），也支持 `1d`、`90 分钟`、`2 小时`、`500ms`；纯数字按小时计，最大 24 小时。工具参数也可直接传数字（毫秒）。

批量执行 `ssh_batch_exec` 参数：`profiles`（别名数组，1–50 台，自动去重保序）、`command`、`timeoutMs`（每台超时，默认 60000）、`concurrency`（并发数，默认 5，范围 1–20）。每台用一次性连接，执行完立即断开。返回 `total`/`succeeded`/`failed` 与每台结果（含 stdout、stderr、exitCode 或 error、elapsedMs）。

交互式终端适用于 `tail -f`、`top`、编译等长驻/交互场景：`ssh_terminal_open` 开一条 PTY（默认 80×24），`ssh_terminal_write` 写命令（末尾带 `\n`），`ssh_terminal_read` 用上次返回的 `nextSince` 游标增量取输出（缓冲默认 256 KiB、上限 2 MiB，溢出时 `truncated=true`），结束用 `ssh_terminal_close`。终端随其 SSH 连接 TTL 到期或断开一起销毁；写入内容同样经过危险命令拦截。一次性命令仍推荐 `ssh_exec`。

### 本机审计日志

连接、命令执行与 SFTP 写操作都会追加到本机 `~/.dsh-ssh/audit.jsonl`（JSON Lines，每行一条），跨会话留存，方便回溯「谁在什么时候对哪台机器做了什么」。记录带时间戳、`event`、`agentId`、`alias` 等字段；命令和路径里的密码、token、Bearer 头与 PEM 私钥在写盘前自动脱敏成 `***`。日志超过 10 MiB 自动轮转、最多保留 2 份；写盘失败只留内部错误，不阻断业务。

记录的事件：`connect`、`exec`、`exec-error`、`sftp-upload`/`sftp-download`/`sftp-write` 等写操作、`sftp-error`，以及危险命令的 `danger-prompt`/`danger-approved`/`danger-blocked`。只读操作（`list`/`read`/`stat`/`readlink`）不记审计。

### 危险命令拦截（可选）

在插件配置卡的「危险命令拦截」卡片点「管理关键词」打开弹窗，在弹窗里逐条添加、编辑或删除关键词（最多 100 条，每条最多 200 字符，不区分大小写的重复项会被拒绝）；卡片上实时显示已配置条数，保存后立即生效。Agent 执行 `ssh_exec` 或 `ssh_batch_exec` 时，只要远程命令包含任一关键词（不区分大小写、子串匹配），就会弹出 DSH 审批框请你确认；只有选「允许一次」才执行，拒绝或取消会直接终止并写 `danger-blocked` 审计。留空则不启用拦截。

审批需要会话处于可交互状态；后台任务若没有开放轮次，无法弹窗时会 **fail-closed 直接拒绝**（这是安全设计，不是故障）。

### 主机密钥校验（防中间人）

每次连接（含「测试连接」与批量执行）都会校验 SSH 主机密钥，避免中间人攻击。采用「带外确认」策略——首次连接不再无条件信任，必须人工核对指纹：

- **首次连接**：记下服务器的 ED25519/RSA 指纹（格式 `SHA256:...`，与 `ssh-keygen -lf` 一致）为「待确认」状态，**并拒绝本次连接**，防止首次连接即被中间人欺骗。指纹存到 DSH 凭据服务（独立键 `dsh-ssh/hostkey-<别名>`，与登录凭据隔离，跨会话持久，内部标记 `kind=pending`）。
- **确认指纹**：在服务器用 `ssh-keygen -lf <host_key.pub>` 获取指纹并核对一致后，通过配置卡该主机的「确认指纹」按钮（填入同样指纹），或 `ssh_hostkey(action="confirm", profile="别名", fingerprint="SHA256:...")` 确认。确认时强制比对填入值与待确认值，一致才升级为「已信任」（`kind=grant`），不一致报错拒绝。之后每次连接严格比对，不一致即拒绝握手并给出「期望/实际」两个指纹。
- **固定指纹（可选）**：直接在配置卡档案的「固定主机指纹」字段或 YAML 里填 `hostKey: "SHA256:..."`，该主机进入严格模式——只接受这一指纹，无需确认流程；可用 `ssh-keygen -lf <host_key.pub>` 获取。
- **密钥更换/清除**：服务器密钥合法更换后会进入新的「待确认」状态（报错含旧指纹供核对）；用配置卡该主机的「清除密钥」按钮或 `ssh_hostkey(action="clear", profile="别名")` 清除记录，下次连接重新走确认。
- **迁移兼容**：旧版本已信任的主机（grant）继续有效，无需重新确认，仅新主机启用严格确认。
- 指纹不匹配的报错给出期望值与实际值；无凭据服务时退化为「接受但告警」，不阻断无凭据的运行环境。连接结果里的 `hostKey` 字段标明本次是 `learned` / `verified` / `unverified`；待确认时连接报错的 `code` 为 `HOST_KEY_PENDING`（工具）或 `HOST_KEY_UNVERIFIED`（路由）。

「测试连接」按钮在「添加主机 / 编辑主机」弹窗内：只做一次握手探测（成功即断开），不占用连接配额。它使用弹窗里当前填写的档案字段和凭据，可在**保存前**验证尚未保存的主机；凭据只在本次探测的内存中使用，不写回配置或凭据服务，编辑时留空的凭据字段沿用已保存值。结果在弹窗内显示连接耗时或失败原因，明文凭据不回传浏览器。

安全约束：

- 每条连接必须归属一个 Agent 会话；无身份或跨会话访问连接会被拒绝。同一会话对同一档案重连会取代旧连接，但若旧连接仍有命令在执行则拒绝取代，避免中断长任务。
- 全局连接数上限 32（可在代码常量调整），满了需先 `ssh_disconnect` 释放。
- `ssh_exec` 的 stdout/stderr 各累积到 64 KiB 即停止（内存有界），超出置 `truncated=true`；连接到期或断开时会销毁仍在运行的命令流。

SFTP 文件读写说明：

- `ssh_sftp_read` 默认读 64 KiB，最大 1 MiB；更大文件用 `ssh_sftp_download` 下载到本地再处理。二进制用 `encoding: "base64"`。
- `ssh_sftp_write` 单次内容上限 1 MiB；`flag` 为 `w`（覆盖）、`a`（追加）、`wx`（仅新建）。二进制用 `encoding: "base64"`。
- `ssh_sftp_remove` 与 `ssh_sftp_rename` 的 `overwrite` 是不可逆操作，Agent 应先 `ssh_sftp_stat` 确认目标。
- `ssh_sftp_upload` / `ssh_sftp_download` 的本机路径相对会话工作区解析，不能读取或写入工作区外的本机文件。

## 快速上手：从零到第一次连接

下面以「让 Agent 查看远程服务器 `prod-web` 的磁盘占用」为例，走一遍完整流程。

**第 1 步 · 配置档案和凭据（只做一次）**

在配置卡添加一个主机档案：别名 `prod-web`、地址填服务器 IP、端口 `22`、用户名 `deploy`、认证方式选「私钥」并填本机私钥路径，保存。档案进入配置、凭据进入 DSH 凭据服务，之后不用重复。

**第 2 步 · 连接**

对 Agent 说：「连一下 prod-web，六小时后自动断开」。Agent 会调用：

```
ssh_connect { "profile": "prod-web", "ttl": "6h" }
```

返回的连接 ID（形如 `c3f1a2...`）要记下来，后续操作都靠它定位这条连接。不写 `ttl` 时用配置卡里的默认时限。

**第 3 步 · 执行远程命令**

对 Agent 说：「看看磁盘占用」。Agent 调用：

```
ssh_exec { "connectionId": "c3f1a2...", "command": "df -h" }
```

**第 4 步 · 断开**

对 Agent 说「断开吧」，会调用 `ssh_disconnect`。即使忘断开，连接也会在第 2 步指定的时限到期时自动关闭；中途想延长，用 `ssh_renew`。

## SFTP 操作示例

所有 SFTP 工具都先要一条有效连接的 `connectionId`。下面都是 Agent 实际下发的参数。

**列目录 / 看元信息**

```
ssh_sftp_list { "connectionId": "...", "path": "/var/log" }
ssh_sftp_stat { "connectionId": "...", "path": "/etc/hosts" }
```

`stat` 返回类型、大小、权限、属主属组和时间——删除或覆盖前先用它确认目标，是个好习惯。

**读文件**

```
ssh_sftp_read { "connectionId": "...", "path": "/etc/hosts" }
```

默认按 UTF-8 文本读，最多 64 KiB；二进制内容加 `"encoding": "base64"`（上限 1 MiB）。更大的文件用 `ssh_sftp_download` 拉到本地再处理。

**写文件**

```
ssh_sftp_write {
  "connectionId": "...",
  "remotePath": "/srv/app/config.yml",
  "content": "key: value\n",
  "flag": "w"
}
```

`flag`：`w` 覆盖（默认）、`a` 追加、`wx` 仅当文件不存在时新建。`mode` 是新建文件的权限位，十进制表示的八进制，如 `420` 即 0644。

**上传 / 下载**

```
ssh_sftp_upload   { "connectionId": "...", "localPath": "report.csv", "remotePath": "/tmp/report.csv" }
ssh_sftp_download { "connectionId": "...", "remotePath": "/var/log/app.log", "localPath": "app.log" }
```

本机路径相对会话工作区解析，不能读写工作区外的本机文件。

**建目录 / 改权限**

```
ssh_sftp_mkdir { "connectionId": "...", "path": "/srv/app/logs", "recursive": true }
ssh_sftp_chmod { "connectionId": "...", "path": "/srv/app/run.sh", "mode": 493 }
```

`493` 即 0755、`420` 即 0644。远程父目录须已存在（`recursive: true` 可逐级创建）。

**重命名 / 删除（不可逆，先 stat）**

```
ssh_sftp_rename { "connectionId": "...", "oldPath": "/tmp/a.txt", "newPath": "/tmp/b.txt" }
ssh_sftp_remove { "connectionId": "...", "path": "/tmp/b.txt" }
```

删非空目录要加 `"recursive": true`；`rename` 加 `"overwrite": true` 会先删除目标，两者都不可恢复。

## 连接时限（TTL）

每条连接从建立时独立计时，到期自动断开；续期从调用时刻重新计时，不影响其他连接。

时限字符串：`10m`、`30m`（分钟）、`1h`、`3h`、`6h`、`12h`、`18h`、`24h`（小时），也接受 `1d`（天）、`90 分钟`、`2 小时`、`500ms`；纯数字按小时计，最大 24 小时。工具参数也可直接传毫秒数。连接不指定时限时用配置卡的默认值（`10m / 30m / 1h / 3h / 6h / 12h / 18h / 24h`，默认 `1h`）。

连接建立后，配置卡主机列表会把对应主机行标为绿色，并显示「已连接 · 租期还剩 X」的实时倒计时（每 3 秒刷新）。行内的**续期**（橘色）按钮按配置卡的默认时限续期，**断开**（红色）按钮立即断开；操作结果提示 3 秒后自动消失。右侧栏另有「SSH 连接」面板，列出本会话所有连接及到期时间，可单独续期或断开。两处都是每 3 秒自动刷新。

- 用户说「连 prod-web，一小时后断」→ `ssh_connect(profile="prod-web", ttl="1h")`
- 用户说「再续六小时」→ `ssh_renew(connectionId="...", ttl="6h")`
- 用户说「列出我的连接」→ `ssh_connections()`（含到期时间与剩余毫秒）

## 已知限制

- 档案和凭据必须先配置；Agent 不能连接未预先定义的任意主机。
- SFTP 支持列目录、上传、下载、读、写、建目录、删除、重命名、stat、chmod/chown、符号链接（创建/读取）。暂不支持硬链接、tail 等高级操作。
- `ssh_sftp_read` 每次最多 1 MiB、`ssh_sftp_write` 每次最多 1 MiB；更大文件请走上传/下载。
- `ssh_exec` 的 stdout/stderr 各截断到 64 KiB。
- 连接数上限 32，每条连接占用一个 SSH 会话；建议用完即 `ssh_disconnect`。
- `ssh_set_credential` 的工具参数会进入会话记录；敏感环境下请在配置卡的「登录凭据」区输入，值不会留在会话里。

### 开发注意事项：新建文件缺 Low 完整性标签

本插件由 DSH 的低完整性 Agent 进程开发与加载。工作区根目录带 Windows 的
Low Mandatory Level 标签，其下新建的文件会继承该标签，低完整性进程才能读写。
若文件被从外部覆盖写出（Git checkout、提权脚本等），可能丢失 Low 标签、变成
Medium，此时低完整性进程无法删除/覆盖它，典型报错：

```
error: unable to unlink old 'lib/tools.js': Invalid argument
```

这与文件授权（DACL）无关——Windows 的完整性检查在 DACL 之前。补授权无效。

**自检**（普通权限即可，只读）：

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File .\scripts\check-integrity.ps1
```

输出 `全部正常（LOW）` 即健康；若列出 `无标签` 文件则按下面步骤修复。

**修复**（确认工作区干净、HEAD 有完整版本后）：

1. 提权删除缺标签的文件；若其所在目录也缺 Low 标签（`icacls <目录>` 末尾无
   `Mandatory Label\Low`），连空目录一起删掉。
2. 普通权限 `git checkout HEAD -- <路径>` 重建。新文件/目录从带 Low 标签的父目录
   继承 Low。
3. 重跑自检脚本确认全部为 LOW，再 `node --check` 验证语法。

> 不要试图用 `icacls /setintegritylevel` 给单个 Medium 文件补标签：设置完整性标签
> 需要 WRITE_DAC，低完整性进程没有该权限，会报 `Access is denied`。「删除 + 重建」
> 是唯一可靠的路径。

## 运行测试

所有回归测试与冒烟测试都在 `tests/` 目录，覆盖审计日志、危险命令拦截、备份、连接管理、凭据、SFTP、主机密钥、路由鉴权与工具边界等。用一条命令串行跑全部测试：

```powershell
npm test
```

逐个输出 `[ok]` / `[FAIL]` 并汇总通过数，任一失败退出码非零。测试用 Node 内置 `assert`，不依赖第三方框架；全部用替身（mock），不发真实网络请求、不依赖 approval 服务。若在本机 DSH 环境下提示找不到 node，可用环境变量 `DSH_NODE_BIN` 显式指定真实 `node.exe` 路径（DSH 内 `process.execPath` 指向 Electron 主程序，不能直接用来起子进程）。
