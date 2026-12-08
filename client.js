/**
 * @local/dsh-ssh 网页端配置卡：DSH「插件 / 扩展」页里本插件的设置界面。
 *
 * 走官方静态 bundle 的客户端契约（参照 @deepseek-ai/dsh-timeline）：
 *   window.__ModuleLoader__.load({ id, factory(require){...} })
 *   apply(ctx) 里 ctx.configForms.get(patch 的 insert.id) 拿配置表单句柄，
 *   注册 plugins.bundle.config slot 时用 inject 提供 hooks.settings 与 save，
 *   组件从 props 拿 useSettings(selector) 读、save(draft, revision) 写。
 *   - defaultTtl：默认连接时限（30m / 1h / 6h / 1d / 自定义）
 *   - profiles：服务器档案（别名 → host / port / username / auth）
 * 凭据（密码 / 私钥 / 口令）在档案里直接填写，经 ctx.remote.credentials 存进
 * DSH 凭据服务（ref 空间），不写入配置、不回显明文；Host 侧 readCredential
 * 会把 ref 与 record 合并，会话里的 ssh_set_credential 仍然可用。
 *
 * 拿不到 React / configForms 时安静降级为只读提示，不拖垮宿主页面。
 * 文案走 Client locale service，中英双语，跟随 DSH 界面语言。
 */
