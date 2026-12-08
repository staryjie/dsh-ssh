# check-integrity.ps1
# 检查工作区文件的 Windows 完整性标签（只读，普通权限即可运行）。
# 根因：DSH Agent 以低完整性进程运行，工作区根目录带 Low 标签，其下新建文件会继承 Low；
# 但被提权脚本或 Git 从外部覆盖写出的文件可能丢失 Low 标签，变成 Medium，
# 导致低完整性进程无法删除/覆盖，git checkout 报 "unable to unlink ... Invalid argument"。
# 完整性检查在 DACL 之前，所以补 DACL 授权无效。

param(
    [string]$Path = (Split-Path -Parent $PSScriptRoot),  # 默认仓库根（脚本在 scripts/ 下，父目录即仓库根）
    [switch]$All                     # 默认只查源文件扩展名；加 -All 查所有文件
)

$ErrorActionPreference = 'Stop'

# 默认关注的源文件扩展名
$sourceExts = @('.js', '.json', '.yml', '.yaml', '.md', '.mjs', '.cjs', '.ts', '.ps1', '.sh')

# 收集待检查的文件
if ($All) {
    $files = Get-ChildItem -LiteralPath $Path -Recurse -File -Force
} else {
    $files = Get-ChildItem -LiteralPath $Path -Recurse -File -Force |
        Where-Object { $sourceExts -contains $_.Extension.ToLowerInvariant() }
}

# 排除版本库与测试备份目录，避免误报
$files = $files | Where-Object {
    $p = $_.FullName
    -not ($p -match '[\\/]([.]git|node_modules|backups|[.]acl-reports)([\\/]|$)')
}

$bad = @()
$total = 0

foreach ($f in $files) {
    $total++
    # icacls 输出末尾的 Mandatory Label 行表示该文件的完整性标签
    $icacls = & icacls $f.FullName 2>$null
    $labelLine = $icacls | Select-String -Pattern 'Mandatory Label\\([^:)]+)' | Select-Object -Last 1
    if ($null -eq $labelLine) {
        $bad += [pscustomobject]@{ File = $f.FullName; Label = '(无标签)' }
        continue
    }
    $label = $labelLine.Matches[0].Groups[1].Value
    if ($label -notlike '*Low Mandatory Level*') {
        $bad += [pscustomobject]@{ File = $f.FullName; Label = $label }
    }
}

$rel = { param($p) $p.Replace((Resolve-Path $Path).Path + [IO.Path]::DirectorySeparatorChar, '') }
$rootLow = (& icacls (Resolve-Path $Path).Path 2>$null | Select-String -Pattern 'Mandatory Label\\Low Mandatory Level') -ne $null

Write-Host "检查目录: $((Resolve-Path $Path).Path)"
Write-Host "工作区根目录 Low 标签: $(if ($rootLow) { '是' } else { '否（异常）' })"
Write-Host "检查文件数: $total"
Write-Host "缺 Low 标签: $($bad.Count)"
Write-Host ''

if ($bad.Count -gt 0) {
    Write-Host '以下文件缺 Low 标签，需按 README 的「删除 + 重建」步骤修复：' -ForegroundColor Yellow
    foreach ($b in $bad) {
        Write-Host ("  [{0}] {1}" -f $b.Label, (& $rel $b.File))
    }
    exit 1
}

Write-Host '全部正常（LOW）。' -ForegroundColor Green
exit 0
