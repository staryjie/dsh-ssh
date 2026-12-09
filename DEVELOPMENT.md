# 开发文档

面向维护者：说明项目结构、如何本地验证、如何把改动装进 DSH、以及几条必须遵守的契约。使用者请看根目录 [README.md](../README.md)；想系统了解 DSH 插件开发的通用范式与踩坑史，请看 [DSH 插件开发指南](docs/DSH插件开发指南.md)。

## 项目结构

```
dsh-ssh/
├── index.js                 插件入口：注册工具、配置卡 schema、生命周期清理
├── client.js                浏览器侧：配置卡、右侧栏、备份导入导出 UI
├── cordis.patch.yml         bundle 补丁：向 profile 注册 dsh-ssh 配置命名空间
├── locale/{zh,en}.json      界面文案
├── icon.svg                 插件图标
├── lib/
│   ├── manager.js           SSH 连接管理：建连、TTL、按 Agent 隔离、断开
│   ├── tools.js             25 个 Agent 工具的定义与实现
│   ├── sftp-ops.js          SFTP 操作封装
│   ├── credentials.js       凭据读写（DSH 凭据服务，明文不落配置）
│   ├── profiles.js          主机档案解析与校验
│   ├── hostkeys.js          主机密钥校验：指纹计算、待确认(pending)→信任(grant)确认流程、指纹比对、固定指纹
│   ├── backup.js            备份包加密/解密纯函数（AES-256-GCM）
│   ├── backup-service.js    Host 侧备份服务：读配置+明文凭据、写回
│   ├── backup-routes.js     同源 webServer 路由，供 GUI 调备份服务
│   ├── connection-routes.js 同源 webServer 路由，供右侧栏查会话连接/续期/断开
├── tests/smoke-*.mjs         4 个冒烟测试（凭据/连接/SFTP/工具边界）
├── test-hostkeys.mjs        主机密钥校验单元测试（待确认/确认升级/固定指纹/异常）
├── scripts/check-integrity.ps1   Windows 完整性标签自检
└── scripts/README.md
```

## 依赖与运行契约

- `package.json`：`type: module`（纯 ESM）；依赖 `ssh2`、`@deepseek-ai/schemastery`；`engines.dsh: ^0.2.3-alpha.3`。
- `exports`：`.` → `index.js`，`./client` → `client.js`，`./locale/*.json`、`./icon`。
- `dsh.client.inject` 列出浏览器侧要用到的 DSH 客户端服务（locale、ui-slots、settings、plugin-manager、api-remotes、layout、sidebar-right、conversation、workspace）。改动 UI 用到新服务时必须在这里加依赖，否则加载报错。
- `dsh.bundle.patch` 指向 `cordis.patch.yml`。

### 三条不能破的契约

1. **凭据键必须是 `<scope>/<id>`，两段都匹配 `^[a-z][a-z0-9-]*$`。** `lib/credentials.js` 用 `keyFor()` 把别名规范化（`dsh-ssh/profile-<slug>`）。曾因写成 `dsh-ssh:profile:xxx`（冒号）导致 DSH 启动时凭据服务抛错，连带 7 个插件无法激活、整个桌面进程起不来。新增任何凭据写入路径都必须走 `keyFor()`。
2. **配置 schema 的字段必须 `.volatile()`。** `index.js` 的 `Config`（`defaultTtl`、`profiles`）都带 volatile：一是让「插件/扩展」页渲染可写配置卡，二是保存后无需重挂插件即可生效（`apply` 里用 getter 实时读）。
3. **本机路径限制在会话工作区内。** `makeLocalPathResolver()` 解析 upload/download 的本机路径，`..` 越界一律拒绝；`workingDirectory` 服务缺失时回退进程 cwd 但仍做校验。
4. **连接必须有归属、且全程有生命期监听。** 每条连接都必须带 `agentId`（无主连接被拒）；`client` 创建起就挂 `error`/`close` 监听，避免 keepalive 超时等异步错误没人接而拖垮宿主。断开连接时销毁其上仍在运行的 exec 流并打 `__dshAborted` 标记，中断的 exec 返回 `signal: 'aborted'` 而不是伪装成成功。
5. **两套凭据空间的写入要真正生效。** GUI 写 ref 空间、Agent 工具 `ssh_set_credential` 写 record 空间，而 `readCredential()` 里 ref 优先。因此 `writeCredential()` 写完 record 后必须 `unset` 同名 ref，否则工具写入会被旧 ref 盖住、写而不生效。备份导入恢复凭据同理。
6. **client.js 的按钮配色与瞬时提示。** 按钮基础类 `.dshssh-btn` 定义在状态色类之后，单类选择器同权重会被后者覆盖——续期/断开配色必须用双类 `.dshssh-btn.dshssh-renew` / `.dshssh-btn.dshssh-stop` 提高权重，且配置卡与右侧栏面板都要挂对应类。续期/断开后的「已续期 / 已断开」提示用 `flashMsg()`：3 秒后以函数式 setState 按引用相等清自己那条（`prev === obj ? null : prev`），避免误清期间触发的保存/备份提示。实时倒计时文案用 locale key `connLease`（`租期还剩 %t`），中英两处都要加。

