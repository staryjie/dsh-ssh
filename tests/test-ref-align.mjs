// 与 client.js 内 refNames 函数逐字一致，验证与 Host 端对齐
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
import { refNamesFor } from '../lib/credentials.js'
const cases = ['prod-web', 'Prod_Web 大厅', '!!!', 'stg', 'MY-HOST', 'a b c', '']
for (const c of cases) {
  const a = refNames(c), b = refNamesFor(c)
  if (JSON.stringify(a) !== JSON.stringify(b)) {
    console.error('MISMATCH', JSON.stringify(c), a, b)
    process.exit(1)
  }
  console.log('OK', JSON.stringify(c), '→', a.password)
}
console.log('CLIENT-HOST ALIGNED')
