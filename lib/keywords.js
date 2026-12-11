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