## 本地验证

用真正的 node 做语法检查和测试。`$env:DSH_NODE_EXECUTABLE` 指向 `DSH Desktop.exe`，实测其 `--check` / `--version` 会透传给内置 Node（v24.x），可直接用于语法检查；若某环境不透传，改用 `C:\Users\stary\AppData\Roaming\dsh-desktop\harness\.desktop-bin\node.cmd` 或系统 `D:\nodejs\node.exe`。

```powershell
$NODE = 'C:\Users\stary\AppData\Roaming\dsh-desktop\harness\.desktop-bin\node.cmd'
# 语法检查
& $NODE --check index.js; & $NODE --check client.js
Get-ChildItem lib\*.js | ForEach-Object { & $NODE --check $_.FullName }
# 冒烟测试（不需要真实服务器，全部用注入的假 client / 内存凭据）
& $NODE tests/smoke-credentials.mjs
& $NODE tests/smoke-manager.mjs
& $NODE tests/smoke-sftp.mjs
& $NODE tests/smoke-tools-boundary.mjs
```

当前有两套测试，共 10 个文件，全部需要 `PASS` / `ALL OK` 才算过：

- `tests/smoke-*.mjs`（4 个）：凭据键格式与别名规范化、连接 TTL/隔离/上限、SFTP 操作、工具层安全边界（跨 Agent 隔离、凭据删除后拒绝、路径越界）。
- 根目录 `test-*.mjs`（6 个）：备份格式/加密、备份服务合并与密码守卫、备份路由（超限/非法 JSON 区分）、连接路由（sessionId 归属）、凭据 ref+record 双空间、GUI 与 Host 的 TTL/别名口径对齐。

一行跑全部：

```powershell
$NODE = $env:DSH_NODE_EXECUTABLE
Get-ChildItem tests\smoke-*.mjs, test-*.mjs | ForEach-Object { & $NODE $_.FullName }
```

改完 README 里的数字（工具数、时限、上限）记得同步核对 `grep name: 'ssh_' lib/tools.js` 的实际计数，避免文档与代码不符。

## 把改动装进运行中的 DSH

generation 是 profile 的文件快照（硬链接），改源码不会自动生效：

1. profile 根目录：`C:\Users\stary\AppData\Roaming\dsh-desktop\harness\profiles\desktop\`。
2. `cordis.patch.yml`（profile 级）注册本插件；`profiles\.generations\desired.json` 指向当前 generation 的 hash。
3. generation 内每个文件有两份硬链接：`node_modules\@local\dsh-ssh\` 与 `source\<hash>\`。
4. 通过正规插件管理器重装会生成新的 generation；若用直接同步文件的方式，必须同时更新两份硬链接，**并且重启 DSH**——ESM 在启动时加载，进程内不会热更新。

正规 API 的已知限制：`remove_bundle` 对已装 bundle 报 `bundle-in-use`、`set_plugin` 报 `unaddressable`；遇到时用直接同步 generation 文件 + 重启的办法。同步后可用 SHA256 逐文件校验一致性。

## Git 工作流

- 长期分支：`main`（发布）、`develop`（集成分支）。
- 每个任务从 `develop` 开 `feature/NNN-xxx` 分支，提交后 **squash merge** 回 `develop`，再删除 feature 分支。squash 后 feature 分支会被 git 判为「未合并」，删除前先用 `git diff --diff-filter=A --name-only develop <branch>` 确认没有 develop 缺失的独有文件，再用 `git branch -D` 强删。
- 发版：在 `main` 上 `git merge --no-ff develop`，打 `vX.Y.Z` tag，回 `develop`。
- 推送 GitHub（`https://github.com/staryjie/dsh-ssh.git`）：GCM 的辅助进程在 DSH 沙箱内无法创建命名管道，会报 `couldn't create signal pipe, Win32 error 5` / `could not read Username`。推送需要在放宽沙箱（danger-full-access）下执行。仓库已设 `http.sslBackend openssl`。

## Windows 完整性标签（本仓库特有）

工作区根带 Low 完整性标签，其下新建文件继承 Low；从外部覆盖写出（git checkout、提权脚本）会变 Medium，低完整性进程无法删除/覆盖，报 `error: unable to unlink old 'lib/tools.js': Invalid argument`。这与 DACL 无关，补授权无效。自检与修复见 [scripts/README.md](scripts/README.md) 和根目录 README 的「已知限制」。修复走「提权删除 + 普通权限 checkout 重建」，不要用 `icacls /setintegritylevel` 补单个文件（需要 WRITE_DAC，做不到）。

## 备份格式

`lib/backup.js`：格式标识 `dsh-ssh-backup`、版本 1；AES-256-GCM，PBKDF2-SHA256 迭代 210000、32 字节密钥、16 字节 salt、12 字节 IV、16 字节 tag；明文凭据加密后以 base64 放进 JSON。备份包上限 2 MiB，密码至少 6 字符。解密失败（密码错/文件损坏）会由 GCM tag 校验挡下。改这些常量前先想好旧备份的兼容性。
