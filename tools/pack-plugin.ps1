<#
打包 dsh-config-sync-plugin 插件 tgz（发布用，自包含：只读本仓库）

用法
  pwsh -File tools\pack-plugin.ps1                  # 打 releases\dsh-config-sync-plugin-<version>.tgz，并把 sha256 回填 version.json
  pwsh -File tools\pack-plugin.ps1 -NoManifest      # 只打包，不动 version.json
  pwsh -File tools\pack-plugin.ps1 -Output x.tgz    # 打到别处（不回填清单）

要点
  - 包内布局与 npm pack 一致：`package/` 前缀，内容按 package.json 的 files 字段收集，
    所以两种打包方式产出的条目相同（字节不同，谁打的就以谁的 sha256 为准）。
  - 用 %SystemRoot%\System32\tar.exe（Windows 自带），不依赖 npm / 7z / pnpm。
  - sha256 只在「输出落在 releases\、文件名与 version.json 里的 tgz 对得上」时才回填，
    避免把临时包的 hash 写进发布清单。
  - 发布顺序：改代码 → 本脚本打包 → 更新 market-index.json 的 version 与 commit → 推送。
#>
param(
  [string]$RepoRoot = (Split-Path -Parent $PSScriptRoot),
  [string]$Output,
  [switch]$NoManifest
)
$ErrorActionPreference = 'Stop'

$pkgFile = Join-Path $RepoRoot 'package.json'
if (-not (Test-Path -LiteralPath $pkgFile)) { throw "不是插件仓库根（缺 package.json）：$RepoRoot" }
$pkg = Get-Content -LiteralPath $pkgFile -Raw -Encoding utf8 | ConvertFrom-Json
$version = [string]$pkg.version
# 0.5.6：版本号必须是严格 SemVer，且各数字段不能带前导零。
# 0.5.01 这种写法 npm 会规范化成 0.5.1，而包内 package.json 仍写着 0.5.01，
# DSH 安装后按 name@version 比对发现不一致，判 unexpected-package 拒绝并回滚（issue #11）。
# 发出去之前就拦住，别等用户装不上再回头查。
$semverPattern = '^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(-[0-9A-Za-z-]+(\.[0-9A-Za-z-]+)*)?(\+[0-9A-Za-z-]+(\.[0-9A-Za-z-]+)*)?$'
if ($version -notmatch $semverPattern) {
  throw ("package.json 的 version「{0}」不是合法 SemVer（数字段不能带前导零，例如 0.5.01 应写成 0.5.1）。npm 会把 0.5.01 规范化成 0.5.1，包内仍写 0.5.01 会导致 DSH 安装校验失败并回滚（issue #11）。" -f $version)
}
if (-not $Output) { $Output = Join-Path $RepoRoot ("releases\dsh-config-sync-plugin-{0}.tgz" -f $version) }
$outFull = [IO.Path]::GetFullPath($Output)
$outName = Split-Path -Leaf $outFull

