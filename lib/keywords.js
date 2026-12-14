// 危险命令关键词的规范化与判重。
// 手机/远程桌面键盘容易输入不间断空格 (U+00A0)、全角空格 (U+3000)、双空格或零宽字符，
// 肉眼与「rm -f」一致，但字符串比较不相等，会造成“同一个词能重复添加 / 危险命令漏拦”。
// 规则：NFKC（全角→半角）+ 去零宽格式符 + 连续空白折叠成单个空格 + 首尾去空格 + 小写。
// 命令匹配与配置判重共用本模块，保证 GUI、Host、工具层三处口径一致。

const ZERO_WIDTH = /[\u200B-\u200D\uFEFF\u2060]/g

export function normalizeKeyword(value) {
  return String(value || '')
    .normalize('NFKC')
    .replace(ZERO_WIDTH, '')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase()
}

// 返回去重后的规范化数组；空串与非字符串被丢弃。
export function normalizeKeywordList(values) {
  if (!Array.isArray(values)) return []
  const seen = Object.create(null)
  const out = []
  for (const value of values) {
    const key = normalizeKeyword(value)
    if (!key || seen[key]) continue
    seen[key] = 1
    out.push(key)
  }
  return out
}

// 词边界匹配：关键词前后必须是非标识符字符（空白、行首行尾、shell 分隔符等），
// 避免 "su" 命中 "-subject"、"rm" 命中 "barm" 这类误判。
// 与 normalizeKeyword 共用归一化规则，保证手机键盘的不间断/全角空格、双空格也能命中。
function isBoundary(ch) {
  return ch === undefined || !/[A-Za-z0-9_]/.test(ch)
}

export function matchesDangerousKeyword(command, keyword) {
  const text = normalizeKeyword(command)
  const needle = normalizeKeyword(keyword)
  if (!needle) return false
  let from = 0
  while (from <= text.length - needle.length) {
    const at = text.indexOf(needle, from)
    if (at < 0) return false
    const before = at === 0 ? undefined : text[at - 1]
    const afterAt = at + needle.length
    const after = afterAt >= text.length ? undefined : text[afterAt]
    if (isBoundary(before) && isBoundary(after)) return true
    from = at + 1
  }
  return false
}
