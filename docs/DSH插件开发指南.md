# DSH Desktop 插件开发指南

> 本指南以 **`@staryjie/dsh-ssh`（SSH/SFTP 插件）从零到 v0.3.1 的真实开发过程**为线索，提炼可复用的 DSH Desktop 插件开发范式、契约与避坑清单。文中的代码、路径、事故均来自该插件的实际迭代；与之配套的还有本仓库的 [README.md](../README.md)（使用者视角）、[DEVELOPMENT.md](../DEVELOPMENT.md)（本插件维护说明）与 [TROUBLESHOOTING.md](../TROUBLESHOOTING.md)。
>
> 目标是让你照着做就能装得上、跑得起来、改得动，并且不重踩那些会让整个桌面进程崩掉的坑。

## 目录

1. [心智模型：DSH 插件到底是什么](#1-心智模型dsh-插件到底是什么)
2. [最小可安装骨架](#2-最小可安装骨架)
3. [Host 侧开发](#3-host-侧开发indexjs)
4. [凭据服务：最容易搞崩全局的地方](#4-凭据服务最容易搞崩全局的地方)
5. [配置：让插件页出现可写配置卡](#5-配置让插件页出现可写配置卡)
6. [Agent 工具注册](#6-agent-工具注册)
7. [Client 侧开发（浏览器 UI）](#7-client-侧开发浏览器-ui)
8. [GUI 与 Host 通信](#8-gui-与-host-通信)
9. [安装、热更新与重启语义](#9-安装热更新与重启语义)
10. [测试与验证](#10-测试与验证)
11. [避坑清单（血泪版）](#11-避坑清单血泪版)
12. [版本管理与发布节奏](#12-版本管理与发布节奏)
13. [一个功能从想法到上线的完整流程](#13-一个功能从想法到上线的完整流程)

---

## 1. 心智模型：DSH 插件到底是什么

DSH 里的“插件”以 **bundle 包**的形式交付。一个 bundle 就是一个普通 npm 包，通过 `package.json` 的 `dsh` 段声明它要做的事。它有两半，各自独立加载：

| 半边 | 入口 | 运行环境 | 能做什么 |
| --- | --- | --- | --- |
| **Host 侧** | `index.js`（`exports["."]`） | Harness 主进程（Node） | 注册工具、读写配置/凭据、持有任何长连接与敏感数据 |
| **Client 侧** | `client.js`（`exports["./client"]`） | 浏览器页面（Web） | 配置卡、右侧栏面板、头部按钮等 UI |

还有第三个东西把它“插”进用户的 profile：

- **`cordis.patch.yml`**：一段声明式补丁，向当前 profile 注册插件配置命名空间（`insert` 一行）。**它由 DSH 管理，插件代码绝不自己写它。**

三条铁律，先记住：

1. **插件包在工作区里写，用 `plugin_manager install_bundle <包目录>` 安装；不要去改 profile 的 `package.json` / `cordis.patch.yml`，不要在 profile 目录里 `pnpm install`，不要在 `$DSH_HOME` 里建包。**
2. **明文凭据只留在 Host。** 浏览器侧拿不到凭据值（`remote.credentials` 只能写 ref、读不到 value），需要凭据的操作一律通过 Host 侧的路由/工具完成。
3. **Host 侧 ESM 启动时加载，改了不会热更新；Client 侧经 Client HMR 到达已打开的页面，刷新页面即可。** 这个区别决定了每次改完要不要重启。

---

## 2. 最小可安装骨架

一个能装能跑的 bundle 至少要这些文件：

```
dsh-ssh/
├── package.json          包清单：name / exports / files / dsh 段 / engines
├── index.js              Host 入口：export function apply(ctx, config)
├── cordis.patch.yml       向 profile 注册配置命名空间
├── locale/
│   ├── zh.json           meta.title/description + 界面文案
│   └── en.json
├── icon.svg              原创或已授权图标（≤256KiB）
└── README.md             默认详情文档（详情页没给 meta.detail 时回退到这里）
```

`package.json` 关键字段（摘自本插件）：

```jsonc
{
  "name": "@staryjie/dsh-ssh",
  "version": "0.3.1",
  "private": true,
  "type": "module",                 // 纯 ESM
  "exports": {
    ".": "./index.js",
    "./client": "./client.js",
    "./locale/*.json": "./locale/*.json",
    "./icon": "./icon.svg"
  },
  "files": [                        // 每个运行时文件都要列进去，新增文件同步更新
    "index.js", "client.js", "lib", "cordis.patch.yml",
    "locale/*.json", "icon.svg", "README.md",
    "DEVELOPMENT.md", "TROUBLESHOOTING.md"
  ],
  "engines": { "dsh": "^0.2.3-alpha.3" },
  "dependencies": { "ssh2": "^1.17.0", "@deepseek-ai/schemastery": "3.20.0-alpha.2" },
  "dsh": {
    "client": {
      "platform": "web",
      "inject": [ /* 浏览器侧要用到的 DSH 客户端服务 id，见第 7 节 */ ]
    },
    "bundle": { "patch": "./cordis.patch.yml" }
  }
}
```

- **`files` 是白名单**：新增了 `lib/xxx.js` 但忘了把它所在的 `lib` 目录加进 `files`，装上去就会缺文件。本插件因为直接列了整个 `lib` 目录，后续新增路由文件才没踩这个坑。
- **显示元数据**走 locale：`meta.title` / `meta.description` 用句子式大写，跟随用户语言取对应 locale；`meta.detail` 可选（指向详情文档，缺失或 >1MiB 时详情页显示 Retry，默认回退 README）。
- **`dsh.client.inject` 是依赖声明**：UI 用到新的客户端服务时（比如后来加右侧栏，新增了 `dsh-client-ui-sidebar-right` / `dsh-client-ui-conversation` / `dsh-client-ui-workspace`），必须在这里补 id，否则加载报错。它只排激活顺序，**不是让你 require 这些包**。

**安装**用 `plugin_manager`：

```
plugin_manager action=install_bundle target="D:\Code\tools\dsh-ssh"
```

它会做包安装 + bundle 选择。装完看返回结果里的 `application` / `warnings` 字段判断成功与否，**不要靠翻日志**。`application: applied` 表示已生效；`restart-required` 才需要提示用户重启。

---

## 3. Host 侧开发（index.js）

Host 入口只有一种推荐写法：导出 `apply` 函数，可选导出 `inject`（依赖声明）和 `Config`（配置 schema）。

```js
import z from '@deepseek-ai/schemastery'

export const inject = ['tools', 'credentials']

export const Config = z.object({
  defaultTtl: z.string().default('1h').volatile(),
  profiles: z.any().default({}).volatile(),
})

export function apply(ctx, config) {
  // 用 getter 实时读 volatile 配置：GUI 保存后下一次调用立刻拿到新值
  const getProfiles = () => parseProfiles({ profiles: live(config?.profiles, {}) })

  // 注册工具：每个注册都放进 ctx.effect，卸载时自动清理
  for (const tool of createTools({ /* ... */ })) {
    ctx.effect(() => ctx.tools.register(tool))
  }

  // 会话销毁时只清理属于该会话的资源
  ctx.on('agent/created', function (payload) {
    const agentId = payload?.agent?.id
    if (!agentId) return
    const scope = this?.ctx ?? this
    if (!scope || typeof scope.effect !== 'function') return
    const dispose = scope.effect(() => () => manager.disconnectByAgent(agentId))
    ctx.effect(() => dispose)          // 双注册：agent.ctx 和插件 own effect 各留一份清理器
  })

  ctx.effect(() => () => manager.dispose())   // 插件卸载时兜底清理
}
```

几个必须遵守的点：

- **`export function apply(ctx, config) {}` 与服务类默认导出二选一**，不要混用。前者最直观，配 `inject` 数组声明依赖，`ctx.effect` / `ctx.on` 注册带生命周期的东西并返回 cleanup。
- **一切注册都包在 `ctx.effect()` 里**，返回的函数就是卸载清理器。工具、路由、事件监听都如此。这样插件停用/重载时不会残留。
- **资源必须有归属和完整生命期。** 本插件每条 SSH 连接都带 `agentId`（无主连接直接拒绝），client 一创建就挂 `error`/`close` 监听，避免异步错误没人接而拖垮宿主。
- **`live(value, fallback)` 统一取值**：volatile 字段在 `apply` 的 `config` 里是 `{ get() }` 包装，得先 `value.get()` 再 fallback。本插件所有读配置的地方都过这个helper。

关于 `ctx.get()` 取服务：`configEditor`、`webServer`、`workingDirectory` 这类服务**可能不存在**（旧版 DSH 或特定 profile），一律 `try/catch` 包起来，取不到就走降级分支——本插件的备份 UI、本机路径解析都这么处理，保证“某个服务缺失时只是对应功能不可用，而不是插件整体崩掉”。

---

## 4. 凭据服务：最容易搞崩全局的地方

**这是整个开发过程中最严重的一次事故，务必先看懂。**

DSH 的凭据键（`CredentialKey`）严格是 `<scope>/<id>`，**两段都必须匹配 `^[a-z][a-z0-9-]*$`（小写字母开头，只能小写字母/数字/连字符）**。本插件早期写成 `dsh-ssh:profile:xxx`（用冒号分隔），结果 DSH 启动时凭据服务解析失败：

```
TypeError: credential key "dsh-ssh:profile:test-local" must be "<scope>/<id>"
```

`credentials` 是**所有插件的基础依赖**，它一崩，连带 `authorization` / `mcp-account` / `remote-connection` / `dsh-ssh` / `config-manager` 等 7 个插件全部无法激活，整个桌面进程起不来，连安全模式都救不回来。

正确的封装（`lib/credentials.js`）：

```js
const SCOPE = 'dsh-ssh'
const KEY_SEGMENT_PATTERN = /^[a-z][a-z0-9-]*$/

function slug(alias) {
  return String(alias ?? '').trim().toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-').replace(/-+/g, '-').replace(/^-+|-+$/g, '')
}
function keyFor(alias) {
  const id = `profile-${slug(alias) || 'default'}`
  const key = `${SCOPE}/${id}`
  // 防御：任何不符合契约的键就地报错，绝不写进凭据文件
  if (!KEY_SEGMENT_PATTERN.test(SCOPE) || !KEY_SEGMENT_PATTERN.test(id)) {
    throw new Error(`凭据键「${key}」不符合 DSH 格式 <scope>/<id>`)
  }
  return key
}
```

**所有凭据写入路径必须走 `keyFor()`**，并在函数里做格式断言——哪怕别名来自用户输入、来自备份导入，也不能绕过。

### 两套凭据空间（另一个隐形坑）

本插件实际存在**两套互不相通的凭据空间**：

| 空间 | 写入方 | key/ref 语法 | API |
| --- | --- | --- | --- |
| **record 空间** | Agent 工具 `ssh_set_credential` | `dsh-ssh/profile-<slug>` | `credentials.modifyRecord/readRecord/deleteRecord/listRecords` |
| **ref 空间** | GUI 配置卡（静态 client） | `DSH_SSH_<SLUG>_PASSWORD`（大写 env 风格，`^[A-Za-z_][A-Za-z0-9_]*$`） | `ctx.remote.credentials` / Host 侧 `credentials.resolve/describe/unset` |

`readCredential()` 合并两者，**ref 视为 GUI 显式写入、优先级高于 record**。这带来一个必须记住的后果：

> `writeCredential()` 写完 record 后，必须 `unset` 掉同名 ref，否则旧 ref 会盖住新值，出现“工具写入成功但连接仍用旧密码”的写而不生效。备份导入恢复凭据同理。

`listCredentialAliases()` 也有讲究：record 空间能 `listRecords()` 枚举，但**凭据服务没有枚举 ref 的接口**，只能拿已知档案别名（配置里的 `profiles`）逐个 `describe()` 判断。所以“已删除配置的孤儿 ref”无法被列出——这是写进文档接受的已知限制，不是 bug。

---

## 5. 配置：让插件页出现可写配置卡

Host 只为**导出了带 `volatile` 字段的 Config schema** 的插件注册 settings namespace（namespace 就是 patch 的 `insert.id`）。所以：

```js
export const Config = z.object({
  defaultTtl: z.string().default('1h').volatile(),
  profiles: z.any().default({}).volatile(),
})
```

`volatile` 有两个作用：

1. 让「插件 / 扩展」页渲染出可写的配置卡；
2. 保存后**无需重挂插件**即可生效——因为 `apply` 里用 getter 实时读，不是启动时快照。

对应的 Client 侧通过 `ctx.configForms.get(CONFIG_ID)` 拿表单句柄（`CONFIG_ID` = patch 的 `insert.id`，这里是 `dsh-ssh`），读写走 `settings`/`settings.mutate`。配置改动由插件代码**绝不回写** `cordis.patch.yml`——那是 DSH 的地盘。若要在代码里改配置，用 Host 侧 `configEditor`：

```js
const editor = ctx.get('configEditor')
await editor.edit(ctx.fiber.entry, (current) => ({ ...current, field: value }))
```

`editor` 会校验候选、串行化写入、拒绝高层覆盖。

---

## 6. Agent 工具注册

工具在 `createTools()` 里集中定义，每个工具有 `name` / `description` / `parameters`（JSON Schema）/ `output.render` / `execute(args, exec)`。

关键点：

- **`owner(exec) = exec.agent?.id`**：每个操作要知道归属哪个会话/agent，用于资源隔离和权限判断。
- **本机路径必须限制在会话工作区内**：`resolveLocalPath` 用 `ctx.get('workingDirectory')` 的 `ensure(agent, signal)` 拿工作区根，相对/绝对路径都 `path.resolve` 后做 `path.relative` 越界校验，`..` 一律拒绝；服务缺失时回退进程 cwd 但仍校验。
- **输出有界**：exec 输出做截断，避免把任意长内容灌进会话上下文。
- **execute 里读取 volatile 配置要实时**：`getProfiles()` / `getDefaultTtl()` 是 getter，GUI 刚保存的新档案/新时限立刻可用。

注册方式见第 3 节：`for (const tool of createTools(...)) ctx.effect(() => ctx.tools.register(tool))`。

---

## 7. Client 侧开发（浏览器 UI）

Client 是静态 bundle，走 `__ModuleLoader__` 契约：

```js
(function () {
  var Loader = typeof window !== 'undefined' ? window.__ModuleLoader__ : null
  if (!Loader || typeof Loader.load !== 'function') return
  Loader.load({
    id: '@staryjie/dsh-ssh',
    factory: function (require) {
      var opt = (id) => { try { return require(id) } catch (_) { return null } }
      var React = opt('react')
      if (!React) {
        // 拿不到 React：安静降级为空 apply，不拖垮宿主页面
        exports.apply = function () {}
        exports.inject = INJECT
        return module.exports
      }
      // ... 组件定义 ...
      exports.apply = apply
      exports.inject = INJECT
      return module.exports
    },
  })
})()
```

要点：

- **factory 无副作用**；所有注册放 `apply(ctx)` 里，用 `ctx.effect` 管理清理。
- **`exports.inject` 列出要用到的客户端服务 id**（`slots` / `locale` / `remote` / `configForms` / `sidebarRight` / `sidebarRightTabs` 等），与 `package.json` 的 `dsh.client.inject` 对应。
- **不要 require 任何 `dsh-client-*` 包当模块**——`inject` 只排激活顺序，不提供可 require 的模块。自己写控件、复制原语的 markup/CSS、改类名加插件前缀（`dshssh-*`），但保留交互行为（Modal 的 focus/Escape、`role=switch` + `aria-checked`、Tooltip）。
- **文案全部走 Client locale**：`ctx.locale.register(NS, { zh, en })`，组件里用 `t('key')`。占位符用 `%x`（如 `租期还剩 %t`），避免和 DSH 自己的 `{name}` 插值冲突。新增文案中英两处都要加。
- **样式只用主题 token**：`--dsw-alias-*` 系列（如 `--dsw-alias-border-l`、`--dsw-alias-label-primary`），不要用硬编码颜色去贴宿主主题，也不要读别的插件 DOM/样式来估算位置，不要往 `document.body` 塞第二个 app。

### 注册 UI 入口的三种姿势

本插件实际用到的 slot（都在 `apply` 里用 `ctx.effect` 注册）：

```js
// 统一注入：配置读 + 写 + remote
function cardInject(sessionId) {
  var injected = ctx.remote ? { remote: ctx.remote } : {}
  if (typeof sessionId === 'string' && sessionId) injected.sessionId = sessionId
  if (settings) {
    injected.hooks = { settings: settings }
    injected.save = (value, revision) => settings.mutate(opsFrom(value), revision)
  }
  return injected
}

// slots.inject 优先：宿主按槽位生命周期决定何时注册，返回清理函数
function register(slotName, Component, key, inject) {
  var options = { name: slotName, key: key, locale: NS, inject: inject }
  var reg = () => ctx.slots.register(options, Component)
  return typeof ctx.slots.inject === 'function' ? ctx.slots.inject(slotName, reg) : reg()
}
```

1. **插件 / 扩展页配置卡**：`register('plugins.bundle.config', Card, KEY, cardInject)`。
2. **右侧栏面板**：先 `ctx.sidebarRightTabs.register({ id, kind, title, guide:[...] })` 声明一个 tab 类型，再把同一个组件注册到 `sidebar.right.pane.tab`（`key` 用插件 id 分发）。
3. **会话头部按钮**：注册到 `conversation.session.header.utilities`，点击调 `ctx.sidebarRight.openTab(kind)` 打开右侧栏。

**会话联动**的关键：DSH 会把当前会话 id 作为裸字符串传给 slot 的 `inject(sessionId)`（`sidebar.right.pane.tab` 等会话级槽位都是这个契约）。组件拿到 `sessionId` 后用 `useEffect` 依赖它重新拉数据，就能做到切换会话时面板实时刷新。本插件的连接面板正是靠 `agent.id === sessionId` 归属连接，切会话即重查。

---

## 8. GUI 与 Host 通信

浏览器侧**读不到明文凭据**，而备份导出/导入需要在 Host 侧“读明文凭据 + 读写配置”。本插件的解法是：**在 Host 侧 `webServer` 上注册同源 HTTP 路由，浏览器 `fetch` 同源路径调用**。`webServer` 是可选服务，取不到就降级（备份 UI 不可用，但不影响 Agent 工具）。

Host 侧（`lib/backup-routes.js`）：

```js
export function registerBackupRoutes(ctx, backupService, webServer) {
  if (!webServer || typeof webServer.register !== 'function') return
  ctx.effect(() => webServer.register({
    kind: 'exact', auth: 'required', path: '/dsh-ssh/backup/export',
    handler: (req, res, peer) => postJson(req, res, peer, async (body, out) => {
      const text = await backupService.exportBackup(body.password)
      sendJson(out, 200, { ok: true, text })
    }),
  }), 'dsh-ssh: POST /dsh-ssh/backup/export')
  // ... preview / import 同构
}
```

`postJson` 这层薄封装做了该有的边界防护，值得照抄：

- **鉴权**：`peer.principal.kind !== 'owner'` → 403（只有本机 owner 能碰明文凭据）。
- **方法/类型**：非 POST → 405 + `Allow`；`content-type` 非 `application/json` → 415。
- **有界读体**：`MAX_BODY_BYTES = 8 MiB`，超限就 `req.resume()` 把流 drain 掉再返回 413；读出错与非法 JSON 分开报 400，不让二者混淆。
- **错误收口**：handler 抛错统一 400 + message，不把底层堆栈原样回给浏览器。

**为什么不用 `ctx.remote`（Remote service）？** 因为 client 侧 `remote.credentials` 读不到 value，明文凭据必须留在 Host；而且早期 DSH 版本里，插件自定义 remote namespace 的注册并不稳定。同源路由是最稳、最可控的通道。备份服务集中在 `createBackupService()` 里，Agent 工具与 GUI 路由共用同一实现，避免两套逻辑漂移。

---

## 9. 安装、热更新与重启语义

这是最容易反复踩的“为什么我改了没生效”。

| 改动位置 | 生效方式 | 要不要重启 DSH |
| --- | --- | --- |
| `index.js` / `lib/*`（Host 侧 ESM） | 启动时加载，**不热更新** | **要**（改完必须重启） |
| `client.js`（浏览器侧） | Client HMR 到达已打开页面 | 不用，**刷新页面**即可 |
| locale / 文档 | 随 bundle 更新 | 视加载面，刷新或重启 |

**generation 快照坑**：profile 实际加载的是 `.generations/live/staryjie+dsh-ssh+<版本>+<hash>/node_modules/@staryjie/dsh-ssh/` 下的一份**快照**，不是你工作区里的源文件。直接改工作区不会改变已装的那份。

本插件的实战做法：

- 改完 Host 文件后，把工作区文件**同步到 active generation 目录**，并逐文件用 SHA256 校验一致；因为 AppData 在工作区外，这一步通常用 `danger-full-access` 提权的 `Copy-Item`。
- 正规 API 有时走不通：`remove_bundle` 会报 `bundle-in-use`、`set_plugin` 报 `unaddressable`，所以直接同步 generation 文件是务实选择，但要同步**两份**：active generation 目录 + 它的 `source/<hash>/` 快照。
- 同步完**提示用户重启**；Client 改动只提示刷新页面。
- 关闭插件用 `plugin_manager action=set_plugin target=... enabled=false`（纯文档更新不需要这步）。

一个判断技巧：如果“界面上配置卡还是旧的 / 只有一个档案 / 按钮颜色没变”，先问是 Host 还是 Client 的问题——客户端样式/文案问题刷新页面通常就好，工具行为/配置读写没变则多半是 Host 没重启。

---

## 10. 测试与验证

用**真正的 Node** 做语法检查和测试。本环境里 `$env:DSH_NODE_EXECUTABLE` 指向 `DSH Desktop.exe`，其 `--check`/`--version` 会透传给内置 Node（v24.x）；也可直接用 bundled 的 `node.cmd` 或系统 node。

```powershell
$NODE = 'C:\Users\stary\AppData\Roaming\dsh-desktop\harness\.desktop-bin\node.cmd'
& $NODE --check index.js
& $NODE --check client.js
Get-ChildItem lib\*.js | ForEach-Object { & $NODE --check $_.FullName }

# 冒烟测试：全部用注入的假 client / 内存凭据，不需要真实服务器
& $NODE tests/smoke-credentials.mjs
& $NODE tests/smoke-manager.mjs
& $NODE tests/smoke-sftp.mjs
& $NODE tests/smoke-tools-boundary.mjs
```

测试策略：

- **纯函数与边界用注入替身**：凭据读写、连接管理、工具参数校验都用假 client / 内存实现，避免依赖真实 SSH 服务器。
- **真实验证单独做**：连一台测试机（本插件用 `ser5-vm-317`）跑一遍 connect → exec → sftp → renew → disconnect，确认端到端。
- **验证装没装上、服务是否可用**：用 `cordis_inspect` 看 provider/method 目录与 schema；用 `ssh_connections()` / `ssh_list_credentials()` 这类只读接口确认状态。
- **界面验证**：能操作浏览器就刷新页面点一遍；浏览器控制被用户暂停时，退回代码层确认（读已安装文件、核对 SHA256、查 slot 注册代码）。

---

## 11. 避坑清单（血泪版）

按严重程度排序，每条都是本插件真实踩过的：

1. **凭据键用冒号 → 全局启动崩溃。** 键必须 `<scope>/<id>`、两段 `^[a-z][a-z0-9-]*$`。所有写入走 `keyFor()` 并就地断言。**这是唯一一次让整个 DSH 起不来的事故。**
2. **Host 改了不重启 = 没改。** ESM 启动加载，改 `index.js`/`lib/*` 必须重启；还要同步 generation 快照两份并校验 SHA256。
3. **Config 字段忘了 `.volatile()` → 配置卡出不来 / 改了要重挂。** 想要可写配置卡且保存即生效，字段必须 volatile + getter 实时读。
4. **两套凭据空间写而不生效。** GUI 写 ref、工具写 record，ref 优先；写完 record 必须 `unset` 同名 ref。
5. **`dsh.client.inject` 漏加服务 id → UI 加载报错。** 新增右侧栏/conversation 服务时尤其容易忘。
6. **`files` 白名单漏文件 → 装上去缺文件。** 新增 `lib/xxx.js` 时确认目录已在 `files` 里。
7. **Client 按钮配色被覆盖。** 基础类 `.dshssh-btn` 定义在状态色类**之后**，同权重单类选择器会被后面覆盖——状态配色必须用双类 `.dshssh-btn.dshssh-renew` / `.dshssh-btn.dshssh-stop` 提高权重，且配置卡和右侧栏两处都要挂。
8. **瞬时提示用固定 setTimeout 清 → 误清别的提示。** 用 `flashMsg`：3 秒后按引用相等 `prev === obj ? null : prev` 函数式清除，只清自己那条。
9. **可选服务不做降级 → 某版本缺服务就整体崩。** `configEditor` / `webServer` / `workingDirectory` 一律 try/catch，取不到走降级。
10. **资源无归属 / 无监听 → 拖垮宿主。** 连接带 `agentId`、挂 `error`/`close`、断开时销毁 exec 流并打中断标记；会话销毁只清自己的。
11. **本机路径不校验 → 越界读写。** 必须限制在会话工作区内。
12. **locale 只改了一半 → 另一语言显示占位符。** 中英两处都要加，占位符用 `%x`。
13. **不要 git commit 临时探针脚本。** `probe-*.cjs` 之类调试脚本用完删掉，别提交。
14. **CRLF 换行：** Windows 下用 `apply_patch` 编辑文件避免行尾问题；Git 会提示 `LF will be replaced by CRLF`，属正常。

---

## 12. 版本管理与发布节奏

本插件采用 **main / develop / feature 分支 + 小版本 tag** 的节奏：

- `main`：稳定发布线，每个正式版本打 tag（如 `v0.2.0` / `v0.3.1`）。
- `develop`：集成分支，功能分支完成后 squash 合入。
- `feature/00N-xxx`：每个功能/修复一个分支，做完 squash 合到 `develop`。
- 小步快跑：修一个显示问题就 bump 一个 patch 版本、装上去验证，出问题能快速定位到具体改动。

典型的发布动作：

```powershell
# 功能分支完成后
git checkout develop
git merge --squash feature/00N-xxx
git commit -m "feat: ..."
# 小版本：改 package.json version → commit → tag
git tag -a v0.3.1 -m "v0.3.1"
git push origin develop --follow-tags
```

> 一次合并时遇到过本地对象被占用导致普通 merge 失败，改用 git 底层 plumbing（`git write-tree` / `commit-tree` / `update-ref`）手工构造 merge commit 才完成——记住这个兜底手段。

---

## 13. 一个功能从想法到上线的完整流程

把上面串起来，以后照这个清单走：

1. **调研 API**：加载 `dsh-doc` skill，用 `cordis_inspect`（省略 query 看目录，再 `query:{platform,provider,method,input}` 看签名）和 `Slots.listSubTree` 确认要用到的 Host/Client 契约；不要猜 API。
2. **建 feature 分支**：从 `develop` 开 `feature/00N-xxx`。
3. **写 Host 侧**：`index.js` + `lib/*`，凭据过 `keyFor()`、配置 `.volatile()`、注册全包 `ctx.effect`、可选服务降级。
4. **写 Client 侧**：`client.js`，factory 无副作用、文案走 locale、样式用 token、`inject` 依赖补齐、`slots.inject` 注册入口。
5. **需要明文/敏感操作时**：Host 侧 `webServer` 同源路由 + `postJson` 边界防护，别用 client `remote` 读 value。
6. **本地验证**：node `--check` 全部文件 + 冒烟测试 + 真机端到端。
7. **装上去**：把工作区源码同步到 active generation 两份并校验 SHA256；提示用户**重启**（Host 改动）或**刷新页面**（Client 改动）。
8. **界面验收**：配置卡、右侧栏、按钮、文案逐项过；出问题先看是 Host 还是 Client。
9. **修缺陷、补文档**：README/DEVELOPMENT/TROUBLESHOOTING 同步更新（纯文档改动不用同步 generation、不用重启）。
10. **squash 合入 develop → bump 版本 → 打 tag → push**；把临时探针脚本清掉后再提交。

---

### 参考与延伸

- DSH 官方插件开发范式：`dsh-doc` skill 的 `references/plugin-development.md`、`host-plugin.md`、`configuration.md`、`ui-plugin.md`、`practices.md`。
- 本仓库：[README.md](../README.md)、[DEVELOPMENT.md](../DEVELOPMENT.md)、[TROUBLESHOOTING.md](../TROUBLESHOOTING.md)。
- 排障入口：`/dsh-ssh/backup/*` 路由、`credential key must be "<scope>/<id>"`、generation 快照 SHA256、`dsh.client.inject` 报错——在 TROUBLESHOOTING.md 里有对应专题。

> 这份指南是“活文档”：以后踩到新坑、发现新契约，请顺手补进对应的章节和[避坑清单](#11-避坑清单血泪版)，让下一个开发插件的人少走弯路。