$stage = Join-Path ([IO.Path]::GetTempPath()) ("pack-dsh-config-sync-" + [Guid]::NewGuid().ToString('N').Substring(0, 8))
$pkgDir = Join-Path $stage 'package'
New-Item -ItemType Directory -Path $pkgDir -Force | Out-Null
try {
  # files 字段是唯一口径：漏了 runtime\ 会静默打出体积偏小、装上也跑不起来的坏包
  $files = @($pkg.files)
  if ($files.Count -eq 0) { $files = @('index.js', 'client.js', 'package.json', 'cordis.patch.yml', 'README.md', 'README.en.md', 'LICENSE', 'runtime', 'tools') }
  foreach ($item in $files) {
    $from = Join-Path $RepoRoot $item
    if (Test-Path -LiteralPath $from) {
      # 0.4.84：文件项带子目录（docs/TOGGLES.md）时先建父目录，否则 Copy-Item 报 DirectoryNotFoundException
      $dstPath = Join-Path $pkgDir $item
      $dstParent = Split-Path -Parent $dstPath
      if (-not (Test-Path -LiteralPath $dstParent)) { New-Item -ItemType Directory -Path $dstParent -Force | Out-Null }
      Copy-Item -LiteralPath $from -Destination $dstPath -Recurse
    }
  }
  # 排除 .git 与临时/备份/测试残留（避免把仓库对象、历史备份、跑完即删的验证脚本打进 tgz）
  # 0.5.03-test.4：备份（_bak-*、*.bak-*）与测试残留（_verify*、runtime 下的沙箱目录）默认不进包，
  # 这类文件曾随 0.5.03-test.3 一起发布出去（runtime/_bak-0462*.ps1、runtime/Docs/…/mine.txt、
  # runtime/{appD,dsh-home,ws} 空树、tools/_verify_ps1.cjs），装到用户机上没有任何用途。
  $excludedDirNames = @('.git', '_stage-*', '_v4*', '_refactor-*', '_local-backup-*', '_pre-sync-*', '_bak*', '_verify*', '_final-unpack-*', '_npm-stage-*', '_diff*')
  $excludedFilePatterns = @('*.bak', '*.bak-*', '*.bak.*', '*.tmp', '_bak-*', '_verify-*', '_verify_ps1.cjs')
  # 相对包根的具体路径（历史沙箱/自测产物目录，名字太通用不能按名字全局排除）
  $excludedRelPaths = @('runtime/Docs', 'runtime/appD', 'runtime/dsh-home', 'runtime/ws')
  Get-ChildItem -LiteralPath $pkgDir -Recurse -Force -ErrorAction SilentlyContinue |
    Where-Object {
      $rel = $_.FullName.Substring($pkgDir.Length + 1).Replace('\', '/')
      $hitRel = $false
      foreach ($p in $excludedRelPaths) { if ($rel -eq $p -or $rel.StartsWith($p + '/')) { $hitRel = $true; break } }
      $hitDir = $false
      foreach ($pattern in $excludedDirNames) { if ($_.PSIsContainer -and $_.Name -like $pattern) { $hitDir = $true; break } }
      $hitFile = $false
      foreach ($pattern in $excludedFilePatterns) { if (-not $_.PSIsContainer -and $_.Name -like $pattern) { $hitFile = $true; break } }
      $hitRel -or $hitDir -or $hitFile
    } |
    ForEach-Object { Remove-Item -LiteralPath $_.FullName -Recurse -Force -ErrorAction SilentlyContinue }
  # 排完可能留下空目录（tar 会把空目录也打进去），自底向上清一遍
  do {
    $empties = @(Get-ChildItem -LiteralPath $pkgDir -Recurse -Force -Directory -ErrorAction SilentlyContinue |
      Where-Object { @(Get-ChildItem -LiteralPath $_.FullName -Force -ErrorAction SilentlyContinue).Count -eq 0 })
    foreach ($d in $empties) { Remove-Item -LiteralPath $d.FullName -Force -Recurse -ErrorAction SilentlyContinue }
  } while ($empties.Count -gt 0)
  # package.json 必须带进包（npm 装包靠它认入口）
  Copy-Item -LiteralPath $pkgFile -Destination (Join-Path $pkgDir 'package.json') -Force

  $parent = Split-Path -Parent $outFull
  if (-not (Test-Path -LiteralPath $parent)) { New-Item -ItemType Directory -Path $parent -Force | Out-Null }
  if (Test-Path -LiteralPath $outFull) { Remove-Item -LiteralPath $outFull -Force }
  $tar = Join-Path $env:SystemRoot 'System32\tar.exe'
  & $tar -czf $outFull -C $stage package
  if ($LASTEXITCODE -ne 0) { throw "tar 打包失败，退出码 $LASTEXITCODE" }

  $size = (Get-Item -LiteralPath $outFull).Length
  $sha = (Get-FileHash -LiteralPath $outFull -Algorithm SHA256).Hash.ToLower()
  $entries = @(& $tar -tzf $outFull)
  $count = ($entries | Measure-Object).Count
  $residue = @($entries | Where-Object { $_ -match '(^|/)_bak|\.bak($|[-.])|(^|/)_verify|^package/runtime/(Docs|appD|dsh-home|ws)(/|$)|\.tmp$' })
  if ($residue.Count -gt 0) {
    throw ("包内仍有备份/测试残留，已中止发布：" + ($residue -join '; '))
  }
  "已打包：$outFull（$size 字节，$count 个条目，版本 $version）"
  "sha256：$sha"

  if (-not $NoManifest) {
    $manFile = Join-Path $RepoRoot 'version.json'
    if (Test-Path -LiteralPath $manFile) {
      $man = Get-Content -LiteralPath $manFile -Raw -Encoding utf8 | ConvertFrom-Json
      $wantTgz = [string]$man.tgz
      $wantName = Split-Path -Leaf ($wantTgz -replace '/', '\')
      if ($wantName -and $wantName -eq $outName) {
        $raw = Get-Content -LiteralPath $manFile -Raw -Encoding utf8
        if ($raw -match '"sha256"\s*:\s*"[^"]*"') {
          $new = [regex]::Replace($raw, '"sha256"\s*:\s*"[^"]*"', ('"sha256":"' + $sha + '"'), 1)
          [IO.File]::WriteAllText($manFile, $new, (New-Object Text.UTF8Encoding($false)))
          "已回填 version.json 的 sha256（$outName）"
        } else { "version.json 里没有 sha256 字段，未回填" }
      } else {
        "version.json 里的 tgz 是「$wantTgz」，与本次输出「$outName」不一致，未回填"
      }
    }
  }
} finally {
  Remove-Item -LiteralPath $stage -Recurse -Force -ErrorAction SilentlyContinue
}