; (function () {
  var Loader = typeof window !== 'undefined' ? window.__ModuleLoader__ : null
  if (!Loader || typeof Loader.load !== 'function') return

  Loader.load({
    id: '@local/dsh-ssh',
    factory: function (require) {
      var module = { exports: {} }
      var exports = module.exports
      var opt = function (id) { try { return require(id) } catch (_) { return null } }

      var React = opt('react')
      if (!React) {
        exports.apply = function () {}
        exports.inject = ['slots', 'locale', 'remote', 'remote.credentials', 'configForms']
        return module.exports
      }
      var h = React.createElement
      var useState = React.useState
      var useEffect = React.useEffect
      var useCallback = React.useCallback

      var NS = '@local/dsh-ssh'
      var KEY = '@local/dsh-ssh'
      var CONFIG_ID = 'dsh-ssh' // cordis.patch.yml 里的 insert.id
      var SLOT = 'plugins.bundle.config'

      // 占位符用 %x，避免和 DSH 自己的 {name} 插值冲突。
      var zh = {
        title: 'SSH / SFTP 工具',
        subtitle: '让 Agent 按档案连接远程服务器、执行命令并传输文件。时限到期自动断开。',
        defaultTtl: '默认连接时限',
        defaultTtlHint: '新连接的存活时间，可写 30m / 6h / 1d / 小时 / 分钟 / 天；最长 24 小时。连接后也可用 ssh_renew 单独续期。',
        presets: '快捷选择',
        profiles: '服务器档案',
        profilesHint: '档案让 Agent 用别名连接，不必每次给出主机和用户名。认证方式只决定类型，密码 / 私钥请在会话里用 ssh_set_credential 设置。',
        noProfiles: '还没有档案。点「添加档案」新建一台服务器。',
        addProfile: '添加档案',
        remove: '删除',
        fieldAlias: '别名',
        fieldHost: '主机地址',
        fieldPort: '端口',
        fieldUser: '用户名',
        fieldAuth: '认证方式',
        authPassword: '密码',
        authKey: '私钥',
        aliasPlaceholder: '例如 prod-web',
        hostPlaceholder: '例如 10.0.0.5',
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
        invalid: '请检查：别名 / 主机 / 用户名不能为空，端口需在 1–65535 之间，别名不能重复。',
        credSection: '登录凭据',
        credHint: '凭据只存进 DSH 凭据服务，不写进配置、也不回显明文。请先填写并保存别名，再设置凭据。',
        credPassword: '密码',
        credPrivateKeyPath: '私钥文件路径',
        credPrivateKey: '私钥内容（PEM）',
        credPassphrase: '私钥口令',
        credSet: '保存',
        credClear: '清除',
        credConfigured: '已配置（留空不改动）',
        credNotConfigured: '未配置',
        credNeedAlias: '请先填写别名，再设置凭据。',
        credSaved: '凭据已保存',
        credCleared: '凭据已清除',
        credWriteFailed: '凭据写入失败：%e',
        credUnavailable: '凭据服务不可用，请在会话里用 ssh_set_credential 设置。',
        summary: '默认时限 %t · %n 个档案',
        summaryNone: '未配置档案',
         docs: '用法：在会话里用 ssh_connect / ssh_exec / ssh_sftp_* 工具，profile 填下面的别名。SFTP 支持列目录、上传下载、读、写、建目录、删除、重命名、stat。凭据也可在会话里用 ssh_set_credential 设置。',
      }
      var en = {
        title: 'SSH / SFTP tools',
        subtitle: 'Let the Agent connect to remote servers by profile, run commands and transfer files. Connections close automatically when the TTL expires.',
        defaultTtl: 'Default connection TTL',
        defaultTtlHint: 'Lifetime of a new connection: 30m / 6h / 1d / hours / minutes / days; 24h max. Use ssh_renew to extend a live connection.',
        presets: 'Presets',
        profiles: 'Server profiles',
        profilesHint: 'Profiles let the Agent connect by alias instead of repeating host and username. Auth only records the type — set the password / key with ssh_set_credential in the session.',
        noProfiles: 'No profiles yet. Click "Add profile" to create a server.',
        addProfile: 'Add profile',
        remove: 'Remove',
        fieldAlias: 'Alias',
        fieldHost: 'Host',
        fieldPort: 'Port',
        fieldUser: 'Username',
        fieldAuth: 'Auth',
        authPassword: 'Password',
        authKey: 'Private key',
        aliasPlaceholder: 'e.g. prod-web',
        hostPlaceholder: 'e.g. 10.0.0.5',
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
        invalid: 'Check: alias / host / username must not be empty, port must be 1–65535, and aliases must be unique.',
        credSection: 'Credentials',
        credHint: 'Credentials go only to the DSH credential service — never into config, never echoed back. Save the alias first, then set credentials.',
        credPassword: 'Password',
        credPrivateKeyPath: 'Private key path',
        credPrivateKey: 'Private key (PEM)',
        credPassphrase: 'Key passphrase',
        credSet: 'Save',
        credClear: 'Clear',
        credConfigured: 'Configured (leave blank to keep)',
        credNotConfigured: 'Not configured',
        credNeedAlias: 'Enter an alias before setting credentials.',
        credSaved: 'Credential saved',
        credCleared: 'Credential cleared',
        credWriteFailed: 'Failed to save credential: %e',
        credUnavailable: 'Credential service unavailable; use ssh_set_credential in the session instead.',
        summary: 'TTL %t · %n profile(s)',
        summaryNone: 'No profiles configured',
         docs: 'Usage: in a session call ssh_connect / ssh_exec / ssh_sftp_* with a profile alias below. SFTP covers list, upload/download, read, write, mkdir, remove, rename and stat. Credentials can also be set with ssh_set_credential in the session.',
      }

      var TTL_PRESETS = ['30m', '1h', '6h', '1d']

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
          }
        })
      }
      function draftFrom(value) {
        return {
          defaultTtl: (value && typeof value.defaultTtl === 'string' && value.defaultTtl) ? value.defaultTtl : '1h',
          rows: toRows(value),
        }
      }
      function equalDraft(a, b) {
        if (!a || !b || a.defaultTtl !== b.defaultTtl) return false
        if (a.rows.length !== b.rows.length) return false
        for (var i = 0; i < a.rows.length; i++) {
          var x = a.rows[i], y = b.rows[i]
          if (x.alias !== y.alias || x.host !== y.host || x.port !== y.port ||
              x.username !== y.username || x.auth !== y.auth) return false
        }
        return true
      }
      function validDraft(d) {
        var seen = {}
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
        var profiles = {}
        d.rows.forEach(function (r) {
          var alias = r.alias.trim()
          profiles[alias] = {
            alias: alias,
            host: r.host.trim(),
            port: Number(r.port),
            username: r.username.trim(),
            auth: r.auth,
          }
        })
        return [
          { op: 'set', path: ['defaultTtl'], value: d.defaultTtl.trim() || '1h' },
          { op: 'set', path: ['profiles'], value: profiles },
        ]
      }

      // ---- 样式（组件内 <style>，卸载即移除，不污染全局） -----------------
      var CSS = [
        '.dshssh{display:grid;gap:14px;max-width:820px;color:var(--dsw-alias-label-primary);font-size:13px;line-height:1.5}',
        '.dshssh-card{border:1px solid var(--dsw-alias-settings-card-stroke,var(--dsw-alias-border-l));background:var(--dsw-alias-settings-card-fill,transparent);border-radius:12px;padding:14px;display:grid;gap:10px}',
        '.dshssh-h{font-size:14px;font-weight:600;margin:0}',
        '.dshssh-sub{color:var(--dsw-alias-label-secondary);font-size:12px;margin:0}',
        '.dshssh-hint{color:var(--dsw-alias-label-tertiary);font-size:12px;margin:0}',
        '.dshssh-row{display:flex;gap:8px;align-items:center;flex-wrap:wrap}',
        '.dshssh-in{font:inherit;font-size:12px;padding:5px 8px;border-radius:8px;border:1px solid var(--dsw-alias-border-l);background:transparent;color:var(--dsw-alias-label-primary);min-width:0}',
        '.dshssh-in:focus{outline:2px solid var(--dsw-alias-link,currentColor);outline-offset:1px}',
        '.dshssh-lbl{min-width:64px;color:var(--dsw-alias-label-secondary);font-size:12px}',
        '.dshssh-presets{display:flex;gap:6px;flex-wrap:wrap}',
        '.dshssh-chip{font:inherit;font-size:12px;padding:3px 10px;border-radius:999px;border:1px solid var(--dsw-alias-border-l);background:transparent;color:var(--dsw-alias-label-secondary);cursor:pointer}',
        '.dshssh-chip[data-on="1"]{border-color:var(--dsw-alias-link);color:var(--dsw-alias-link)}',
        '.dshssh-p{border:1px solid var(--dsw-alias-border-l);border-radius:10px;padding:10px;display:grid;gap:8px}',
        '.dshssh-grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(120px,1fr));gap:8px;max-width:700px}',
        '.dshssh-f{display:grid;gap:3px}',
        '.dshssh-f label{color:var(--dsw-alias-label-tertiary);font-size:11px}',
        '.dshssh-btn{font:inherit;font-size:12px;padding:5px 12px;border-radius:8px;border:1px solid var(--dsw-alias-border-l);background:transparent;color:var(--dsw-alias-label-primary);cursor:pointer;white-space:nowrap}',
        '.dshssh-btn:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover)}',
        '.dshssh-btn:disabled{opacity:.5;cursor:default}',
        '.dshssh-btn[data-primary="1"]{background:var(--dsw-alias-link,currentColor);border-color:transparent;color:var(--dsw-alias-bg-body,var(--dsw-alias-settings-card-fill,#fff))}',
        '.dshssh-note{font-size:12px;padding:8px 12px;border-radius:10px;background:color-mix(in srgb,var(--dsw-alias-state-warn-primary,#ff9f0a) 12%,transparent);color:var(--dsw-alias-label-primary)}',
        '.dshssh-note[data-tone="ok"]{background:color-mix(in srgb,var(--dsw-alias-state-success-primary,#34c759) 12%,transparent)}',
        '.dshssh-note[data-tone="err"]{background:color-mix(in srgb,var(--dsw-alias-state-error-primary,#ff453a) 12%,transparent)}',
        '.dshssh-summary{display:flex;gap:8px;align-items:center;font-size:12px;color:var(--dsw-alias-label-secondary)}',
        '.dshssh-code{font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:12px;padding:1px 6px;border-radius:6px;background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-primary);user-select:all}',
        '.dshssh-cred{border-top:1px dashed var(--dsw-alias-border-l);padding-top:8px;margin-top:2px;display:grid;gap:6px}',
        '.dshssh-credrow{display:flex;gap:6px;align-items:center;flex-wrap:wrap}',
        '.dshssh-credrow .dshssh-in{flex:0 1 260px}',
        '.dshssh-configured{color:var(--dsw-alias-state-success-primary,#34c759);font-size:11px}',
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

      function Field(p) {
        return h('div', { className: 'dshssh-f' },
          h('label', null, p.label),
          h('input', {
            className: 'dshssh-in', type: p.type || 'text', value: p.value,
            placeholder: p.placeholder || '', disabled: !!p.disabled,
            onChange: function (e) { p.onChange(e.target.value) },
          }))
      }

      // 单个档案的凭据编辑：值只写进 DSH 凭据服务（ref 空间），不进配置草稿。
      // 用 describe 拿 configured 状态，绝不读回明文。
      function Credentials(p) {
        var t = p.t, alias = p.alias, auth = p.auth, remote = p.remote
        var info = p.info || {}, setInfo = p.setInfo, notice = p.notice
        var useEffect = React.useEffect
        var api = remote && remote.credentials
        var names = refNames(alias)
        var fields = auth === 'privateKey'
          ? [
              { key: 'passphrase', label: t('credPassphrase'), type: 'password' },
              { key: 'privateKey', label: t('credPrivateKey'), type: 'password' },
              { key: 'privateKeyPath', label: t('credPrivateKeyPath'), type: 'text' },
            ]
          : [{ key: 'password', label: t('credPassword'), type: 'password' }]

        var refresh = function () {
          if (!api || typeof api.describe !== 'function') return
          var refs = fields.map(function (f) { return names[f.key] })
          Promise.resolve(api.describe(refs)).then(function (response) {
            var views = response && response.ok ? response.value : null
            if (views && typeof views === 'object') setInfo(function (prev) {
              var next = {}
              Object.keys(prev || {}).forEach(function (k) { next[k] = prev[k] })
              Object.keys(views).forEach(function (k) { next[k] = views[k] })
              return next
            })
          }).catch(function () {})
        }
        useEffect(function () { refresh() }, [api, alias, auth])
        var setValue = function (ref, value) {
          if (!api || typeof api.set !== 'function') return
          Promise.resolve(api.set(ref, value)).then(function () {
            refresh()
            notice({ tone: 'ok', text: t('credSaved') })
          }).catch(function (e) {
            notice({ tone: 'err', text: fmt(t('credWriteFailed'), { e: (e && e.message) || e }) })
          })
        }
        var clearValue = function (ref) {
          if (!api || typeof api.unset !== 'function') return
          Promise.resolve(api.unset(ref)).then(function () {
            refresh()
            notice({ tone: 'ok', text: t('credCleared') })
          }).catch(function (e) {
            notice({ tone: 'err', text: fmt(t('credWriteFailed'), { e: (e && e.message) || e }) })
          })
        }

        if (!alias.trim()) return h('div', { className: 'dshssh-hint' }, t('credNeedAlias'))
        if (!api) return h('div', { className: 'dshssh-hint' }, t('credUnavailable'))

        return h('div', { className: 'dshssh-cred' },
          h('div', { className: 'dshssh-h' }, t('credSection')),
          h('p', { className: 'dshssh-hint' }, t('credHint')),
          fields.map(function (f) {
            var ref = names[f.key]
            var view = info[ref] || {}
            return h('div', { className: 'dshssh-credrow', key: f.key },
              h('span', { className: 'dshssh-lbl' }, f.label),
              h('input', {
                className: 'dshssh-in', type: f.type, defaultValue: '',
                placeholder: view.configured ? t('credConfigured') : t('credNotConfigured'),
                onKeyDown: function (e) {
                  if (e.key === 'Enter' && e.target.value) { setValue(ref, e.target.value); e.target.value = '' }
                },
              }),
              view.configured ? h('span', { className: 'dshssh-configured' }, '✓') : null,
              h('button', {
                type: 'button', className: 'dshssh-btn',
                onClick: function (e) {
                  var node = e.target.parentElement.querySelector('input')
                  if (node && node.value) { setValue(ref, node.value); node.value = '' }
                },
              }, t('credSet')),
              view.configured ? h('button', {
                type: 'button', className: 'dshssh-btn', onClick: function () { clearValue(ref) },
              }, t('credClear')) : null,
            )
          }),
        )
      }

      // 从 slot 注入的 useSettings hook 读配置快照（selector 模式，等同 useSyncExternalStore）。
      function readSource(p) {
        var useSettings = p.useSettings
        return typeof useSettings === 'function' ? useSettings(function (s) { return s }) : null
      }

      function Summary(p) {
        var t = p.t
        var source = readSource(p)
        var d = draftFrom(source && source.value)
        return h('div', { className: 'dshssh-summary' },
          d.rows.length ? fmt(t('summary'), { t: d.defaultTtl, n: d.rows.length }) : t('summaryNone'))
      }

      function Page(p) {
        var t = p.t, save = p.save, remote = p.remote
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
        var msg = note[0], setMsg = note[1]
        var credInfoPair = useState({})
        var credInfo = credInfoPair[0], setCredInfo = credInfoPair[1]

        // 宿主 revision 变化（外部保存 / 刷新）时同步草稿。
        useEffect(function () {
          setDraft(draftFrom(value))
        }, [revision, status])

        var setRow = function (i, key, val) {
          setDraft(function (d) {
            var rows = d.rows.slice()
            var next = {}
            Object.keys(rows[i]).forEach(function (k) { next[k] = rows[i][k] })
            next[key] = val
            rows[i] = next
            return { defaultTtl: d.defaultTtl, rows: rows }
          })
        }
        var addRow = function () {
          setDraft(function (d) {
            return {
              defaultTtl: d.defaultTtl,
              rows: d.rows.concat([{ alias: '', host: '', port: '22', username: '', auth: 'password' }]),
            }
          })
        }
        var removeRow = function (i) {
          setDraft(function (d) {
            return { defaultTtl: d.defaultTtl, rows: d.rows.filter(function (_, n) { return n !== i }) }
          })
        }
        var dirty = !equalDraft(draft, base)
        var canSave = writable && typeof save === 'function' && dirty && validDraft(draft)

        var doSave = useCallback(function () {
          if (!canSave) return
          setMsg({ tone: '', text: t('saving') })
          try {
            var result = save(draft, revision)
            if (result && typeof result.then === 'function') {
              result.then(function (accepted) {
                setMsg(accepted === false
                  ? { tone: 'err', text: fmt(t('saveFailed'), { e: t('rejected') }) }
                  : { tone: 'ok', text: t('saved') })
              }).catch(function (e) {
                setMsg({ tone: 'err', text: fmt(t('saveFailed'), { e: (e && e.message) || e }) })
              })
            } else {
              setMsg(result === false
                ? { tone: 'err', text: fmt(t('saveFailed'), { e: t('rejected') }) }
                : { tone: 'ok', text: t('saved') })
            }
          } catch (e) {
            setMsg({ tone: 'err', text: fmt(t('saveFailed'), { e: (e && e.message) || e }) })
          }
        }, [canSave, draft, revision, save])

        if (status === 'loading') return h('div', { className: 'dshssh' }, h('p', { className: 'dshssh-hint' }, t('loading')))
        if (status === 'unavailable' || !source) {
          return h('div', { className: 'dshssh' },
            h('p', { className: 'dshssh-hint' }, t('readonly')))
        }

        return h('div', { className: 'dshssh' },
          h('style', { 'data-dshssh': '1' }, CSS),
          h('div', { className: 'dshssh-card' },
            h('h3', { className: 'dshssh-h' }, t('title')),
            h('p', { className: 'dshssh-sub' }, t('subtitle')),
          ),

          h('div', { className: 'dshssh-card' },
            h('div', null,
              h('div', { className: 'dshssh-h' }, t('defaultTtl')),
              h('p', { className: 'dshssh-hint' }, t('defaultTtlHint')),
            ),
            h('div', { className: 'dshssh-presets' }, TTL_PRESETS.map(function (v) {
              return h('button', {
                type: 'button', key: v, className: 'dshssh-chip',
                'data-on': draft.defaultTtl.trim().toLowerCase() === v ? '1' : '0',
                onClick: function () { setDraft(function (d) { return { defaultTtl: v, rows: d.rows } }) },
              }, v)
            })),
            h('div', { className: 'dshssh-row' },
              h('span', { className: 'dshssh-lbl' }, t('presets')),
              h('input', {
                className: 'dshssh-in', type: 'text', value: draft.defaultTtl,
                placeholder: '1h', disabled: !writable,
                onChange: function (e) {
                  setDraft(function (d) { return { defaultTtl: e.target.value, rows: d.rows } })
                },
              })),
          ),

          h('div', { className: 'dshssh-card' },
            h('div', null,
              h('div', { className: 'dshssh-h' }, t('profiles')),
              h('p', { className: 'dshssh-hint' }, t('profilesHint')),
            ),
            draft.rows.length === 0
              ? h('p', { className: 'dshssh-hint' }, t('noProfiles'))
              : draft.rows.map(function (r, i) {
                return h('div', { className: 'dshssh-p', key: i },
                  h('div', { className: 'dshssh-grid' },
                    Field({ label: t('fieldAlias'), value: r.alias, placeholder: t('aliasPlaceholder'), disabled: !writable, onChange: function (v) { setRow(i, 'alias', v) } }),
                    Field({ label: t('fieldHost'), value: r.host, placeholder: t('hostPlaceholder'), disabled: !writable, onChange: function (v) { setRow(i, 'host', v) } }),
                    Field({ label: t('fieldPort'), value: r.port, type: 'number', disabled: !writable, onChange: function (v) { setRow(i, 'port', v) } }),
                    Field({ label: t('fieldUser'), value: r.username, placeholder: t('userPlaceholder'), disabled: !writable, onChange: function (v) { setRow(i, 'username', v) } }),
                    h('div', { className: 'dshssh-f' },
                      h('label', null, t('fieldAuth')),
                      h('select', {
                        className: 'dshssh-in', value: r.auth, disabled: !writable,
                        onChange: function (e) { setRow(i, 'auth', e.target.value) },
                      },
                        h('option', { value: 'password' }, t('authPassword')),
                        h('option', { value: 'privateKey' }, t('authKey')),
                      )),
                  ),
                  writable ? h('div', { className: 'dshssh-row' },
                    h('button', { type: 'button', className: 'dshssh-btn', onClick: function () { removeRow(i) } }, t('remove')),
                  ) : null,
                  writable ? h(Credentials, {
                    t: t, alias: r.alias, auth: r.auth, remote: remote,
                    info: credInfo, setInfo: setCredInfo, notice: setMsg,
                  }) : null,
                )
              }),
            writable ? h('div', { className: 'dshssh-row' },
              h('button', { type: 'button', className: 'dshssh-btn', onClick: addRow }, t('addProfile')),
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
        )
      }

      function makeCard(boundT) {
        return function SshConfigCard(props) {
          var t = typeof props.t === 'function' ? props.t : boundT
          return props.view === 'summary'
            ? h(Summary, { t: t, useSettings: props.useSettings })
            : h(Page, { t: t, useSettings: props.useSettings, save: props.save, remote: props.remote })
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

        var Card = makeCard(t)
        var reg = function () {
          var options = { name: SLOT, key: KEY, locale: NS }
          if (ctx.remote) options.inject = function () { return { remote: ctx.remote } }
          if (settings) {
            var baseInject = options.inject
            options.inject = function () {
              var injected = baseInject ? baseInject() : {}
              return {
                remote: injected.remote,
                hooks: { settings: settings },
                save: function (value, revision) {
                  if (!settings || typeof settings.mutate !== 'function') return Promise.resolve(false)
                  return settings.mutate(opsFrom(value), revision)
                },
              }
            }
          }
          return ctx.slots.register(options, Card)
        }
        ctx.effect(function () {
          return typeof ctx.slots.inject === 'function' ? ctx.slots.inject(SLOT, reg) : reg()
        }, 'dsh-ssh: ' + SLOT)
      }

      exports.apply = apply
      exports.inject = ['slots', 'locale', 'remote', 'remote.credentials', 'configForms']
      return module.exports
    },
  })
})()
