/**
 * @staryjie/dsh-ssh 网页端配置卡：DSH「插件 / 扩展」页里本插件的设置界面。
 *
 * 走官方静态 bundle 的客户端契约（参照 @deepseek-ai/dsh-timeline）：
 *   window.__ModuleLoader__.load({ id, factory(require){...} })
 *   apply(ctx) 里 ctx.configForms.get(patch 的 insert.id) 拿配置表单句柄，
 *   注册 plugins.bundle.config slot 时用 inject 提供 hooks.settings 与 save，
 *   组件从 props 拿 useSettings(selector) 读、save(draft, revision) 写。
 *   - defaultTtl：默认连接时限（只能从 10m / 30m / 1h / 3h / 6h / 12h / 18h / 24h 选，默认 1h）
 *   - profiles：服务器档案（别名 → host / port / username / auth）
 * UI：主机档案用列表展示，顶部「添加主机」按钮打开弹窗填写；凭据经
 * ctx.remote.credentials 存进 DSH 凭据服务（ref 空间），不写入配置、不回显明文。
 *
 * 拿不到 React / configForms 时安静降级为只读提示，不拖垮宿主页面。
 * 文案走 Client locale service，中英双语，跟随 DSH 界面语言。
 */
; (function () {
  var Loader = typeof window !== 'undefined' ? window.__ModuleLoader__ : null
  if (!Loader || typeof Loader.load !== 'function') return

  Loader.load({
    id: '@staryjie/dsh-ssh',
    factory: function (require) {
        var module = { exports: {} }
        var exports = module.exports
        var opt = function (id) { try { return require(id) } catch (_) { return null } }

        // apply 实际用到的运行时服务；降级分支与正常分支共用同一份，避免不一致。
        var INJECT = [
          'slots', 'locale', 'remote', 'remote.credentials', 'configForms',
          'sidebarRight', 'sidebarRightTabs',
        ]

        var React = opt('react')
        if (!React) {
          exports.apply = function () {}
          exports.inject = INJECT
          return module.exports
        }
      var h = React.createElement
      var useState = React.useState
      var useEffect = React.useEffect
      var useCallback = React.useCallback

      var NS = '@staryjie/dsh-ssh'
      var KEY = '@staryjie/dsh-ssh'
      var CONFIG_ID = 'dsh-ssh' // cordis.patch.yml 里的 insert.id
      var SLOT = 'plugins.bundle.config'
      var TAB_KIND = 'dsh-ssh-config'
      var CONN_KEY = '@staryjie/dsh-ssh/connections'
      var CONN_TAB_KIND = 'dsh-ssh-connections'
      var SIDEBAR_TAB_SLOT = 'sidebar.right.pane.tab'
      var AUDIT_READ_PATH = '/dsh-ssh/audit/read'
      var APPROVAL_LIST_PATH = '/dsh-ssh/approval/list'
      var APPROVAL_DECIDE_PATH = '/dsh-ssh/approval/decide'
      var APPROVAL_POLL_MS = 1200
      var AUDIT_PAGE_SIZE = 50
      var AUDIT_EVENTS = [
        'connect', 'exec', 'exec-error', 'sftp-error',
        'danger-prompt', 'danger-approved', 'danger-blocked',
      ]
      // 日志类别：执行日志与危险拦截互斥，合起来即全部事件；用于弹窗的粗筛下拉。
      var AUDIT_CATEGORIES = [
        { value: '', label: 'auditCategoryAll', events: [] },
        { value: 'danger', label: 'auditCategoryDanger', events: ['danger-prompt', 'danger-approved', 'danger-blocked'] },
        { value: 'exec', label: 'auditCategoryExec', events: ['connect', 'exec', 'exec-error', 'sftp-error'] },
      ]
      function auditCatEvents(category) {
        for (var i = 0; i < AUDIT_CATEGORIES.length; i++) {
          if (AUDIT_CATEGORIES[i].value === category) return AUDIT_CATEGORIES[i].events
        }
        return []
      }
      // 类别与单事件是叠加交集。联动规则：改动其一后若两者冲突（交集必空），
      // 自动清掉另一个，避免出现「选了危险拦截却留着 exec」这样查不到结果的困惑。
      // 抽成纯函数，测试文件 tests/test-audit-link.mjs 复刻同款实现验证。
      function auditLinkByCategory(category, event) {
        var events = auditCatEvents(category)
        return events.length && event && events.indexOf(event) < 0 ? '' : event
      }
      function auditLinkByEvent(category, event) {
        var events = auditCatEvents(category)
        return events.length && event && events.indexOf(event) < 0 ? '' : category
      }
      // 审计列表：危险类事件（danger-prompt/approved/blocked）的指令用红色显示。
      function auditIsDanger(event) {
        return event === 'danger-prompt' || event === 'danger-approved' || event === 'danger-blocked'
      }
      // 审计列表：没有 command 时按优先级取其他字段兜底；都没有则返回空串（由渲染显示占位符）。
      function auditDetail(row) {
        var keys = ['command', 'error', 'reason', 'keyword', 'tool', 'host']
        for (var i = 0; i < keys.length; i++) {
          var v = row[keys[i]]
          if (v !== undefined && v !== null && String(v) !== '') return String(v)
        }
        return ''
      }
      // 审计列表：极简时间标签 MM-DD HH:mm（本地时间），避免长 ISO 串挤占指令。
      function auditShortTime(ts) {
        if (!ts) return ''
        var d = new Date(ts)
        if (isNaN(d.getTime())) return String(ts).slice(0, 16)
        var p = function (n) { return n < 10 ? '0' + n : String(n) }
        return p(d.getMonth() + 1) + '-' + p(d.getDate()) + ' ' + p(d.getHours()) + ':' + p(d.getMinutes())
      }

      // 占位符用 %x，避免和 DSH 自己的 {name} 插值冲突。
      var zh = {
        title: 'SSH / SFTP 工具',
        subtitle: '让 Agent 按档案连接远程服务器、执行命令并传输文件。时限到期自动断开。',
        panelTitle: 'SSH / SFTP 配置',
        panelGuideDesc: '管理服务器档案、默认时限与登录凭据。',
        openPanel: '打开 SSH 配置',
        defaultTtl: '默认连接时限',
        presets: '快捷选择',
        profiles: '主机档案',
        profilesHint: 'Agent 用别名连接，不必每次给出主机和用户名。下方只显示当前会话已连接的主机；点「主机列表」查看和管理全部档案。',
        dangerTitle: '危险命令拦截',
        dangerHint: 'Agent 执行远程命令时，若命中下列关键词（不区分大小写、子串匹配），会弹窗请你确认后才执行；留空表示不启用拦截。',
        dangerLabel: '关键词（每行一个）',
        dangerPlaceholder: 'rm -rf\nshutdown\nmkfs',
        dangerInvalid: '关键词最多 100 条，每条最多 200 字符。',
        dangerSummary: '已配置 %n 条关键词',
        dangerManage: '管理关键词',
        dangerAdd: '添加',
        dangerNewPlaceholder: '输入关键词，如 rm -rf',
        dangerEmpty: '还没有关键词，留空表示不启用拦截。',
        dangerDup: '关键词「%a」已存在（不区分大小写）。',
        dangerTooMany: '关键词最多 100 条。',
        dangerTooLong: '关键词最多 200 字符。',
        apprTimeout: '审批超时（秒）',
        apprTimeoutHint: '危险命令弹窗在 %n 秒内未处理将自动拒绝执行。范围 30–600 秒。',
        apprTimeoutInvalid: '审批超时须为 30–600 之间的整数。',
        auditTitle: '审计日志',
        auditHint: '本机会话与命令操作记录（含危险命令拦截），存在 ~/.dsh-ssh/audit.jsonl。',
        auditManage: '查看日志',
        auditLoading: '读取中…',
        auditEmpty: '暂无审计记录。',
        auditFilterAll: '全部事件',
        auditCategoryAll: '全部类别',
        auditCategoryDanger: '危险指令拦截',
        auditCategoryExec: '执行日志',
        auditReload: '刷新',
        auditAliasAll: '全部档案',
        auditAgentPlaceholder: '会话 ID（完整）',
        auditFilterApply: '筛选',
        auditPrev: '上一页',
        auditNext: '下一页',
        auditPage: '第 %n 页',
        auditNoDetail: '—',
        noProfiles: '还没有主机档案，点「添加主机」新建一台。',
        addProfile: '添加主机',
        hostListBtn: '主机列表',
        hostListTitle: '主机档案列表',
        hostListHint: '在这里编辑、删除主机档案，管理登录凭据与主机指纹。已连接的主机可在此续期或断开。',
        noLiveHere: '本会话暂无已连接主机。点「主机列表」可查看和管理全部档案。',
        close: '关闭',
        edit: '编辑',
        remove: '删除',
        fieldAlias: '名称（别名）',
        fieldHost: '地址（域名、IPv4 或 IPv6）',
        fieldPort: '端口',
        fieldUser: '用户名',
        fieldHostKey: '固定主机指纹（可选）',
        hostKeyPlaceholder: 'SHA256:...（留空则首次连接需带外确认）',
        hostKeyHint: '留空 = 首次连接会记下待确认指纹并拒绝连接，需在服务器用 ssh-keygen -lf 核对后点「确认指纹」；填入后只接受该固定指纹。',
        hostKeyPinned: '固定指纹',
        hostKeyKnown: '已确认指纹',
        hostKeyPending: '待确认指纹',
        hostKeyNone: '未确认',
        hostKeyClear: '清除密钥',
        hostKeyCleared: '已清除该主机密钥记录，下次连接将重新要求确认。',
        hostKeyConfirm: '确认指纹',
        hostKeyConfirmTitle: '确认主机指纹',
        hostKeyConfirmHint: '请在服务器上执行 ssh-keygen -lf <主机公钥文件> 获取指纹，核对与下方一致后填入：',
        hostKeyConfirmPlaceholder: 'SHA256:...（从服务器核对得到）',
        hostKeyConfirmSubmit: '确认并记住',
        hostKeyConfirmed: '主机指纹已确认，现在可以连接。',
        fieldAuth: '认证方式',
        authPassword: '密码',
        authKey: 'SSH 私钥',
        aliasPlaceholder: '例如 prod-web',
        hostPlaceholder: '例如 server.example.com / 10.0.0.5',
        userPlaceholder: '例如 root',
        saving: '保存中…',
        save: '保存',
        reset: '撤销更改',
        saved: '已保存',
        saveFailed: '保存失败：%e',
        rejected: '更改未被接受，请重试或检查宿主连接。',
        loadFailed: '读取配置失败：%e',
        readonly: '当前配置不可写（只读或未连接宿主）。',
        loading: '正在读取配置…',
        invalid: '请检查：名称 / 地址 / 用户名不能为空，端口需在 1–65535 之间，名称不能重复。',
        dupAlias: '名称「%a」已存在，请换一个。',
        confirmDelete: '确认删除主机档案「%a」？',
        confirmDeleteWarn: '删除后该档案的凭据与主机指纹不会自动清除，需要时可单独清理。',
        confirmDeleteAction: '删除档案',
        credSection: '登录凭据',
        credHint: '凭据只存进 DSH 凭据服务，不写进配置、也不回显明文。留空表示不改动已保存的凭据。',
        credPassword: '密码',
        credPrivateKeyPath: '私钥文件路径',
        credPrivateKey: '私钥内容（PEM）',
        credPassphrase: '私钥口令',
        credSet: '保存',
        credClear: '清除',
        credConfigured: '已配置',
        credNotConfigured: '未配置',
        credNeedAlias: '请先填写名称，再设置凭据。',
        credSaved: '凭据已保存',
        credCleared: '凭据已清除',
        credWriteFailed: '凭据写入失败：%e',
        credUnavailable: '凭据服务不可用，请在会话里用 ssh_set_credential 设置。',
        addHost: '添加主机',
        editHost: '编辑主机',
        cancel: '取消',
        saveHost: '保存主机',
        summary: '默认时限 %t · %n 个档案',
        summaryNone: '未配置档案',
        docs: '用法：在会话里用 ssh_connect / ssh_exec / ssh_sftp_* 工具，profile 填下面的别名。SFTP 支持列目录、上传下载、读、写、建目录、删除、重命名、stat。凭据也可在会话里用 ssh_set_credential 设置。',
        backupTitle: '配置备份 / 恢复',
        backupHint: '导出会把主机档案和已保存的凭据加密打包成一个文件；明文凭据不会离开宿主。导入采用合并策略：同名档案覆盖、新档案追加、本机多出的保留。',
        backupPassword: '备份密码（至少 6 位）',
        backupExport: '导出备份文件',
        backupExporting: '正在导出…',
        backupExported: '备份已生成并开始下载',
        backupImportLabel: '备份文件内容（或选择文件）',
        backupChooseFile: '选择备份文件',
        backupPreview: '预览',
        backupPreviewing: '正在预览…',
        backupPreviewInfo: '备份：%n 个档案 · 导出于 %d · %c',
        backupWithCreds: '含加密凭据',
        backupNoCreds: '不含凭据',
        backupDoImport: '导入并合并',
        backupImporting: '正在导入…',
        backupImported: '导入完成：%n 个档案，写入 %w 项凭据',
        backupNeedPassword: '请填写至少 6 位的备份密码',
        backupNeedText: '请选择备份文件或粘贴备份内容',
        backupNeedPreviewPw: '此备份含加密凭据，预览与导入都需要备份密码',
        backupFailed: '备份操作失败：%e',
        backupReloadHint: '配置已更新；新档案会在下次打开此页时显示。',
        // 会话联动的连接面板
        connTitle: '当前会话的连接',
        connEmpty: '本会话还没有活跃连接。在会话里用 ssh_connect 连接服务器后，这里会实时显示。',
        connNoSession: '未获取到会话身份，无法列出连接。',
        connLoadFailed: '读取连接失败：%e',
        connRenew: '续期',
        connDisconnect: '断开',
        connRenewed: '已续期',
        connDisconnected: '已断开',
        connFailed: '操作失败：%e',
        connTTL: '时长',
        connRemaining: '剩余 %t',
        connLease: '租期还剩 %t',
        connExpires: '到期 %t',
        connRefreshHint: '每 3 秒自动刷新',
        connGuideDesc: '查看本会话已连接的主机，并续期或断开。',
        connTabTitle: 'SSH 连接',
        connOnline: '已连接',
        testConn: '测试连接',
        testing: '测试中…',
        connOK: '连接成功（%t）',
        connFail: '连接失败：%e',
        // 危险命令审批弹窗
        apprTitle: '危险命令确认',
        apprHint: 'Agent 请求执行一条命中危险关键词的命令，请核对后决定是否放行。拒绝或超时都会阻止执行。',
        apprKeyword: '命中关键词',
        apprCommand: '完整命令',
        apprTarget: '目标主机',
        apprFrom: '发起会话',
        apprAllow: '允许执行一次',
        apprDeny: '拒绝执行',
        apprBusy: '处理中…',
        apprDoneAllow: '已允许，命令继续执行',
        apprDoneDeny: '已拒绝，命令已取消',
        apprFailed: '操作失败：%e',
        apprExpires: '请在 %t 内决定',
        apprMultiple: '另有 %n 条待确认',
        apprNoTarget: '（未指定）',
        apprUnknown: '未知',
        apprLoadFail: '读取待确认命令失败：%e',
      }
      var en = {
        title: 'SSH / SFTP tools',
        subtitle: 'Let the Agent connect to remote servers by profile, run commands and transfer files. Connections close automatically when the TTL expires.',
        panelTitle: 'SSH / SFTP setup',
        panelGuideDesc: 'Manage host profiles, default TTL and login credentials.',
        openPanel: 'Open SSH setup',
        defaultTtl: 'Default connection TTL',
        presets: 'Presets',
        profiles: 'Hosts',
        profilesHint: 'The Agent connects by alias. The list below shows only hosts connected in this session. Click "Host list" to view and manage all profiles.',
        dangerTitle: 'Dangerous command guard',
        dangerHint: 'When the Agent runs a remote command containing any keyword below (case-insensitive substring match), it must ask you to confirm before execution. Leave empty to disable.',
        dangerLabel: 'Keywords (one per line)',
        dangerPlaceholder: 'rm -rf\nshutdown\nmkfs',
        dangerInvalid: 'At most 100 keywords, 200 characters each.',
        dangerSummary: '%n keywords configured',
        dangerManage: 'Manage keywords',
        dangerAdd: 'Add',
        dangerNewPlaceholder: 'Keyword, e.g. rm -rf',
        dangerEmpty: 'No keywords yet. Leave empty to disable the guard.',
        dangerDup: 'Keyword "%a" already exists (case-insensitive).',
        dangerTooMany: 'At most 100 keywords.',
        dangerTooLong: 'At most 200 characters per keyword.',
        apprTimeout: 'Approval timeout (seconds)',
        apprTimeoutHint: 'An unanswered dangerous-command dialog is denied automatically after %n seconds. Range 30–600 seconds.',
        apprTimeoutInvalid: 'Approval timeout must be an integer between 30 and 600.',
        auditTitle: 'Audit log',
        auditHint: 'Local session and command records (including danger interceptions) at ~/.dsh-ssh/audit.jsonl.',
        auditManage: 'View log',
        auditLoading: 'Loading…',
        auditEmpty: 'No audit records yet.',
        auditFilterAll: 'All events',
        auditCategoryAll: 'All categories',
        auditCategoryDanger: 'Danger blocks',
        auditCategoryExec: 'Execution logs',
        auditReload: 'Refresh',
        auditAliasAll: 'All hosts',
        auditAgentPlaceholder: 'Session ID (full)',
        auditFilterApply: 'Filter',
        auditPrev: 'Prev',
        auditNext: 'Next',
        auditPage: 'Page %n',
        auditNoDetail: '—',
        noProfiles: 'No hosts yet. Click "Add host" to create one.',
        addProfile: 'Add host',
        hostListBtn: 'Host list',
        hostListTitle: 'Host profiles',
        hostListHint: 'Edit or remove profiles here, and manage credentials and host fingerprints. Live connections can be renewed or disconnected here.',
        noLiveHere: 'No active connections in this session. Click "Host list" to view and manage all profiles.',
        close: 'Close',
        edit: 'Edit',
        remove: 'Remove',
        fieldAlias: 'Name (alias)',
        fieldHost: 'Address (domain, IPv4 or IPv6)',
        fieldPort: 'Port',
        fieldUser: 'Username',
        fieldHostKey: 'Pinned host fingerprint (optional)',
        hostKeyPlaceholder: 'SHA256:... (blank = out-of-band confirmation on first connect)',
        hostKeyHint: 'Blank = first connect records a pending fingerprint and refuses the connection; verify it on the server with ssh-keygen -lf then click "Confirm key". When set, only this pinned fingerprint is accepted.',
        hostKeyPinned: 'Pinned',
        hostKeyKnown: 'Confirmed',
        hostKeyPending: 'Awaiting confirmation',
        hostKeyNone: 'Not confirmed',
        hostKeyClear: 'Clear key',
        hostKeyCleared: 'Host key record cleared; next connect will require confirmation again.',
        hostKeyConfirm: 'Confirm key',
        hostKeyConfirmTitle: 'Confirm host fingerprint',
        hostKeyConfirmHint: 'Run ssh-keygen -lf <host public key> on the server, compare it with the value below, then enter it:',
        hostKeyConfirmPlaceholder: 'SHA256:... (verified from server)',
        hostKeyConfirmSubmit: 'Confirm and remember',
        hostKeyConfirmed: 'Host fingerprint confirmed; you can connect now.',
        fieldAuth: 'Auth',
        authPassword: 'Password',
        authKey: 'SSH private key',
        aliasPlaceholder: 'e.g. prod-web',
        hostPlaceholder: 'e.g. server.example.com / 10.0.0.5',
        userPlaceholder: 'e.g. root',
        saving: 'Saving…',
        save: 'Save',
        reset: 'Discard changes',
        saved: 'Saved',
        saveFailed: 'Save failed: %e',
        rejected: 'The change was not accepted. Retry or check the host connection.',
        loadFailed: 'Failed to read config: %e',
        readonly: 'Config is read-only (or host unavailable).',
        loading: 'Loading config…',
        invalid: 'Check: name / host / username must not be empty, port must be 1–65535, and aliases must be unique.',
        dupAlias: 'Name "%a" already exists. Choose another.',
        confirmDelete: 'Delete host "%a"?',
        confirmDeleteWarn: 'Credentials and host fingerprints for this host are not removed automatically; clear them separately if needed.',
        confirmDeleteAction: 'Delete host',
        credSection: 'Credentials',
        credHint: 'Credentials go only to the DSH credential service — never into config, never echoed back. Leave blank to keep the saved value.',
        credPassword: 'Password',
        credPrivateKeyPath: 'Private key path',
        credPrivateKey: 'Private key (PEM)',
        credPassphrase: 'Key passphrase',
        credSet: 'Save',
        credClear: 'Clear',
        credConfigured: 'Configured',
        credNotConfigured: 'Not configured',
        credNeedAlias: 'Enter a name before setting credentials.',
        credSaved: 'Credential saved',
        credCleared: 'Credential cleared',
        credWriteFailed: 'Failed to save credential: %e',
        credUnavailable: 'Credential service unavailable; use ssh_set_credential in the session instead.',
        addHost: 'Add host',
        editHost: 'Edit host',
        cancel: 'Cancel',
        saveHost: 'Save host',
        summary: 'TTL %t · %n profile(s)',
        summaryNone: 'No profiles configured',
        docs: 'Usage: in a session call ssh_connect / ssh_exec / ssh_sftp_* with a profile alias below. SFTP covers list, upload/download, read, write, mkdir, remove, rename and stat. Credentials can also be set with ssh_set_credential in the session.',
        backupTitle: 'Backup / restore',
        backupHint: 'Export bundles host profiles and saved credentials into one encrypted file; plaintext credentials never leave the host. Import merges: same-name profiles are replaced, new ones appended, extra local ones kept.',
        backupPassword: 'Backup password (at least 6 characters)',
        backupExport: 'Export backup file',
        backupExporting: 'Exporting…',
        backupExported: 'Backup generated and download started',
        backupImportLabel: 'Backup file content (or choose a file)',
        backupChooseFile: 'Choose backup file',
        backupPreview: 'Preview',
        backupPreviewing: 'Previewing…',
        backupPreviewInfo: 'Backup: %n profile(s) · exported %d · %c',
        backupWithCreds: 'with encrypted credentials',
        backupNoCreds: 'no credentials',
        backupDoImport: 'Import and merge',
        backupImporting: 'Importing…',
        backupImported: 'Imported: %n profile(s), %w credential(s) written',
        backupNeedPassword: 'Enter a backup password of at least 6 characters',
        backupNeedText: 'Choose a backup file or paste its content',
        backupNeedPreviewPw: 'This backup contains encrypted credentials; preview and import need the backup password',
        backupFailed: 'Backup operation failed: %e',
        backupReloadHint: 'Config updated; new profiles appear the next time this page opens.',
        // session-linked live connections panel
        connTitle: 'Connections in this session',
        connEmpty: 'No active connections in this session. Use ssh_connect in the session and they will appear here in real time.',
        connNoSession: 'No session identity available; cannot list connections.',
        connLoadFailed: 'Failed to load connections: %e',
        connRenew: 'Renew',
        connDisconnect: 'Disconnect',
        connRenewed: 'Renewed',
        connDisconnected: 'Disconnected',
        connFailed: 'Action failed: %e',
        connTTL: 'TTL',
        connRemaining: '%t left',
        connLease: '%t of lease left',
        connExpires: 'expires %t',
        connRefreshHint: 'Auto-refresh every 3s',
        connGuideDesc: 'See hosts connected in this session; renew or disconnect them.',
        connTabTitle: 'SSH connections',
        connOnline: 'Connected',
        testConn: 'Test connection',
        testing: 'Testing…',
        connOK: 'Connected (%t)',
        connFail: 'Connection failed: %e',
        // dangerous command approval dialog
        apprTitle: 'Confirm dangerous command',
        apprHint: 'The Agent requested a command that matched a dangerous keyword. Review it before allowing. Denying or timing out blocks execution.',
        apprKeyword: 'Matched keyword',
        apprCommand: 'Full command',
        apprTarget: 'Target host',
        apprFrom: 'Requested by session',
        apprAllow: 'Allow once',
        apprDeny: 'Deny',
        apprBusy: 'Working…',
        apprDoneAllow: 'Allowed; command is continuing',
        apprDoneDeny: 'Denied; command was cancelled',
        apprFailed: 'Action failed: %e',
        apprExpires: 'Decide within %t',
        apprMultiple: '%n more awaiting confirmation',
        apprNoTarget: '(none)',
        apprUnknown: 'unknown',
        apprLoadFail: 'Failed to load pending approvals: %e',
      }

      var TTL_PRESETS = ['10m', '30m', '1h', '3h', '6h', '12h', '18h', '24h']
      // 与 Host 侧 lib/manager.js 的 parseTtl 口径一致：合法写法都要保留，
      // 不能因为界面只提供预设 chip 就把备份/YAML 里的自定义值静默改成 1h。
      function isValidTtl(text) {
        if (typeof text !== 'string') return false
        var t = text.trim().toLowerCase()
        if (!/^(\d+(?:\.\d+)?)\s*(ms|s|m|h|d|小时|分钟|天)?$/.test(t)) return false
        return true
      }
      function ttlOptions(current) {
        var list = TTL_PRESETS.slice()
        var t = typeof current === 'string' ? current.trim().toLowerCase() : ''
        if (t && isValidTtl(t) && list.indexOf(t) < 0) list.push(t)
        return list
      }

      // 与 lib/credentials.js 的 refNamesFor 完全一致：别名 → 大写下划线 ref 前缀。
      function refNames(alias) {
        var s = String(alias || '').trim().toLowerCase()
          .replace(/[^a-z0-9-]+/g, '-').replace(/-+/g, '-').replace(/^-+|-+$/g, '')
          .toUpperCase().replace(/-/g, '_')
        if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(s)) s = 'DEFAULT'
        var p = 'DSH_SSH_' + s + '_'
        return {
          password: p + 'PASSWORD',
          privateKey: p + 'PRIVATE_KEY',
          privateKeyPath: p + 'PRIVATE_KEY_PATH',
          passphrase: p + 'PASSPHRASE',
        }
      }

      function fmt(tpl, vars) {
        return String(tpl).replace(/%(\w+)/g, function (m, k) {
          return vars[k] == null ? m : String(vars[k])
        })
      }

      // ---- 备份：同源调用 Host 注册的 webServer 路由（owner 权限） ---------
      var BACKUP_EXPORT_PATH = '/dsh-ssh/backup/export'
      var BACKUP_PREVIEW_PATH = '/dsh-ssh/backup/preview'
      var BACKUP_IMPORT_PATH = '/dsh-ssh/backup/import'
      var CONN_LIST_PATH = '/dsh-ssh/connections/list'
      var CONN_RENEW_PATH = '/dsh-ssh/connections/renew'
      var CONN_DISCONNECT_PATH = '/dsh-ssh/connections/disconnect'
      var CONN_TEST_PATH = '/dsh-ssh/connections/test'
      var CONN_HOSTKEY_PATH = '/dsh-ssh/connections/hostkey'
      function post(path, body, onOk, onErr) { return backupPost(path, body, onOk, onErr) }
      function fmtMs(ms) {
        var s = Math.max(0, Math.floor((ms || 0) / 1000))
        var d = Math.floor(s / 86400); s -= d * 86400
        var h = Math.floor(s / 3600); s -= h * 3600
        var m = Math.floor(s / 60); s -= m * 60
        if (d) return d + 'd ' + h + 'h'
        if (h) return h + 'h ' + m + 'm'
        if (m) return m + 'm ' + s + 's'
        return s + 's'
      }
      // 通用一次性提示：设置值后 ms 毫秒清掉"自己那条"；序号保证只有最后一次设置会被清，
      // 期间的新设置（或轮询重设相同文本）让旧定时器失效，不会闪烁或误清新值。
      // 两种模式共用这一套：
      //   · 整体提示（flashMsg / err / note）：不传 field，setFn 是字符串 state 的 setter，清成 null；
      //   · 弹窗字段错误（editing.err / hkConfirm.err）：传 field，setFn 是对象 state 的 setter，
      //     只把该字段写值/清空，不动对象其余部分（不关闭弹窗）；清空还要求值未变，兜底防误清。
      // token 计数器放在模块级 WeakMap、以 setter 为 key：React 的 setState 在同一次挂载期内引用稳定，
      // 组件重渲染重建包装函数时仍共享同一计数，旧定时器不会因新包装的计数从 0 开始而误清新提示。
      var autoClearSeq = new WeakMap()
      function withAutoClear(setFn, ms, field) {
        var delay = ms || 3000
        var seq = autoClearSeq.get(setFn)
        if (!seq) { seq = { n: 0 }; autoClearSeq.set(setFn, seq) }
        function clear(value) {
          if (field == null) { setFn(null); return }
          setFn(function (prev) {
            if (!prev || prev[field] !== value) return prev
            var next = {}
            Object.keys(prev).forEach(function (k) { next[k] = prev[k] })
            next[field] = ''
            return next
          })
        }
        return function (value) {
          var mine = ++seq.n
          if (field == null) setFn(value)
          else setFn(function (prev) {
            var next = {}
            Object.keys(prev || {}).forEach(function (k) { next[k] = prev[k] })
            next[field] = value
            return next
          })
          setTimeout(function () {
            if (mine === seq.n) clear(value)
          }, delay)
        }
      }
      // load 每 3 秒轮询：只在错误文本变化时重设，避免 withAutoClear 的定时器被反复推迟导致永不消失。
      var loadErrCache = {}
      function setLoadErr(key, text, apply) {
        if (loadErrCache[key] === text) return
        loadErrCache[key] = text
        apply(text)
      }
      // ---- 危险命令审批：跨会话共享的待审批队列 + 单一弹窗 -----------------
      // 每个会话头部挂一个 ApprovalMonitor 轮询，但弹窗只渲染一次（共享 bus.status），
      // 避免多个会话各弹一个窗。bus 放在闭包模块级，所有实例共享。
      var approvalBus = {
        items: [],
        status: null, // { id, tone, text }
        claimed: null, // 正在处理的审批 id，防止重复提交
        listeners: [],
        emit: function () {
          for (var i = 0; i < approvalBus.listeners.length; i++) approvalBus.listeners[i]()
        },
        setStatus: function (s) { approvalBus.status = s; approvalBus.emit() },
      }
      function useApproval() {
        var tickState = useState(0)
        var force = tickState[1]
        useEffect(function () {
          function listener() {
            force(function (n) { return n + 1 })
          }
          approvalBus.listeners.push(listener)
          return function () {
            var i = approvalBus.listeners.indexOf(listener)
            if (i >= 0) approvalBus.listeners.splice(i, 1)
          }
        }, [])
        return approvalBus
      }
      function approvalTarget(item) {
        var v = item && item.target
        if (!v) return ''
        if (typeof v === 'string') {
          try {
            var o = JSON.parse(v)
            if (o && typeof o === 'object') {
              if (Array.isArray(o)) return o.join(', ')
              if (o.alias && o.host) return o.alias + ' (' + o.host + (o.port ? ':' + o.port : '') + ')'
              if (o.host) return o.host + (o.port ? ':' + o.port : '')
            }
          } catch (_) { /* 普通字符串直接用 */ }
          return v
        }
        return String(v)
      }
      // 会话头部监听器：轮询全局待审批项，有则更新共享 bus。
      function ApprovalMonitor() {
        useEffect(function () {
          var alive = true
          function poll() {
            post(APPROVAL_LIST_PATH, {}, function (data) {
              if (!alive) return
              var next = (data && Array.isArray(data.pending)) ? data.pending : []
              var changed = next.length !== approvalBus.items.length ||
                next.some(function (it, i) { return it.id !== approvalBus.items[i]?.id })
              approvalBus.items = next
              if (changed) approvalBus.emit()
            }, function () { /* 轮询失败静默，下轮再试 */ })
          }
          poll()
          var timer = setInterval(poll, APPROVAL_POLL_MS)
          return function () { alive = false; clearInterval(timer) }
        }, [])
        return null
      }
      // 单一审批弹窗：展示完整命令、命中词、目标主机、发起会话；允许/拒绝。
      function ApprovalDialog(p) {
        var t = p.t
        var bus = useApproval() // 订阅 bus 变化重渲染；浮层全局唯一，无需多实例 owner 交接
        ensureCss()
        var items = bus.items
        if (!items.length) return null
        var item = items[0]
        var status = bus.status
        var statusSame = status && status.id === item.id
        var busy = statusSame && status.tone === 'busy'
        var decide = function (outcome) {
          if (!item || busy || !item.id) return
          if (bus.claimed && bus.claimed !== item.id) return
          bus.claimed = item.id
          bus.setStatus({ id: item.id, tone: 'busy', text: t('apprBusy') })
          post(APPROVAL_DECIDE_PATH, { id: item.id, outcome: outcome }, function () {
            bus.claimed = null
            bus.items = bus.items.filter(function (x) { return x.id !== item.id })
            bus.setStatus({ id: item.id, tone: 'ok', text: outcome === 'allowed-once' ? t('apprDoneAllow') : t('apprDoneDeny') })
            setTimeout(function () {
              if (bus.status && bus.status.id === item.id) bus.setStatus(null)
            }, 2500)
          }, function (e) {
            bus.claimed = null
            bus.setStatus({ id: item.id, tone: 'err', text: fmt(t('apprFailed'), { e: e && e.message ? e.message : e }) })
          })
        }
        var target = approvalTarget(item) || t('apprNoTarget')
        return h('div', { className: 'dshssh-modal', role: 'dialog', 'aria-modal': 'true' },
          h('div', { className: 'dshssh-modal-inner' },
            h('h3', { className: 'dshssh-modal-title' }, t('apprTitle')),
            h('p', { className: 'dshssh-appr-msg' }, t('apprHint')),
            h('dl', { className: 'dshssh-appr-kv' },
              h('dt', null, t('apprKeyword')),
              h('dd', { className: 'dshssh-appr-kw' }, item.keyword || t('apprUnknown')),
              h('dt', null, t('apprTarget')),
              h('dd', null, target),
              h('dt', null, t('apprFrom')),
              h('dd', null, item.sessionId || t('apprUnknown')),
            ),
            h('div', null,
              h('div', { className: 'dshssh-lbl' }, t('apprCommand')),
              h('div', { className: 'dshssh-appr-cmd' }, item.command || ''),
            ),
            items.length > 1 ? h('p', { className: 'dshssh-appr-msg' }, fmt(t('apprMultiple'), { n: items.length - 1 })) : null,
            Number.isFinite(item.remainingMs) ? h('p', { className: 'dshssh-appr-msg' }, fmt(t('apprExpires'), { t: fmtMs(item.remainingMs) })) : null,
            statusSame && status.tone !== 'busy' ? h('p', {
              className: 'dshssh-note', 'data-tone': status.tone,
            }, status.text) : null,
            h('div', { className: 'dshssh-appr-actions' },
              h('button', {
                type: 'button', className: 'dshssh-btn dshssh-deny',
                disabled: busy, onClick: function () { decide('rejected') },
              }, t('apprDeny')),
              h('button', {
                type: 'button', className: 'dshssh-btn dshssh-allow',
                disabled: busy, onClick: function () { decide('allowed-once') },
              }, busy ? t('apprBusy') : t('apprAllow')),
            ),
          ),
        )
      }

      function backupPost(path, body, onOk, onErr) {
        if (typeof fetch !== 'function') { onErr(new Error('fetch unavailable')); return }
        fetch(path, {
          method: 'POST',
          credentials: 'same-origin',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(body),
        }).then(function (r) {
          return r.json().catch(function () { return null }).then(function (data) {
            if (!r.ok || !data || !data.ok) {
              var msg = data && data.message ? data.message : ('HTTP ' + r.status)
              throw new Error(msg)
            }
            return data
          })
        }).then(onOk).catch(onErr)
      }
      function backupDownload(text, filename) {
        var blob = new Blob([text], { type: 'application/json;charset=utf-8' })
        var url = typeof URL !== 'undefined' && URL.createObjectURL ? URL.createObjectURL(blob) : null
        if (!url || typeof document === 'undefined') return
        var a = document.createElement('a')
        a.href = url
        a.download = filename
        if (document.body) document.body.appendChild(a)
        a.click()
        if (a.parentNode) a.parentNode.removeChild(a)
        setTimeout(function () { try { URL.revokeObjectURL(url) } catch (_) {} }, 2000)
      }

      // ---- 配置草稿：settings snapshot.value = { defaultTtl, profiles } ----
      function toRows(value) {
        var profiles = (value && value.profiles && typeof value.profiles === 'object') ? value.profiles : {}
        return Object.keys(profiles).sort().map(function (alias) {
          var p = profiles[alias] || {}
          return {
            alias: alias,
            host: p.host == null ? '' : String(p.host),
            port: p.port == null ? '22' : String(p.port),
            username: p.username == null ? '' : String(p.username),
            auth: p.auth === 'privateKey' ? 'privateKey' : 'password',
            hostKey: typeof p.hostKey === 'string' ? p.hostKey : '',
          }
        })
      }
      // 危险关键词规范化：与 Host 侧 lib/keywords.js 同规则——NFKC + 去零宽 +
      // 连续空白折叠 + 首尾去空格 + 小写。防止手机键盘的不间断/全角空格绕过判重。
      function normalizeKeyword(v) {
        return String(v == null ? '' : v)
          .normalize('NFKC')
          .replace(/[\u200B-\u200D\uFEFF\u2060]/g, '')
          .replace(/\s+/g, ' ')
          .trim()
          .toLowerCase()
      }
      function draftFrom(value) {
        var raw = value && typeof value.defaultTtl === 'string' ? value.defaultTtl.trim().toLowerCase() : ''
        var kw = value && Array.isArray(value.dangerousKeywords) ? value.dangerousKeywords : []
        var to = value && Number(value.approvalTimeout)
        var seenKw = Object.create(null)
        var normalizedKw = []
        kw.forEach(function (k) {
          var nk = normalizeKeyword(k)
          if (nk && !seenKw[nk]) { seenKw[nk] = 1; normalizedKw.push(nk) }
        })
        return {
          // 合法写法（含备份/YAML 导入的自定义值）一律保留；只有真正非法的才回退 1h。
          defaultTtl: isValidTtl(raw) ? raw : '1h',
          rows: toRows(value),
          dangerousKeywords: normalizedKw,
          approvalTimeout: Number.isInteger(to) && to >= 30 && to <= 600 ? to : 120,
        }
      }
      function equalDraft(a, b) {
        if (!a || !b || a.defaultTtl !== b.defaultTtl) return false
        if (a.approvalTimeout !== b.approvalTimeout) return false
        if ((a.dangerousKeywords || []).join('\n') !== (b.dangerousKeywords || []).join('\n')) return false
        if (a.rows.length !== b.rows.length) return false
        for (var i = 0; i < a.rows.length; i++) {
          var x = a.rows[i], y = b.rows[i]
          if (x.alias !== y.alias || x.host !== y.host || x.port !== y.port ||
              x.username !== y.username || x.auth !== y.auth ||
              (x.hostKey || '') !== (y.hostKey || '')) return false
        }
        return true
      }
      function validDraft(d) {
        var kw = d.dangerousKeywords || []
        if (kw.length > 100) return false
        for (var k = 0; k < kw.length; k++) if (typeof kw[k] !== 'string' || kw[k].length > 200) return false
        if (!Number.isInteger(d.approvalTimeout) || d.approvalTimeout < 30 || d.approvalTimeout > 600) return false
        var seen = Object.create(null)
        for (var i = 0; i < d.rows.length; i++) {
          var r = d.rows[i]
          if (!r.alias.trim() || !r.host.trim() || !r.username.trim()) return false
          var port = Number(r.port)
          if (!Number.isInteger(port) || port < 1 || port > 65535) return false
          var key = r.alias.trim()
          if (seen[key]) return false
          seen[key] = 1
        }
        return true
      }
      function opsFrom(d) {
        var profiles = Object.create(null)
        d.rows.forEach(function (r) {
          var alias = r.alias.trim()
          profiles[alias] = {
            alias: alias,
            host: r.host.trim(),
            port: Number(r.port),
            username: r.username.trim(),
            auth: r.auth,
            hostKey: (r.hostKey || '').trim(),
          }
        })
        var ttl = String(d.defaultTtl || '').trim().toLowerCase()
        if (!isValidTtl(ttl)) ttl = '1h'
        return [
          { op: 'set', path: ['defaultTtl'], value: ttl },
          { op: 'set', path: ['profiles'], value: profiles },
          { op: 'set', path: ['dangerousKeywords'], value: (d.dangerousKeywords || []).slice() },
          { op: 'set', path: ['approvalTimeout'], value: d.approvalTimeout },
        ]
      }

      // ---- 样式（组件内 <style>，卸载即移除，不污染全局） -----------------
      var CSS = [
        '.dshssh{display:grid;gap:14px;max-width:820px;padding:8px 0 0 8px;color:var(--dsw-alias-label-primary);font-size:13px;line-height:1.5}',
        '.dshssh-card{border:1px solid var(--dsw-alias-settings-card-stroke,var(--dsw-alias-border-l));background:var(--dsw-alias-settings-card-fill,transparent);border-radius:12px;padding:14px;display:grid;gap:10px}',
        '.dshssh-h{font-size:14px;font-weight:600;margin:0}',
        '.dshssh-sub{color:var(--dsw-alias-label-secondary);font-size:12px;margin:0}',
        '.dshssh-hint{color:var(--dsw-alias-label-tertiary);font-size:12px;margin:0}',
        '.dshssh-row{display:flex;gap:8px;align-items:center;flex-wrap:wrap}',
        '.dshssh-in{font:inherit;font-size:12px;padding:5px 8px;border-radius:8px;border:1px solid var(--dsw-alias-label-primary,#555);background:transparent;color:var(--dsw-alias-label-primary);min-width:0}',
        '.dshssh-in:focus{outline:2px solid var(--dsw-alias-link,currentColor);outline-offset:1px}',
        '.dshssh-lbl{min-width:64px;color:var(--dsw-alias-label-secondary);font-size:12px}',
        '.dshssh-unit{color:var(--dsw-alias-label-tertiary);font-size:12px}',
        '.dshssh-presets{display:flex;gap:6px;flex-wrap:wrap}',
        '.dshssh-chip{font:inherit;font-size:12px;padding:3px 10px;border-radius:999px;border:1px solid color-mix(in srgb,var(--dsw-alias-label-primary,#555) 40%,transparent);background:var(--dsw-alias-interactive-bg,rgba(127,127,127,.14));color:var(--dsw-alias-label-secondary);cursor:pointer}',
        '.dshssh-chip[data-on="1"]{border-color:var(--dsw-alias-link);color:var(--dsw-alias-link);background:var(--dsw-alias-interactive-bg-hover,rgba(127,127,127,.24))}',
        '.dshssh-hosts{display:grid;gap:4px}',
        '.dshssh-host{border:1px solid var(--dsw-alias-border-l);border-radius:10px;padding:4px 12px;display:flex;align-items:center;gap:10px;flex-wrap:wrap}',
        '.dshssh-host-main{flex:1 1 220px;min-width:0}',
        '.dshssh-host-title{display:flex;align-items:center;gap:8px;font-size:13px;font-weight:600}',
        '.dshssh-badge{font-size:10px;font-weight:500;padding:1px 7px;border-radius:999px;border:1px solid var(--dsw-alias-border-l);color:var(--dsw-alias-label-secondary)}',
        '.dshssh-host-meta{color:var(--dsw-alias-label-tertiary);font-size:11px;margin-top:2px;word-break:break-all}',
        '.dshssh-host-key{display:flex;align-items:center;gap:6px;margin-top:4px;min-width:0;flex-wrap:nowrap}',
        '.dshssh-fp{font-size:10px;color:var(--dsw-alias-label-secondary);flex:1 1 auto;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
        '.dshssh-audit-line{display:flex;align-items:baseline;gap:8px;min-width:0}',
        '.dshssh-audit-cmd{flex:1 1 auto;min-width:0;font-size:12px;color:var(--dsw-alias-label-primary);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
        '.dshssh-audit-cmd.dshssh-danger{color:var(--dsw-alias-state-error-primary,#ff453a)}',
        '.dshssh-audit-time{flex:0 0 auto;font-size:10px;color:var(--dsw-alias-label-tertiary)}',
        '.dshssh-fp-block{display:block;padding:8px 10px;border-radius:8px;background:var(--dsw-alias-interactive-bg,rgba(127,127,127,.12));line-height:1.5;white-space:normal;word-break:break-all;overflow:visible}',
        '.dshssh-badge.dshssh-pending{color:var(--dsw-alias-state-warn-primary,#ff9f0a);border-color:color-mix(in srgb,var(--dsw-alias-state-warn-primary,#ff9f0a) 55%,transparent)}',
        '.dshssh-host[data-online="1"]{border-color:var(--dsw-alias-state-success-primary,#34c759);background:color-mix(in srgb,var(--dsw-alias-state-success-primary,#34c759) 6%,transparent)}',
        '.dshssh-live{color:var(--dsw-alias-state-success-primary,#34c759);border-color:var(--dsw-alias-state-success-primary,#34c759)}',
        '.dshssh-btn.dshssh-renew{color:var(--dsw-alias-state-warn-primary,#ff9f0a);border-color:color-mix(in srgb,var(--dsw-alias-state-warn-primary,#ff9f0a) 55%,transparent)}',
        '.dshssh-btn.dshssh-stop{color:var(--dsw-alias-state-error-primary,#ff453a);border-color:color-mix(in srgb,var(--dsw-alias-state-error-primary,#ff453a) 55%,transparent)}',
        '.dshssh-btn{font:inherit;font-size:12px;padding:5px 12px;border-radius:8px;border:1px solid color-mix(in srgb,var(--dsw-alias-label-primary,#555) 40%,transparent);background:var(--dsw-alias-interactive-bg,rgba(127,127,127,.14));color:var(--dsw-alias-label-primary);cursor:pointer;white-space:nowrap}',
        '.dshssh-btn:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover,rgba(127,127,127,.24))}',
        '.dshssh-btn:disabled{opacity:.5;cursor:default}',
        '.dshssh-btn[data-primary="1"]{background:var(--dsw-alias-link,currentColor);border-color:transparent;color:var(--dsw-alias-bg-body,var(--dsw-alias-settings-card-fill,#fff))}',
        '.dshssh-btn.dshssh-confirm{color:var(--dsw-alias-state-warn-primary,#ff9f0a);border-color:color-mix(in srgb,var(--dsw-alias-state-warn-primary,#ff9f0a) 55%,transparent)}',
        '.dshssh-note{font-size:12px;padding:8px 12px;border-radius:10px;background:color-mix(in srgb,var(--dsw-alias-state-warn-primary,#ff9f0a) 12%,transparent);color:var(--dsw-alias-label-primary)}',
        '.dshssh-note[data-tone="ok"]{background:color-mix(in srgb,var(--dsw-alias-state-success-primary,#34c759) 12%,transparent)}',
        '.dshssh-note[data-tone="err"]{background:color-mix(in srgb,var(--dsw-alias-state-error-primary,#ff453a) 12%,transparent)}',
        '.dshssh-summary{display:flex;gap:8px;align-items:center;font-size:12px;color:var(--dsw-alias-label-secondary)}',
        '.dshssh-header-btn{display:inline-flex;align-items:center;gap:5px;height:26px;padding:0 8px;border-radius:7px;border:1px solid color-mix(in srgb,var(--dsw-alias-label-primary,#555) 40%,transparent);background:var(--dsw-alias-interactive-bg,rgba(127,127,127,.14));color:var(--dsw-alias-label-primary);font-size:12px;cursor:pointer;white-space:nowrap}',
        '.dshssh-header-btn:hover{background:var(--dsw-alias-interactive-bg-hover,rgba(127,127,127,.24))}',
        '.dshssh-header-btn span{font-weight:600}',
        '.dshssh-modal{position:fixed;inset:0;z-index:9999;display:flex;align-items:center;justify-content:center;padding:20px;background:rgba(0,0,0,.45);pointer-events:auto}',
        '.dshssh-modal-inner{width:100%;max-width:520px;max-height:90vh;overflow:auto;border-radius:14px;padding:18px;display:grid;gap:12px;background:var(--dsw-alias-bg-body,var(--dsw-alias-settings-card-fill,#fff));color:var(--dsw-alias-label-primary);border:1px solid var(--dsw-alias-border-l);box-shadow:0 12px 40px rgba(0,0,0,.28)}',
        '.dshssh-modal-title{display:flex;align-items:center;justify-content:space-between;font-size:15px;font-weight:600;margin:0}',
        '.dshssh-fields{display:grid;gap:10px}',
        '.dshssh-fields-row{display:grid;grid-template-columns:3fr 1fr;gap:10px}',
        '.dshssh-f{display:grid;gap:3px;min-width:0}',
        '.dshssh-f label{color:var(--dsw-alias-label-tertiary);font-size:11px}',
        '.dshssh-modal .dshssh-in{width:100%;box-sizing:border-box}',
        '.dshssh-ta{font:inherit;font-size:12px;padding:6px 8px;border-radius:8px;border:1px solid var(--dsw-alias-label-primary,#555);background:transparent;color:var(--dsw-alias-label-primary);min-height:72px;resize:vertical;width:100%;box-sizing:border-box}',
        '.dshssh-cred{border-top:1px dashed var(--dsw-alias-border-l);padding-top:8px;display:grid;gap:8px}',
        // 审批弹窗：命令等长文本用等宽 + 自动换行，按钮分色。
        '.dshssh-appr-kv{display:grid;grid-template-columns:auto 1fr;gap:6px 10px;font-size:12px;align-items:start}',
        '.dshssh-appr-kv dt{color:var(--dsw-alias-label-tertiary);white-space:nowrap}',
        '.dshssh-appr-kv dd{margin:0;min-width:0;overflow-wrap:anywhere;word-break:break-word}',
        '.dshssh-appr-cmd{font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:12px;white-space:pre-wrap;background:var(--dsw-alias-interactive-bg,rgba(127,127,127,.14));border-radius:8px;padding:8px 10px;max-height:180px;overflow:auto}',
        '.dshssh-appr-kw{color:var(--dsw-alias-state-error-primary,#ff453a);font-weight:600}',
        '.dshssh-appr-msg{font-size:12px;color:var(--dsw-alias-label-secondary)}',
        '.dshssh-appr-actions{display:flex;gap:8px;justify-content:flex-end;flex-wrap:wrap}',
        '.dshssh-btn.dshssh-allow{background:color-mix(in srgb,var(--dsw-alias-state-success-primary,#34c759) 22%,transparent);border-color:var(--dsw-alias-state-success-primary,#34c759)}',
        '.dshssh-btn.dshssh-deny{background:color-mix(in srgb,var(--dsw-alias-state-error-primary,#ff453a) 18%,transparent);border-color:var(--dsw-alias-state-error-primary,#ff453a)}',
        '.dshssh-configured{color:var(--dsw-alias-label-tertiary);font-size:11px}',
        '.dshssh-head{justify-content:space-between;flex-wrap:nowrap;gap:12px}',
      ].join('\n')
      var cssInjected = false
      function ensureCss() {
        if (cssInjected || typeof document === 'undefined') return
        cssInjected = true
        var el = document.createElement('style')
        el.setAttribute('data-dshssh', '1')
        el.textContent = CSS
        ;(document.head || document.documentElement).appendChild(el)
      }

      // 读配置快照，兼容两代 slot 契约：
      //   新契约：owner 注入 form = { state, mutate }，state 即 ConfigFormController.getSnapshot()
      //   旧契约：owner 消费 hooks.settings 后注入 useSettings(selector) hook
      function readSource(p) {
        if (p.form && p.form.state) return p.form.state
        var useSettings = p.useSettings
        return typeof useSettings === 'function' ? useSettings(function (s) { return s }) : null
      }

      // 取写入函数：新契约优先 form.mutate(ops, revision)，旧契约用注入的 save(value, revision)。
      function resolveSave(p) {
        if (p.form && typeof p.form.mutate === 'function') {
          return function (value, revision) { return p.form.mutate(opsFrom(value), revision) }
        }
        return typeof p.save === 'function' ? p.save : null
      }

      function Summary(p) {
        var t = p.t
        ensureCss()
        var source = readSource(p)
        var d = draftFrom(source && source.value)
        return h('div', { className: 'dshssh-summary' },
          d.rows.length ? fmt(t('summary'), { t: d.defaultTtl, n: d.rows.length }) : t('summaryNone'))
      }

      // 添加 / 编辑主机弹窗（纯渲染，表单状态由 Page 通过 editing 传入）。
      function HostDialog(p) {
        var t = p.t, e = p.editing
        if (!e) return null
        var f = e.fields, c = e.cred
        var isNew = e.index < 0
        var names = refNames(f.alias)
        var configured = function (k) {
          var v = p.credInfo[names[k]]
          return !!(v && v.configured)
        }
        var credFields = f.auth === 'privateKey'
          ? [
              { key: 'privateKeyPath', label: t('credPrivateKeyPath'), type: 'text' },
              { key: 'privateKey', label: t('credPrivateKey'), type: 'textarea' },
              { key: 'passphrase', label: t('credPassphrase'), type: 'password' },
            ]
          : [{ key: 'password', label: t('credPassword'), type: 'password' }]

        return h('div', {
          className: 'dshssh-modal',
          onMouseDown: function (ev) { if (ev.target === ev.currentTarget) p.onCancel() },
        }, h('div', { className: 'dshssh-modal-inner' },
          h('div', { className: 'dshssh-modal-title' },
            h('span', null, isNew ? t('addHost') : t('editHost') + ' · ' + (f.alias || '')),
          ),
          h('div', { className: 'dshssh-fields' },
            h('div', { className: 'dshssh-f' },
              h('label', null, t('fieldAlias')),
              h('input', {
                className: 'dshssh-in', type: 'text', value: f.alias,
                placeholder: t('aliasPlaceholder'),
                onChange: function (ev) { p.setField('alias', ev.target.value) },
              }),
            ),
            h('div', { className: 'dshssh-fields-row' },
              h('div', { className: 'dshssh-f' },
                h('label', null, t('fieldHost')),
                h('input', {
                  className: 'dshssh-in', type: 'text', value: f.host,
                  placeholder: t('hostPlaceholder'),
                  onChange: function (ev) { p.setField('host', ev.target.value) },
                }),
              ),
              h('div', { className: 'dshssh-f' },
                h('label', null, t('fieldPort')),
                h('input', {
                  className: 'dshssh-in', type: 'number', value: f.port,
                  onChange: function (ev) { p.setField('port', ev.target.value) },
                }),
              ),
            ),
            h('div', { className: 'dshssh-f' },
              h('label', null, t('fieldUser')),
              h('input', {
                className: 'dshssh-in', type: 'text', value: f.username,
                placeholder: t('userPlaceholder'),
                onChange: function (ev) { p.setField('username', ev.target.value) },
              }),
            ),
            h('div', { className: 'dshssh-f' },
              h('label', null, t('fieldAuth')),
              h('select', {
                className: 'dshssh-in', value: f.auth,
                onChange: function (ev) { p.setField('auth', ev.target.value) },
              },
                h('option', { value: 'password' }, t('authPassword')),
                h('option', { value: 'privateKey' }, t('authKey')),
              ),
            ),
            h('div', { className: 'dshssh-f' },
              h('label', null, t('fieldHostKey')),
              h('input', {
                className: 'dshssh-in', type: 'text', value: f.hostKey || '',
                placeholder: t('hostKeyPlaceholder'),
                onChange: function (ev) { p.setField('hostKey', ev.target.value) },
              }),
              h('p', { className: 'dshssh-hint' }, t('hostKeyHint')),
            ),
            h('div', { className: 'dshssh-cred' },
              h('p', { className: 'dshssh-hint' }, t('credHint')),
              credFields.map(function (cf) {
                var ph = configured(cf.key) ? t('credConfigured') : t('credNotConfigured')
                var input = cf.type === 'textarea'
                  ? h('textarea', {
                      className: 'dshssh-ta', value: c[cf.key] || '', placeholder: ph,
                      onChange: function (ev) { p.setCred(cf.key, ev.target.value) },
                    })
                  : h('input', {
                      className: 'dshssh-in', type: cf.type, value: c[cf.key] || '', placeholder: ph,
                      onChange: function (ev) { p.setCred(cf.key, ev.target.value) },
                    })
                return h('div', { className: 'dshssh-f', key: cf.key },
                  h('label', null, cf.label),
                  input,
                  configured(cf.key)
                    ? h('span', { className: 'dshssh-configured' },
                        t('credConfigured'),
                        h('button', {
                          type: 'button', className: 'dshssh-btn',
                          onClick: function () { p.onClearCred(names[cf.key]) },
                        }, t('credClear')),
                      )
                    : null,
                )
              }),
            ),
            e.err ? h('div', { className: 'dshssh-note', 'data-tone': 'err' }, e.err) : null,
            e.testNote ? h('div', { className: 'dshssh-note', 'data-tone': e.testNote.tone }, e.testNote.text) : null,
          ),
          h('div', { className: 'dshssh-row' },
            h('button', {
              type: 'button', className: 'dshssh-btn', 'data-primary': '1',
              disabled: !p.writable, onClick: p.onSave,
            }, t('saveHost')),
            h('button', {
              type: 'button', className: 'dshssh-btn',
              disabled: p.testBusy === (f.alias || '').trim(), onClick: p.onTest,
            }, p.testBusy === (f.alias || '').trim() ? t('testing') : t('testConn')),
            h('button', { type: 'button', className: 'dshssh-btn', onClick: p.onCancel }, t('cancel')),
          ),
        ))
      }

      // 待确认主机指纹的确认弹窗：展示待确认指纹，要求带外核对后填入同样指纹。
      function HostKeyConfirmDialog(p) {
        var t = p.t, c = p.value
        if (!c) return null
        return h('div', {
          className: 'dshssh-modal',
          onMouseDown: function (ev) { if (ev.target === ev.currentTarget && !c.busy) p.onCancel() },
        }, h('div', { className: 'dshssh-modal-inner' },
          h('div', { className: 'dshssh-modal-title' },
            h('span', null, t('hostKeyConfirmTitle') + ' · ' + (c.alias || '')),
          ),
          h('div', { className: 'dshssh-fields' },
            h('p', { className: 'dshssh-hint' }, t('hostKeyConfirmHint')),
            c.pending ? h('code', { className: 'dshssh-fp dshssh-fp-block' }, c.pending) : null,
            h('div', { className: 'dshssh-f' },
              h('input', {
                className: 'dshssh-ta dshssh-bk-ta', type: 'text', value: c.value,
                placeholder: t('hostKeyConfirmPlaceholder'),
                disabled: !!c.busy,
                onChange: function (ev) { p.onValue(ev.target.value) },
              }),
            ),
            c.err ? h('div', { className: 'dshssh-note', 'data-tone': 'err' }, c.err) : null,
          ),
          h('div', { className: 'dshssh-row' },
            h('button', {
              type: 'button', className: 'dshssh-btn', 'data-primary': '1',
              disabled: !!c.busy, onClick: p.onSubmit,
            }, c.busy ? '…' : t('hostKeyConfirmSubmit')),
            h('button', {
              type: 'button', className: 'dshssh-btn', disabled: !!c.busy, onClick: p.onCancel,
            }, t('cancel')),
          ),
        ))
      }

      function Page(p) {
        var t = p.t, save = resolveSave(p), remote = p.remote
        ensureCss()
        var source = readSource(p)
        var value = source && source.value
        var status = (source && source.status) || 'unavailable'
        var writable = !!(source && source.writable)
        var revision = source && source.revision
        var base = draftFrom(value)

        var draft, setDraft
        try {
          var pair = useState(base)
          draft = pair[0]; setDraft = pair[1]
        } catch (_) {
          draft = base; setDraft = function () {}
        }
        var note = useState(null)
        var msg = note[0], setMsg = withAutoClear(note[1], 3000)
        var credInfoPair = useState({})
        var credInfo = credInfoPair[0], setCredInfo = credInfoPair[1]
        var editingPair = useState(null)
        var editing = editingPair[0], setEditing = editingPair[1]
        var setEditingErr = withAutoClear(setEditing, 3000, 'err')
        var listPair = useState(false)
        var listOpen = listPair[0], setListOpen = listPair[1]
        var bkPair = useState({ password: '', text: '', busy: '', info: null, fileName: '' })
        var bk = bkPair[0], setBk = bkPair[1]
        // 当前会话的连接列表：右侧栏配置 tab 会注入 sessionId；插件配置页没有会话，不高亮。
        var sessionId = p.sessionId
        var connState = useState([])
        var conns = connState[0], setConns = connState[1]
        var connBusyState = useState('')
        var connBusy = connBusyState[0], setConnBusy = connBusyState[1]
        var testBusyState = useState('')
        var testBusy = testBusyState[0], setTestBusy = testBusyState[1]
        var hostKeyInfoState = useState({})
        var hostKeyInfo = hostKeyInfoState[0], setHostKeyInfo = hostKeyInfoState[1]
        // 待确认主机的「填指纹确认」弹窗：{ alias, pending, value, busy }
        var hkConfirmPair = useState(null)
        var hkConfirm = hkConfirmPair[0], setHkConfirm = hkConfirmPair[1]
        var setHkErr = withAutoClear(setHkConfirm, 3000, 'err')
        // 删除档案的应用内二次确认：window.confirm 在 DSH WebView 常被拦截/禁用，
        // 不能依赖它（旧实现 catch 后直接删除，等于没有确认）。
        var delPair = useState(null)
        var delTarget = delPair[0], setDelTarget = delPair[1]
        // 危险关键词管理弹窗：列表式增删改查，配置结构仍是 dangerousKeywords 数组。
        var kwOpenPair = useState(false)
        var kwOpen = kwOpenPair[0], setKwOpen = kwOpenPair[1]
        var kwEditPair = useState(null) // { index, value }：行内编辑中的那条
        var kwEdit = kwEditPair[0], setKwEdit = kwEditPair[1]
        var kwNewPair = useState('')
        var kwNew = kwNewPair[0], setKwNew = kwNewPair[1]
        // 审计日志弹窗：只读查询 Host 侧审计服务。
        var auditOpenPair = useState(false)
        var auditOpen = auditOpenPair[0], setAuditOpen = auditOpenPair[1]
        var auditRowsPair = useState([])
        var auditRows = auditRowsPair[0], setAuditRows = auditRowsPair[1]
        var auditBusyPair = useState(false)
        var auditBusy = auditBusyPair[0], setAuditBusy = auditBusyPair[1]
        var auditFilterPair = useState('')
        var auditFilter = auditFilterPair[0], setAuditFilter = auditFilterPair[1]
        var auditCategoryPair = useState('')
        var auditCategory = auditCategoryPair[0], setAuditCategory = auditCategoryPair[1]
        var auditAliasPair = useState('')
        var auditAlias = auditAliasPair[0], setAuditAlias = auditAliasPair[1]
        var auditAgentPair = useState('')
        var auditAgent = auditAgentPair[0], setAuditAgent = auditAgentPair[1]
        var auditOffsetPair = useState(0)
        var auditOffset = auditOffsetPair[0], setAuditOffset = auditOffsetPair[1]
        var auditHasMorePair = useState(false)
        var auditHasMore = auditHasMorePair[0], setAuditHasMore = auditHasMorePair[1]
        var patchBk = function (patch) {
          setBk(function (prev) {
            var next = {}
            Object.keys(prev).forEach(function (k) { next[k] = prev[k] })
            Object.keys(patch).forEach(function (k) { next[k] = patch[k] })
            return next
          })
        }

        var api = remote && remote.credentials

        var refresh = function () {
          if (!api || typeof api.describe !== 'function') return
          var refs = []
          var collect = function (alias) {
            var n = refNames(alias)
            Object.keys(n).forEach(function (k) { refs.push(n[k]) })
          }
          draft.rows.forEach(function (r) { collect(r.alias) })
          if (editing && editing.fields.alias.trim()) collect(editing.fields.alias)
          if (!refs.length) return
          Promise.resolve(api.describe(refs)).then(function (response) {
            var views = response && response.ok ? response.value : null
            if (views && typeof views === 'object') setCredInfo(function (prev) {
              var next = {}
              Object.keys(prev || {}).forEach(function (k) { next[k] = prev[k] })
              Object.keys(views).forEach(function (k) { next[k] = views[k] })
              return next
            })
          }).catch(function () {})
        }

        var loadConns = function () {
          if (!sessionId) { setConns([]); return }
          post(CONN_LIST_PATH, { sessionId: sessionId }, function (data) {
            setConns((data && data.connections) || [])
          }, function () { setConns([]) })
        }
        var connAct = function (c, renew) {
          setConnBusy(c.id)
          setMsg(null)
          var body = renew
            ? { sessionId: sessionId, id: c.id, ttl: draft.defaultTtl }
            : { sessionId: sessionId, id: c.id }
          post(renew ? CONN_RENEW_PATH : CONN_DISCONNECT_PATH, body, function () {
            setConnBusy(''); setMsg({ tone: 'ok', text: renew ? t('connRenewed') : t('connDisconnected') }); loadConns()
          }, function (e) {
            setConnBusy(''); setMsg({ tone: 'err', text: fmt(t('connFailed'), { e: (e && e.message) || e }) })
          })
        }
        // 从弹窗当前表单取档案与凭据做连通性探测：临时值不落盘，编辑时留空的凭据字段沿用已保存值。
        var testAct = function () {
          if (!editing) return
          var f = editing.fields
          var alias = f.alias.trim(), host = f.host.trim(), username = f.username.trim()
          var port = Number(f.port)
          if (!alias || !host || !username || !Number.isInteger(port) || port < 1 || port > 65535) {
            patchEditing(function (e) { e.err = t('invalid'); e.testNote = null })
            return
          }
          var cred = {}
          Object.keys(editing.cred).forEach(function (k) { if (editing.cred[k]) cred[k] = editing.cred[k] })
          setTestBusy(alias)
          patchEditing(function (e) { e.err = ''; e.testNote = null })
          post(CONN_TEST_PATH, {
            alias: alias,
            profile: { host: host, port: port, username: username, auth: f.auth, hostKey: (f.hostKey || '').trim() },
            credential: cred,
          }, function (data) {
            setTestBusy('')
            var note = (data && data.ok)
              ? { tone: 'ok', text: fmt(t('connOK'), { t: fmtMs(data.elapsedMs) }) }
              : { tone: 'err', text: fmt(t('connFail'), { e: (data && data.error) || 'unknown' }) }
            patchEditing(function (e) { if (e) e.testNote = note })
          }, function (e) {
            setTestBusy('')
            patchEditing(function (x) { if (x) x.testNote = { tone: 'err', text: fmt(t('connFail'), { e: (e && e.message) || e }) } })
          })
        }
        var loadHostKeys = function () {
          if (!post) return
          draft.rows.forEach(function (r) {
            post(CONN_HOSTKEY_PATH, { alias: r.alias, action: 'show' }, function (data) {
              if (!data || !data.ok) return
              setHostKeyInfo(function (prev) {
                var next = {}
                Object.keys(prev).forEach(function (k) { next[k] = prev[k] })
                next[r.alias] = data
                return next
              })
            }, function () {})
          })
        }
        var hostKeyClearAct = function (r) {
          post(CONN_HOSTKEY_PATH, { alias: r.alias, action: 'clear' }, function (data) {
            if (data && data.ok) {
              setHostKeyInfo(function (prev) {
                var next = {}
                Object.keys(prev).forEach(function (k) { next[k] = prev[k] })
                next[r.alias] = data
                return next
              })
              setMsg({ tone: 'ok', text: t('hostKeyCleared') })
            }
          }, function (e) {
            setMsg({ tone: 'err', text: fmt(t('connFail'), { e: (e && e.message) || e }) })
          })
        }
        var openHkConfirm = function (r) {
          setListOpen(false)
          var info = hostKeyInfo[r.alias] || {}
          setHkConfirm({ alias: r.alias, pending: info.pending || info.recorded || '', value: '', busy: '' })
        }
        var submitHkConfirm = function () {
          if (!hkConfirm || hkConfirm.busy) return
          var alias = hkConfirm.alias
          var supplied = (hkConfirm.value || '').trim()
          if (!supplied) {
            setHkErr(t('hostKeyConfirmPlaceholder'))
            return
          }
          setHkConfirm(function (prev) { return Object.assign({}, prev, { busy: '1', err: '' }) })
          post(CONN_HOSTKEY_PATH, { alias: hkConfirm.alias, action: 'confirm', fingerprint: supplied }, function (data) {
            setHkConfirm(null)
            if (data && data.ok) {
              setHostKeyInfo(function (prev) {
                var next = {}
                Object.keys(prev).forEach(function (k) { next[k] = prev[k] })
                next[alias] = data
                return next
              })
              setMsg({ tone: 'ok', text: t('hostKeyConfirmed') })
            }
          }, function (e) {
            // 必须清 busy：否则确认失败（如指纹不匹配）后弹窗永久停在忙碌态，
            // 确认/取消/遮罩全被禁用，看起来像"界面卡死"。setHkErr 只改 err 字段，不会动 busy。
            setHkConfirm(function (prev) { return Object.assign({}, prev, { busy: '' }) })
            setHkErr((e && e.message) || String(e))
          })
        }
        var connMap = {}
        conns.forEach(function (c) { if (c.alias) connMap[c.alias] = c })

        // 宿主 revision 变化（外部保存 / 刷新）时同步草稿。
        useEffect(function () { setDraft(draftFrom(value)) }, [revision, status])
        useEffect(function () { refresh() }, [api, revision, editing && editing.fields.alias, draft.rows.length])
        useEffect(function () { loadHostKeys() }, [revision, draft.rows.length])
        useEffect(function () {
          if (!sessionId) return
          loadConns()
          var timer = setInterval(loadConns, 3000)
          return function () { clearInterval(timer) }
        }, [sessionId])

        var openAdd = function () {
          setListOpen(false)
          setEditing({
            index: -1,
            fields: { alias: '', host: '', port: '22', username: '', auth: 'password', hostKey: '' },
            cred: {}, err: '',
          })
        }
        var openEdit = function (i) {
          setListOpen(false)
          var r = draft.rows[i]
          setEditing({
            index: i,
            fields: { alias: r.alias, host: r.host, port: r.port, username: r.username, auth: r.auth, hostKey: r.hostKey || '' },
            cred: {}, err: '',
          })
        }
        var patchEditing = function (mutate) {
          setEditing(function (e) {
            if (!e) return e
            var next = {}
            Object.keys(e).forEach(function (k) { next[k] = e[k] })
            mutate(next)
            return next
          })
        }
        var setField = function (k, v) {
          patchEditing(function (e) {
            var f = {}
            Object.keys(e.fields).forEach(function (x) { f[x] = e.fields[x] })
            f[k] = v
            e.fields = f
            e.err = ''
          })
        }
        var setCred = function (k, v) {
          patchEditing(function (e) {
            var c = {}
            Object.keys(e.cred).forEach(function (x) { c[x] = e.cred[x] })
            c[k] = v
            e.cred = c
          })
        }

        var fail = function (e) {
          setMsg({ tone: 'err', text: fmt(t('saveFailed'), { e: (e && e.message) || e }) })
        }
        var applyDraft = function (nd, onOk) {
          if (typeof save !== 'function') { setMsg({ tone: 'err', text: fmt(t('saveFailed'), { e: t('rejected') }) }); return }
          var result = save(nd, revision)
          if (result && typeof result.then === 'function') {
            setMsg({ tone: '', text: t('saving') })
            result.then(function (accepted) {
              if (accepted === false) { setMsg({ tone: 'err', text: fmt(t('saveFailed'), { e: t('rejected') }) }); return }
              setDraft(nd); onOk(); refresh()
            }).catch(fail)
          } else {
            if (result === false) { setMsg({ tone: 'err', text: fmt(t('saveFailed'), { e: t('rejected') }) }); return }
            setDraft(nd); onOk(); refresh()
          }
        }
        var commitHost = function () {
          if (!editing) return
          var f = editing.fields
          var alias = f.alias.trim(), host = f.host.trim(), username = f.username.trim()
          var port = Number(f.port)
          if (!alias || !host || !username || !Number.isInteger(port) || port < 1 || port > 65535) {
            setEditingErr(t('invalid'))
            return
          }
          var dup = draft.rows.some(function (r, i) { return i !== editing.index && r.alias.trim() === alias })
          if (dup) {
            setEditingErr(fmt(t('dupAlias'), { a: alias }))
            return
          }
          var newRow = { alias: alias, host: host, port: port, username: username, auth: f.auth, hostKey: (f.hostKey || '').trim() }
          var rows = draft.rows.slice()
          if (editing.index >= 0) rows[editing.index] = newRow
          else rows.push(newRow)
          rows.sort(function (a, b) { return a.alias.localeCompare(b.alias) })
          var nd = {
            defaultTtl: draft.defaultTtl, rows: rows,
            dangerousKeywords: draft.dangerousKeywords,
            approvalTimeout: draft.approvalTimeout,
          }

          // 凭据即时写 ref 空间；留空不改动。
          var names = refNames(alias)
          var writes = []
          Object.keys(editing.cred).forEach(function (k) {
            var v = editing.cred[k]
            if (v && api && typeof api.set === 'function') writes.push(Promise.resolve(api.set(names[k], v)))
          })
          Promise.all(writes).then(function () {
            applyDraft(nd, function () { setEditing(null); setMsg({ tone: 'ok', text: t('saved') }) })
          }).catch(function (e) {
            setMsg({ tone: 'err', text: fmt(t('credWriteFailed'), { e: (e && e.message) || e }) })
          })
        }
        var removeHost = function (i) {
          setDelTarget({ index: i, alias: draft.rows[i] && draft.rows[i].alias })
        }
        var confirmRemove = function () {
          if (!delTarget) return
          var i = delTarget.index
          var rows = draft.rows.filter(function (_, n) { return n !== i })
          var nd = {
            defaultTtl: draft.defaultTtl, rows: rows,
            dangerousKeywords: draft.dangerousKeywords,
            approvalTimeout: draft.approvalTimeout,
          }
          setDelTarget(null)
          applyDraft(nd, function () { setMsg({ tone: 'ok', text: t('saved') }) })
        }
        var kwList = function () { return (draft.dangerousKeywords || []).slice() }
        var kwSave = function (list, onOk) {
          applyDraft({
            defaultTtl: draft.defaultTtl,
            rows: draft.rows,
            dangerousKeywords: list,
            approvalTimeout: draft.approvalTimeout,
          }, onOk || function () {})
        }
        var kwFail = function (key, params) {
          setMsg({ tone: 'err', text: fmt(t(key), params || {}) })
        }
        var kwAdd = function () {
          var v = normalizeKeyword(kwNew)
          if (!v) return
          var list = kwList()
          if (list.length >= 100) return kwFail('dangerTooMany')
          if (v.length > 200) return kwFail('dangerTooLong')
          if (list.some(function (k) { return normalizeKeyword(k) === v })) {
            return kwFail('dangerDup', { a: v })
          }
          list.push(v)
          kwSave(list, function () { setKwNew(''); setMsg({ tone: 'ok', text: t('saved') }) })
        }
        var kwCommitEdit = function () {
          if (!kwEdit) return
          var v = normalizeKeyword(kwEdit.value)
          var list = kwList()
          if (!v) {
            list.splice(kwEdit.index, 1) // 编辑框清空＝删除这条
          } else {
            if (v.length > 200) return kwFail('dangerTooLong')
            if (list.some(function (k, i) { return i !== kwEdit.index && normalizeKeyword(k) === v })) {
              return kwFail('dangerDup', { a: v })
            }
            list[kwEdit.index] = v
          }
          kwSave(list, function () { setKwEdit(null); setMsg({ tone: 'ok', text: t('saved') }) })
        }
        var kwRemove = function (i) {
          var list = kwList()
          list.splice(i, 1)
          kwSave(list, function () { setMsg({ tone: 'ok', text: t('saved') }) })
        }
        var auditLoad = function (overrides) {
          var o = overrides || {}
          var filter = o.event !== undefined ? o.event : auditFilter
          var alias = o.alias !== undefined ? o.alias : auditAlias
          var agent = o.agentId !== undefined ? o.agentId : auditAgent
          var offset = o.offset !== undefined ? o.offset : auditOffset
          var categoryValue = o.category !== undefined ? o.category : auditCategory
          setAuditBusy(true)
          var body = { limit: AUDIT_PAGE_SIZE, offset: offset }
          if (filter) body.event = filter
          if (alias) body.alias = alias
          if (agent) body.agentId = agent
          // 类别是粗筛：把类别映射成事件数组交给后端，与上面的 event 单选取交集。
          var category = AUDIT_CATEGORIES.filter(function (c) { return c.value === categoryValue })[0]
          if (category && category.events.length) body.events = category.events.slice()
          post(AUDIT_READ_PATH, body, function (data) {
            var entries = Array.isArray(data.entries) ? data.entries : []
            setAuditRows(entries)
            setAuditHasMore(entries.length === AUDIT_PAGE_SIZE)
            setAuditBusy(false)
          }, function (e) {
            setAuditBusy(false)
            setMsg({ tone: 'err', text: fmt(t('backupFailed'), { e: (e && e.message) || e }) })
          })
        }
        var auditApply = function () {
          setAuditOffset(0)
          auditLoad({ offset: 0 })
        }
        var auditAliases = function () {
          var out = []
          var add = function (v) { if (v && out.indexOf(v) < 0) out.push(v) }
          ;(draft.rows || []).forEach(function (r) { add(r.alias) })
          auditRows.forEach(function (r) { add(r.alias) })
          return out
        }
        var clearCred = function (ref) {
          if (!api || typeof api.unset !== 'function') return
          Promise.resolve(api.unset(ref)).then(function () {
            refresh(); setMsg({ tone: 'ok', text: t('credCleared') })
          }).catch(function (e) {
            setMsg({ tone: 'err', text: fmt(t('credWriteFailed'), { e: (e && e.message) || e }) })
          })
        }

        // ---- 备份操作 -------------------------------------------------------
        var bkFail = function (e) {
          patchBk({ busy: '' })
          setMsg({ tone: 'err', text: fmt(t('backupFailed'), { e: (e && e.message) || e }) })
        }
        var doBackupExport = function () {
          if (!bk.password || bk.password.length < 6) { setMsg({ tone: 'err', text: t('backupNeedPassword') }); return }
          patchBk({ busy: 'export' })
          setMsg(null)
          backupPost(BACKUP_EXPORT_PATH, { password: bk.password }, function (data) {
            var stamp = new Date().toISOString().slice(0, 10)
            backupDownload(data.text, 'dsh-ssh-backup-' + stamp + '.json')
            patchBk({ busy: '' })
            setMsg({ tone: 'ok', text: t('backupExported') })
          }, bkFail)
        }
        var doBackupPreview = function () {
          if (!bk.text || !bk.text.trim()) { setMsg({ tone: 'err', text: t('backupNeedText') }); return }
          patchBk({ busy: 'preview', info: null })
          setMsg(null)
          backupPost(BACKUP_PREVIEW_PATH, { backup: bk.text, password: bk.password || undefined }, function (data) {
            patchBk({ busy: '', info: { profileCount: data.profileCount, exportedAt: data.exportedAt, hasCredentials: data.hasCredentials } })
          }, bkFail)
        }
        var doBackupImport = function () {
          if (!bk.text || !bk.text.trim()) { setMsg({ tone: 'err', text: t('backupNeedText') }); return }
          // 不依赖是否点过预览：未预览时直接从文本判断备份是否含加密凭据，
          // 避免「粘贴后直接导入」跳过密码校验（Host 侧仍会兜底校验）。
          var needPw = false
          if (bk.info) needPw = !!bk.info.hasCredentials
          else {
            try {
              var parsed = JSON.parse(bk.text)
              needPw = !!(parsed && parsed.credentials && typeof parsed.credentials === 'object')
            } catch (_) { /* 格式问题交给 Host 报错 */ }
          }
          if (needPw && (!bk.password || bk.password.length < 6)) {
            setMsg({ tone: 'err', text: t('backupNeedPreviewPw') }); return
          }
          patchBk({ busy: 'import' })
          setMsg(null)
          backupPost(BACKUP_IMPORT_PATH, { backup: bk.text, password: bk.password || undefined }, function (data) {
            patchBk({ busy: '', info: null, text: '', fileName: '' })
            setMsg({ tone: 'ok', text: fmt(t('backupImported'), { n: data.profileCount, w: (data.credentialsWritten || []).length }) + ' ' + t('backupReloadHint') })
          }, bkFail)
        }
        var onBackupFile = function (ev) {
          var file = ev && ev.target && ev.target.files && ev.target.files[0]
          if (!file) return
          var reader = new FileReader()
          reader.onload = function () {
            patchBk({ text: String(reader.result || ''), fileName: file.name, info: null })
          }
          reader.onerror = function () { setMsg({ tone: 'err', text: fmt(t('backupFailed'), { e: 'file read error' }) }) }
          reader.readAsText(file)
        }

        var dirty = !equalDraft(draft, base)
        var canSave = writable && typeof save === 'function' && dirty && validDraft(draft)
        var doSave = useCallback(function () {
          if (!canSave) return
          applyDraft(draft, function () { setMsg({ tone: 'ok', text: t('saved') }) })
        }, [canSave, draft, revision, save])

        if (status === 'loading') return h('div', { className: 'dshssh' }, h('p', { className: 'dshssh-hint' }, t('loading')))
        if (status === 'unavailable' || !source) {
          return h('div', { className: 'dshssh' },
            h('p', { className: 'dshssh-hint' }, t('readonly')))
        }

        return h('div', { className: 'dshssh' },
          h('div', { className: 'dshssh-card' },
            h('h3', { className: 'dshssh-h' }, t('title')),
            h('p', { className: 'dshssh-sub' }, t('subtitle')),
          ),

          h('div', { className: 'dshssh-card dshssh-row' },
            h('div', { className: 'dshssh-h' }, t('defaultTtl')),
            h('div', { className: 'dshssh-presets' }, ttlOptions(draft.defaultTtl).map(function (v) {
              return h('button', {
                type: 'button', key: v, className: 'dshssh-chip',
                disabled: !writable,
                'data-on': draft.defaultTtl.trim().toLowerCase() === v ? '1' : '0',
                onClick: function () {
                  if (!writable) return
                  setDraft(function (d) { return { defaultTtl: v, rows: d.rows, dangerousKeywords: d.dangerousKeywords, approvalTimeout: d.approvalTimeout } })
                },
              }, v)
            })),
          ),

          h('div', { className: 'dshssh-card' },
            h('div', { className: 'dshssh-row dshssh-head' },
              h('div', null,
                h('div', { className: 'dshssh-h' }, t('profiles')),
                h('p', { className: 'dshssh-hint' }, t('profilesHint')),
              ),
              h('div', { className: 'dshssh-row' },
                writable ? h('button', { type: 'button', className: 'dshssh-btn', onClick: openAdd }, t('addProfile')) : null,
                h('button', { type: 'button', className: 'dshssh-btn', onClick: function () { setListOpen(true) } }, t('hostListBtn')),
              ),
            ),
            !sessionId
              ? h('p', { className: 'dshssh-hint' }, t('connNoSession'))
              : conns.length === 0
                ? h('p', { className: 'dshssh-hint' }, t('noLiveHere'))
                : h('div', { className: 'dshssh-hosts' }, conns.map(function (c) {
                    return h('div', { className: 'dshssh-host', key: c.id },
                      h('div', { className: 'dshssh-host-main' },
                        h('div', { className: 'dshssh-host-title' },
                          h('span', null, c.alias || c.id),
                          h('span', { className: 'dshssh-badge dshssh-live' }, fmt(t('connLease'), { t: fmtMs(c.remainingMs) })),
                        ),
                        h('div', { className: 'dshssh-host-meta' }, (c.username || '') + '@' + c.host + ':' + c.port),
                      ),
                      h('div', { className: 'dshssh-row' },
                        h('button', {
                          type: 'button', className: 'dshssh-btn dshssh-renew', disabled: connBusy === c.id,
                          onClick: function () { connAct(c, true) },
                        }, connBusy === c.id ? '…' : t('connRenew')),
                        h('button', {
                          type: 'button', className: 'dshssh-btn dshssh-stop', disabled: connBusy === c.id,
                          onClick: function () { connAct(c, false) },
                        }, t('connDisconnect')),
                      ),
                    )
                  })),
          ),

          h('div', { className: 'dshssh-card' },
            h('div', { className: 'dshssh-row' },
              h('div', null,
                h('div', { className: 'dshssh-h' }, t('dangerTitle')),
                h('p', { className: 'dshssh-hint' }, fmt(t('dangerSummary'), { n: (draft.dangerousKeywords || []).length })),
              ),
              h('button', {
                type: 'button', className: 'dshssh-btn', disabled: !writable,
                onClick: function () { setKwOpen(true) },
              }, t('dangerManage')),
            ),
            h('div', { className: 'dshssh-row' },
              h('span', { className: 'dshssh-lbl' }, t('apprTimeout')),
              h('input', {
                className: 'dshssh-in', type: 'number', min: '30', max: '600', step: '1',
                value: String(draft.approvalTimeout), disabled: !writable,
                onChange: function (ev) {
                  var n = Number(ev.target.value)
                  setDraft(function (d) {
                    return {
                      defaultTtl: d.defaultTtl, rows: d.rows,
                      dangerousKeywords: d.dangerousKeywords,
                      approvalTimeout: Number.isInteger(n) && n >= 30 && n <= 600 ? n : d.approvalTimeout,
                    }
                  })
                },
              }),
              h('span', { className: 'dshssh-unit' }, 's'),
            ),
            h('p', { className: 'dshssh-hint' }, fmt(t('apprTimeoutHint'), { n: draft.approvalTimeout })),
          ),

          h('div', { className: 'dshssh-card dshssh-row' },
            h('div', null,
              h('div', { className: 'dshssh-h' }, t('auditTitle')),
              h('p', { className: 'dshssh-hint' }, t('auditHint')),
            ),
            h('button', {
              type: 'button', className: 'dshssh-btn', disabled: auditBusy,
              onClick: function () { setAuditOpen(true); auditLoad() },
            }, auditBusy ? t('auditLoading') : t('auditManage')),
          ),

          h('div', { className: 'dshssh-card' },
            h('div', null,
              h('div', { className: 'dshssh-h' }, t('backupTitle')),
              h('p', { className: 'dshssh-hint' }, t('backupHint')),
            ),
            h('div', { className: 'dshssh-row' },
              h('input', {
                className: 'dshssh-in', type: 'password', value: bk.password,
                placeholder: t('backupPassword'),
                onChange: function (ev) { patchBk({ password: ev.target.value }) },
              }),
              h('button', {
                type: 'button', className: 'dshssh-btn', disabled: bk.busy === 'export',
                onClick: doBackupExport,
              }, bk.busy === 'export' ? t('backupExporting') : t('backupExport')),
            ),
            h('div', { className: 'dshssh-f' },
              h('label', null, t('backupImportLabel')),
              h('textarea', {
                className: 'dshssh-ta dshssh-bk-ta', value: bk.text,
                onChange: function (ev) { patchBk({ text: ev.target.value, info: null, fileName: '' }) },
              }),
            ),
            h('div', { className: 'dshssh-row' },
              h('label', { className: 'dshssh-btn' },
                t('backupChooseFile'),
                h('input', {
                  type: 'file', accept: '.json,application/json',
                  style: { display: 'none' }, onChange: onBackupFile,
                }),
              ),
              bk.fileName ? h('span', { className: 'dshssh-configured' }, bk.fileName) : null,
              h('button', {
                type: 'button', className: 'dshssh-btn', disabled: bk.busy === 'preview',
                onClick: doBackupPreview,
              }, bk.busy === 'preview' ? t('backupPreviewing') : t('backupPreview')),
              h('button', {
                type: 'button', className: 'dshssh-btn', disabled: bk.busy === 'import',
                onClick: doBackupImport,
              }, bk.busy === 'import' ? t('backupImporting') : t('backupDoImport')),
            ),
            bk.info ? h('p', { className: 'dshssh-hint' },
              fmt(t('backupPreviewInfo'), {
                n: bk.info.profileCount,
                d: bk.info.exportedAt || '-',
                c: bk.info.hasCredentials ? t('backupWithCreds') : t('backupNoCreds'),
              }),
            ) : null,
          ),

          h('p', { className: 'dshssh-hint' }, t('docs')),

          dirty && !validDraft(draft) ? h('div', { className: 'dshssh-note', 'data-tone': 'err' }, t('invalid')) : null,
          msg ? h('div', { className: 'dshssh-note', 'data-tone': msg.tone }, msg.text) : null,

          writable && typeof save === 'function' ? h('div', { className: 'dshssh-row' },
            h('button', { type: 'button', className: 'dshssh-btn', 'data-primary': '1', disabled: !canSave, onClick: doSave }, t('save')),
            h('button', {
              type: 'button', className: 'dshssh-btn', disabled: !dirty,
              onClick: function () { setDraft(base); setMsg(null) },
            }, t('reset')),
          ) : h('p', { className: 'dshssh-hint' }, t('readonly')),

          editing ? h(HostDialog, {
            t: t, editing: editing, credInfo: credInfo, writable: writable,
            setField: setField, setCred: setCred,
            onSave: commitHost, onTest: testAct, testBusy: testBusy,
            onCancel: function () { setEditing(null); setMsg(null) },
            onClearCred: clearCred,
          }) : null,

          hkConfirm ? h(HostKeyConfirmDialog, {
            t: t, value: hkConfirm,
            onValue: function (v) { setHkConfirm(function (prev) { return Object.assign({}, prev, { value: v, err: '' }) }) },
            onSubmit: submitHkConfirm,
            onCancel: function () { setHkConfirm(null) },
          }) : null,

          kwOpen ? h('div', {
            className: 'dshssh-modal',
            onMouseDown: function (ev) {
              if (ev.target === ev.currentTarget) { setKwOpen(false); setKwEdit(null) }
            },
          }, h('div', { className: 'dshssh-modal-inner' },
            h('div', { className: 'dshssh-modal-title' },
              h('span', null, t('dangerTitle') + ' · ' + (draft.dangerousKeywords || []).length),
            ),
            h('p', { className: 'dshssh-hint' }, t('dangerHint')),
            msg ? h('div', { className: 'dshssh-note', 'data-tone': msg.tone }, msg.text) : null,
            (draft.dangerousKeywords || []).length === 0
              ? h('p', { className: 'dshssh-hint' }, t('dangerEmpty'))
              : h('div', { className: 'dshssh-hosts' }, (draft.dangerousKeywords || []).map(function (k, i) {
                  var editingThis = kwEdit && kwEdit.index === i
                  return h('div', { className: 'dshssh-host', key: i },
                    editingThis
                      ? h('div', { className: 'dshssh-row' },
                          h('input', {
                            className: 'dshssh-in', value: kwEdit.value,
                            placeholder: t('dangerNewPlaceholder'),
                            onChange: function (ev) { setKwEdit({ index: i, value: ev.target.value }) },
                            onKeyDown: function (ev) { if (ev.key === 'Enter') kwCommitEdit() },
                          }),
                          h('button', { type: 'button', className: 'dshssh-btn dshssh-confirm', onClick: kwCommitEdit }, t('save')),
                          h('button', { type: 'button', className: 'dshssh-btn', onClick: function () { setKwEdit(null) } }, t('cancel')),
                        )
                      : h('div', { className: 'dshssh-host-main' },
                          h('code', { className: 'dshssh-fp' }, k),
                        ),
                    writable ? h('div', { className: 'dshssh-row' },
                      !editingThis ? h('button', {
                        type: 'button', className: 'dshssh-btn',
                        onClick: function () { setKwEdit({ index: i, value: k }) },
                      }, t('edit')) : null,
                      h('button', {
                        type: 'button', className: 'dshssh-btn dshssh-stop',
                        onClick: function () { kwRemove(i) },
                      }, t('remove')),
                    ) : null,
                  )
                })),
            writable ? h('div', { className: 'dshssh-row' },
              h('input', {
                className: 'dshssh-in', value: kwNew,
                placeholder: t('dangerNewPlaceholder'),
                onChange: function (ev) { setKwNew(ev.target.value) },
                onKeyDown: function (ev) { if (ev.key === 'Enter') kwAdd() },
              }),
              h('button', { type: 'button', className: 'dshssh-btn dshssh-confirm', onClick: kwAdd }, t('dangerAdd')),
            ) : null,
            h('div', { className: 'dshssh-row' },
              h('button', {
                type: 'button', className: 'dshssh-btn',
                onClick: function () { setKwOpen(false); setKwEdit(null) },
              }, t('close')),
            ),
          )) : null,

          auditOpen ? h('div', {
            className: 'dshssh-modal',
            onMouseDown: function (ev) { if (ev.target === ev.currentTarget) setAuditOpen(false) },
          }, h('div', { className: 'dshssh-modal-inner' },
            h('div', { className: 'dshssh-modal-title' }, h('span', null, t('auditTitle'))),
            h('p', { className: 'dshssh-hint' }, t('auditHint')),
            h('div', { className: 'dshssh-row' },
              h('select', {
                className: 'dshssh-in', value: auditCategory,
                onChange: function (ev) {
                  var v = ev.target.value
                  // 改类别后若当前单事件冲突，清掉它，避免交集为空。
                  var nextEvent = auditLinkByCategory(v, auditFilter)
                  setAuditCategory(v); setAuditFilter(nextEvent); setAuditOffset(0)
                  auditLoad({ category: v, event: nextEvent, offset: 0 })
                },
              }, AUDIT_CATEGORIES.map(function (c) {
                return h('option', { key: c.value, value: c.value }, t(c.label))
              })),
              h('select', {
                className: 'dshssh-in', value: auditFilter,
                onChange: function (ev) {
                  var v = ev.target.value
                  // 改单事件后若它不属于当前类别，清掉类别，避免交集为空。
                  var nextCategory = auditLinkByEvent(auditCategory, v)
                  setAuditFilter(v); setAuditCategory(nextCategory); setAuditOffset(0)
                  auditLoad({ event: v, category: nextCategory, offset: 0 })
                },
              }, [''].concat(AUDIT_EVENTS).map(function (ev) {
                return h('option', { key: ev, value: ev }, ev || t('auditFilterAll'))
              })),
              h('select', {
                className: 'dshssh-in', value: auditAlias,
                onChange: function (ev) {
                  var v = ev.target.value
                  setAuditAlias(v); setAuditOffset(0)
                  auditLoad({ alias: v, offset: 0 })
                },
              }, [''].concat(auditAliases()).map(function (a) {
                return h('option', { key: a, value: a }, a || t('auditAliasAll'))
              })),
              h('input', {
                className: 'dshssh-in', value: auditAgent,
                placeholder: t('auditAgentPlaceholder'),
                onChange: function (ev) { setAuditAgent(ev.target.value) },
                onKeyDown: function (ev) { if (ev.key === 'Enter') auditApply() },
              }),
              h('button', {
                type: 'button', className: 'dshssh-btn', disabled: auditBusy,
                onClick: auditApply,
              }, auditBusy ? t('auditLoading') : t('auditFilterApply')),
            ),
            auditRows.length === 0
              ? h('p', { className: 'dshssh-hint' }, t('auditEmpty'))
              : h('div', { className: 'dshssh-hosts' }, auditRows.map(function (row, i) {
                  var detail = auditDetail(row)
                  var danger = auditIsDanger(row.event)
                  var time = auditShortTime(row.ts)
                  return h('div', { className: 'dshssh-host', key: i },
                    h('div', { className: 'dshssh-audit-line' },
                      h('span', {
                        className: 'dshssh-audit-cmd' + (danger ? ' dshssh-danger' : ''),
                        title: detail,
                      }, detail || '—'),
                      time ? h('span', { className: 'dshssh-audit-time' }, time) : null,
                    ),
                  )
                })),
            h('div', { className: 'dshssh-row' },
              h('button', {
                type: 'button', className: 'dshssh-btn',
                disabled: auditOffset === 0 || auditBusy,
                onClick: function () {
                  var next = Math.max(0, auditOffset - AUDIT_PAGE_SIZE)
                  setAuditOffset(next); auditLoad({ offset: next })
                },
              }, t('auditPrev')),
              h('span', { className: 'dshssh-badge' },
                fmt(t('auditPage'), { n: Math.floor(auditOffset / AUDIT_PAGE_SIZE) + 1 })),
              h('button', {
                type: 'button', className: 'dshssh-btn',
                disabled: !auditHasMore || auditBusy,
                onClick: function () {
                  var next = auditOffset + AUDIT_PAGE_SIZE
                  setAuditOffset(next); auditLoad({ offset: next })
                },
              }, t('auditNext')),
            ),
            h('div', { className: 'dshssh-row' },
              h('button', {
                type: 'button', className: 'dshssh-btn',
                onClick: function () { setAuditOpen(false) },
              }, t('close')),
            ),
          )) : null,

          listOpen ? h('div', {
            className: 'dshssh-modal',
            onMouseDown: function (ev) { if (ev.target === ev.currentTarget) setListOpen(false) },
          }, h('div', { className: 'dshssh-modal-inner' },
            h('div', { className: 'dshssh-modal-title' },
              h('span', null, t('hostListTitle') + ' · ' + draft.rows.length),
            ),
            h('p', { className: 'dshssh-hint' }, t('hostListHint')),
            msg ? h('div', { className: 'dshssh-note', 'data-tone': msg.tone }, msg.text) : null,
            draft.rows.length === 0
              ? h('p', { className: 'dshssh-hint' }, t('noProfiles'))
              : h('div', { className: 'dshssh-hosts' }, draft.rows.map(function (r, i) {
                  var live = sessionId ? connMap[r.alias] : null
                  return h('div', { className: 'dshssh-host', key: i, 'data-online': live ? '1' : '0' },
                    h('div', { className: 'dshssh-host-main' },
                      h('div', { className: 'dshssh-host-title' },
                        h('span', null, r.alias),
                        h('span', { className: 'dshssh-badge' }, r.auth === 'privateKey' ? t('authKey') : t('authPassword')),
                        live ? h('span', { className: 'dshssh-badge dshssh-live' }, t('connOnline') + ' · ' + fmt(t('connLease'), { t: fmtMs(live.remainingMs) })) : null,
                      ),
                      h('div', { className: 'dshssh-host-meta' }, r.host + ':' + r.port + ' · ' + r.username),
                      hostKeyInfo[r.alias] ? h('div', { className: 'dshssh-host-key' },
                        h('span', {
                          className: 'dshssh-badge' + (hostKeyInfo[r.alias].mode === 'pending' ? ' dshssh-pending' : ''),
                        },
                          hostKeyInfo[r.alias].mode === 'pinned' ? t('hostKeyPinned')
                            : hostKeyInfo[r.alias].mode === 'known' ? t('hostKeyKnown')
                              : hostKeyInfo[r.alias].mode === 'pending' ? t('hostKeyPending') : t('hostKeyNone')),
                        (hostKeyInfo[r.alias].pending || hostKeyInfo[r.alias].recorded)
                          ? h('code', {
                              className: 'dshssh-fp',
                              title: hostKeyInfo[r.alias].pending || hostKeyInfo[r.alias].recorded,
                            }, hostKeyInfo[r.alias].pending || hostKeyInfo[r.alias].recorded)
                          : null,
                      ) : null,
                    ),
                    (writable || live) ? h('div', { className: 'dshssh-row' },
                      live ? h('button', {
                        type: 'button', className: 'dshssh-btn dshssh-renew', disabled: connBusy === live.id,
                        onClick: function () { connAct(live, true) },
                      }, connBusy === live.id ? '…' : t('connRenew')) : null,
                      live ? h('button', {
                        type: 'button', className: 'dshssh-btn dshssh-stop', disabled: connBusy === live.id,
                        onClick: function () { connAct(live, false) },
                      }, t('connDisconnect')) : null,
                      writable ? h('button', { type: 'button', className: 'dshssh-btn', onClick: function () { openEdit(i) } }, t('edit')) : null,
                      (writable && hostKeyInfo[r.alias] && hostKeyInfo[r.alias].mode === 'pending')
                        ? h('button', { type: 'button', className: 'dshssh-btn dshssh-confirm', onClick: function () { openHkConfirm(r) } }, t('hostKeyConfirm'))
                        : null,
                      (writable && hostKeyInfo[r.alias] && hostKeyInfo[r.alias].recorded)
                        ? h('button', { type: 'button', className: 'dshssh-btn', onClick: function () { hostKeyClearAct(r) } }, t('hostKeyClear'))
                        : null,
                      writable ? h('button', { type: 'button', className: 'dshssh-btn', onClick: function () { removeHost(i) } }, t('remove')) : null,
                    ) : null,
                  )
                })),
            h('div', { className: 'dshssh-row' },
              h('button', { type: 'button', className: 'dshssh-btn', onClick: function () { setListOpen(false) } }, t('close')),
            ),
          )) : null,

          delTarget ? h('div', {
            className: 'dshssh-modal',
            onMouseDown: function (ev) { if (ev.target === ev.currentTarget) setDelTarget(null) },
          }, h('div', { className: 'dshssh-modal-inner' },
            h('div', { className: 'dshssh-modal-title' },
              h('span', null, t('confirmDeleteAction')),
            ),
            h('p', { className: 'dshssh-hint' }, fmt(t('confirmDelete'), { a: delTarget.alias || '' })),
            h('p', { className: 'dshssh-hint' }, t('confirmDeleteWarn')),
            h('div', { className: 'dshssh-row' },
              h('button', {
                type: 'button', className: 'dshssh-btn dshssh-stop',
                onClick: confirmRemove,
              }, t('confirmDeleteAction')),
              h('button', { type: 'button', className: 'dshssh-btn', onClick: function () { setDelTarget(null) } }, t('cancel')),
            ),
          )) : null,
        )
      }

      function SshIcon(props) {
        var s = 18
        if (typeof props === 'number') s = props
        else if (props && typeof props.size === 'number') s = props.size
        return h('svg', {
          width: s, height: s, viewBox: '0 0 24 24', fill: 'none',
          'aria-hidden': true, focusable: 'false',
          style: { flex: '0 0 auto', display: 'block' },
        },
          h('circle', { cx: 7.5, cy: 7.5, r: 3.4, stroke: 'currentColor', strokeWidth: 1.7 }),
          h('circle', { cx: 7.5, cy: 7.5, r: 1.1, fill: 'currentColor' }),
          h('path', { d: 'M10 10 18.8 18.8', stroke: 'currentColor', strokeWidth: 1.7, strokeLinecap: 'round' }),
          h('path', { d: 'M14.8 14.8 16.6 13M17.4 17.4 19.2 15.6', stroke: 'currentColor', strokeWidth: 1.5, strokeLinecap: 'round' }),
        )
      }

      // 会话联动的连接面板：body 通过 inject(sessionId) 拿到当前会话 id，
      // 定时轮询本会话的连接列表，提供续期与断开。t 由 locale 注入或回退 boundT。
      function ConnectionsBody(p, boundT) {
        var t = typeof p.t === 'function' ? p.t : boundT
        var sessionId = p.sessionId
        ensureCss()
        var listState = useState([])
        var rows = listState[0], setRows = listState[1]
        var errState = useState(null)
        var err = errState[0], setErr = withAutoClear(errState[1], 3000)
        var noteState = useState(null)
        var note = noteState[0], setNote = withAutoClear(noteState[1], 3000)
        var ttlState = useState('1h')
        var ttl = ttlState[0], setTtl = ttlState[1]
        var busyState = useState('')
        var busy = busyState[0], setBusy = busyState[1]

        var load = function () {
          var key = 'err:' + (sessionId || 'none')
          if (!sessionId) { setLoadErr(key, t('connNoSession'), setErr); return }
          post(CONN_LIST_PATH, { sessionId: sessionId }, function (data) {
            setRows((data && data.connections) || [])
            setLoadErr(key, null, setErr)
          }, function (e) {
            setLoadErr(key, fmt(t('connLoadFailed'), { e: e && e.message ? e.message : e }), setErr)
          })
        }
        useEffect(function () {
          load()
          var timer = setInterval(load, 3000)
          return function () { clearInterval(timer) }
        }, [sessionId])

        var act = function (path, body, okText) {
          setBusy(body.id || '')
          setNote(null)
          post(path, body, function (data) {
            setBusy('')
            setNote({ tone: 'ok', text: okText })
            load()
          }, function (e) {
            setBusy('')
            setNote({ tone: 'err', text: fmt(t('connFailed'), { e: e && e.message ? e.message : e }) })
          })
        }

        return h('div', { className: 'dshssh-conns' },
          h('div', { className: 'dshssh-row dshssh-head' },
            h('h3', { className: 'dshssh-h' }, t('connTitle')),
            h('span', { className: 'dshssh-hint' }, t('connRefreshHint')),
          ),
          ttlPresets(t, ttl, setTtl),
          err ? h('div', { className: 'dshssh-note', 'data-tone': 'err' }, err) : null,
          note ? h('div', { className: 'dshssh-note', 'data-tone': note.tone }, note.text) : null,
          !err && !rows.length ? h('p', { className: 'dshssh-hint' }, t('connEmpty')) : null,
          rows.length ? h('div', { className: 'dshssh-hosts' }, rows.map(function (r) {
            return h('div', { className: 'dshssh-host', key: r.id },
              h('div', { className: 'dshssh-host-main' },
                h('div', { className: 'dshssh-host-title' },
                  h('span', null, r.alias || r.id),
                  h('span', { className: 'dshssh-badge' }, fmt(t('connLease'), { t: fmtMs(r.remainingMs) })),
                ),
                h('div', { className: 'dshssh-host-meta' }, r.username + '@' + r.host + ':' + r.port + ' · ' + fmt(t('connExpires'), { t: new Date(r.expiresAt).toLocaleTimeString() })),
              ),
              h('div', { className: 'dshssh-row' },
                h('button', {
                  type: 'button', className: 'dshssh-btn dshssh-renew',
                  disabled: busy === r.id,
                  onClick: function () { act(CONN_RENEW_PATH, { sessionId: sessionId, id: r.id, ttl: ttl }, t('connRenewed')) },
                }, busy === r.id ? '…' : t('connRenew')),
                h('button', {
                  type: 'button', className: 'dshssh-btn dshssh-stop',
                  disabled: busy === r.id,
                  onClick: function () { act(CONN_DISCONNECT_PATH, { sessionId: sessionId, id: r.id }, t('connDisconnected')) },
                }, t('connDisconnect')),
              ),
            )
          })) : null,
        )
      }

      function ttlPresets(t, value, setValue) {
        return h('div', { className: 'dshssh-row' },
          h('span', { className: 'dshssh-lbl' }, t('connTTL')),
          h('div', { className: 'dshssh-presets' }, TTL_PRESETS.map(function (v) {
            return h('button', {
              type: 'button', key: v, className: 'dshssh-chip', 'data-on': v === value ? '1' : '0',
              onClick: function () { setValue(v) },
            }, v)
          })),
        )
      }

      function makeCard(boundT, settings) {
        return function SshConfigCard(props) {
          var t = typeof props.t === 'function' ? props.t : boundT

          // Hooks 必须在组件顶层无条件调用。插件页 owner 会注入 form/useSettings，
          // 右侧栏 owner 不会；这里始终自行订阅 settings，缺 form 时补一个响应式 form。
          var snapPair = useState(function () {
            return settings && typeof settings.getSnapshot === 'function' ? settings.getSnapshot() : null
          })
          var snap = snapPair[0], setSnap = snapPair[1]
          useEffect(function () {
            if (!settings || typeof settings.subscribe !== 'function') return
            return settings.subscribe(function () { setSnap(settings.getSnapshot()) })
          }, [settings])

          var form = props.form
          var useSettings = props.useSettings
          if (!form && !useSettings && snap && settings && typeof settings.mutate === 'function') {
            form = {
              state: snap,
              mutate: function (ops, rev) { return settings.mutate(ops, rev) },
            }
          }

          return props.view === 'summary'
            ? h(Summary, { t: t, form: form, useSettings: useSettings })
            : h(Page, { t: t, form: form, useSettings: useSettings, save: props.save, remote: props.remote, sessionId: props.sessionId })
        }
      }

      function apply(ctx) {
        var t = ctx.locale && typeof ctx.locale.bind === 'function'
          ? ctx.locale.bind(NS)
          : function (k) { return zh[k] || en[k] || k }
        if (ctx.locale && typeof ctx.locale.register === 'function') {
          ctx.effect(function () { return ctx.locale.register(NS, { zh: zh, en: en }) }, 'dsh-ssh: dictionaries')
        }

        // configForms 服务由 dsh-client-ui-settings 注入；id 必须是 patch 的 insert.id。
        var settings = ctx.configForms && typeof ctx.configForms.get === 'function'
          ? ctx.configForms.get(CONFIG_ID)
          : null

        var Card = makeCard(t, settings)

        // 配置页和右侧栏共用同一套注入：settings hook(读) + save(写) + remote(凭据)。
        function cardInject(sessionId) {
          var injected = ctx.remote ? { remote: ctx.remote } : {}
          if (typeof sessionId === 'string' && sessionId) injected.sessionId = sessionId
          if (!settings) return injected
          injected.hooks = { settings: settings }
          injected.save = function (value, revision) {
            if (!settings || typeof settings.mutate !== 'function') return Promise.resolve(false)
            return settings.mutate(opsFrom(value), revision)
          }
          return injected
        }

        function registerCard(slotName) {
          var options = { name: slotName, key: KEY, locale: NS, inject: cardInject }
          var reg = function () { return ctx.slots.register(options, Card) }
          return typeof ctx.slots.inject === 'function' ? ctx.slots.inject(slotName, reg) : reg()
        }

        // 1) 插件 / 扩展页里的配置卡（原有入口）。
        ctx.effect(function () { return registerCard(SLOT) }, 'dsh-ssh: ' + SLOT)

        // 2) 右侧栏 tab 类型 + 可发现卡片（title/guide 来自 register 元数据，不手填占位 slot）。
        if (ctx.sidebarRightTabs && typeof ctx.sidebarRightTabs.register === 'function') {
          ctx.effect(function () {
            return ctx.sidebarRightTabs.register({
              id: KEY,
              kind: TAB_KIND,
              title: function () { return t('panelTitle') },
              guide: [{
                id: KEY,
                order: 24,
                title: function () { return t('panelTitle') },
                description: function () { return t('panelGuideDesc') },
                icon: SshIcon,
              }],
            })
          }, 'dsh-ssh: tab type')
        }

        // 3) 右侧栏面板 body：复用同一张配置卡，按 key=插件 id 分发。
        ctx.effect(function () { return registerCard(SIDEBAR_TAB_SLOT) }, 'dsh-ssh: ' + SIDEBAR_TAB_SLOT)

        // 3b) 会话联动的连接面板 tab：body 通过 inject(sessionId) 拿到当前会话 id。
        //     连接按 agent.id == sessionId 归属，切换会话时 useEffect 依赖 sessionId 重新轮询。
        if (ctx.sidebarRightTabs && typeof ctx.sidebarRightTabs.register === 'function') {
          ctx.effect(function () {
            return ctx.sidebarRightTabs.register({
              id: CONN_KEY,
              kind: CONN_TAB_KIND,
              title: function () { return t('connTabTitle') },
              guide: [{
                id: CONN_KEY,
                order: 25,
                title: function () { return t('connTabTitle') },
                description: function () { return t('connGuideDesc') },
                icon: SshIcon,
              }],
            })
          }, 'dsh-ssh: connections tab type')
        }
        function connInject(sessionId) {
          var injected = { t: t }
          if (sessionId) injected.sessionId = sessionId
          return injected
        }
        function registerConnections() {
          // 用户要的是主机档案列表 + 备份恢复 + 当前会话连接高亮，都在配置卡（Page）里。
          // 连接面板按 key 分发到同一个 slot；这里让「SSH 连接」tab 直接渲染配置卡，
          // 并用 cardInject 注入 sessionId，使 Page 的主机行能高亮并续期/断开。
          var options = { name: SIDEBAR_TAB_SLOT, key: CONN_KEY, locale: NS, inject: cardInject }
          var body = Card
          var reg = function () { return ctx.slots.register(options, body) }
          return typeof ctx.slots.inject === 'function' ? ctx.slots.inject(SIDEBAR_TAB_SLOT, reg) : reg()
        }
        ctx.effect(function () { return registerConnections() }, 'dsh-ssh: ' + CONN_KEY)

        // 4) 会话右上角按钮：点击打开右侧栏连接面板（实时显示本会话连接）。
        function openPanel() {
          try {
            if (ctx.sidebarRight && typeof ctx.sidebarRight.openTab === 'function') {
              ctx.sidebarRight.openTab(CONN_TAB_KIND)
            }
          } catch (e) {
            console.warn('[dsh-ssh] openTab failed', e)
          }
        }
        function HeaderButton() {
          return h('div', null,
            h('button', {
              type: 'button',
              className: 'dshssh-header-btn',
              title: t('connTabTitle'),
              'aria-label': t('connTabTitle'),
              onClick: openPanel,
            }, SshIcon(16), h('span', null, 'SSH')),
          )
        }
        var HEADER_SLOT = 'conversation.session.header.utilities'
        ctx.effect(function () {
          var options = {
            name: HEADER_SLOT, id: KEY, order: 35, locale: NS, inject: function () { return {} },
          }
          var reg = function () { return ctx.slots.register(options, HeaderButton) }
          return typeof ctx.slots.inject === 'function' ? ctx.slots.inject(HEADER_SLOT, reg) : reg()
        }, 'dsh-ssh: ' + HEADER_SLOT)

        // 5) 危险命令审批：轮询与弹窗挂到 root 级 shell.overlay 全局浮层。
        //    不依赖是否打开会话，也没有多会话 owner 交接，避免"弹窗不出现"。
        function ApprovalLayer() {
          return h('div', null,
            h(ApprovalMonitor),
            h(ApprovalDialog, { t: t }),
          )
        }
        var OVERLAY_SLOT = 'shell.overlay'
        ctx.effect(function () {
          var options = {
            name: OVERLAY_SLOT, id: KEY + ':approval', order: 40, locale: NS,
            inject: function () { return {} },
          }
          var reg = function () { return ctx.slots.register(options, ApprovalLayer) }
          return typeof ctx.slots.inject === 'function' ? ctx.slots.inject(OVERLAY_SLOT, reg) : reg()
        }, 'dsh-ssh: ' + OVERLAY_SLOT)
      }

      exports.apply = apply
      exports.inject = INJECT
      return module.exports
    },
  })
})()
