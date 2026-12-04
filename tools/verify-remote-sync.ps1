<#
.SYNOPSIS
  另一台机器同步到位验证（纯 PowerShell，自包含，不依赖 Node / 其他文件）

.DESCRIPTION
  只读检查另一台机器的 dsh-config 同步仓库是否到位。按当前插件 0.4.40 的同步逻辑，
  重点抓这几版修过的真实故障：
    - 0.4.34  JSON 坏转义（Windows 路径没转成正斜杠写进 JSON，宿主解析直接 fatal）
    - 0.4.30  裸占位符 token 残留在关键配置里
    - 0.4.28+ pull-landing-check.json 的 missing / diff（拉取是否真落地）
    - 0.4.33  PS7-only 的 Split-Path -Extension 残留（PS 5.1 不认）
    - plugin-data 槽文件数是否少于 manifest 登记（dsh-windows-mcp 曾少 1984 个）
  不修改任何文件。

.PARAMETER Repo
  同步仓库路径。不传则按插件 resolveRepo 逻辑自动定位（settings repoPath -> 环境变量 -> 常见位置）。

.PARAMETER DshHome
  DSH 主目录，默认 %USERPROFILE%\.dsh。

.PARAMETER AppRoot
  客户端根目录（mnemon 从这里取）。不传则从 config-sync-roots.json 读。

.PARAMETER Expected
  期望插件版本，默认 0.4.40。

.PARAMETER Json
  以 JSON 输出结果。

.PARAMETER VerboseOutput
  输出额外细节。

.EXAMPLE
  .\verify-remote-sync.ps1
  .\verify-remote-sync.ps1 -Repo "D:\dsh-config" -AppRoot "D:\DSH"
  .\verify-remote-sync.ps1 -Repo "D:\dsh-config" -DshHome "C:\Users\xxx\.dsh" -AppRoot "D:\DSH"

.NOTES
  退出码：0=全部通过，1=有失败项，2=脚本异常。
#>
param(
  [string]$Repo,
  [string]$DshHome,
  [string]$AppRoot,
  [string]$Expected = '0.4.40',
  [switch]$Json,
  [switch]$VerboseOutput
)

$ErrorActionPreference = 'Continue'

# ---------- 结果容器 ----------
$script:Passed = 0
$script:Failed = 0
$script:Warnings = 0
$script:Details = New-Object System.Collections.ArrayList

function ok([string]$msg) {
  $script:Passed++
  [void]$script:Details.Add([pscustomobject]@{ level = 'OK'; msg = $msg })
  if (-not $Json) { Write-Host ("[OK]   " + $msg) -ForegroundColor Green }
}
function bad([string]$msg) {
  $script:Failed++
  [void]$script:Details.Add([pscustomobject]@{ level = 'FAIL'; msg = $msg })
  if (-not $Json) { Write-Host ("[FAIL] " + $msg) -ForegroundColor Red }
}
function warn([string]$msg) {
  $script:Warnings++
  [void]$script:Details.Add([pscustomobject]@{ level = 'WARN'; msg = $msg })
  if (-not $Json) { Write-Host ("[WARN] " + $msg) -ForegroundColor Yellow }
}

# ---------- 工具函数 ----------
# PS 5.1 的 ConvertFrom-Json 读 UTF-8 无 BOM 文件会报「传入的对象无效」，用 ReadAllText 显式 UTF8 解码
function Read-JsonFile([string]$path) {
  try {
    $raw = [IO.File]::ReadAllText($path, [Text.Encoding]::UTF8)
    if ($raw.Length -gt 0 -and $raw[0] -eq [char]0xFEFF) { $raw = $raw.Substring(1) }
    $data = ConvertFrom-Json -InputObject $raw
    return [pscustomobject]@{ ok = $true; data = $data; raw = $raw }
  } catch {
    return [pscustomobject]@{ ok = $false; data = $null; raw = ''; error = $_.Exception.Message }
  }
}

# 与 index.js:344 isRepoDir 完全一致：apply.ps1 + profile/package.json
function Test-RepoDir([string]$dir) {
  if (-not $dir) { return $false }
  if (-not (Test-Path -LiteralPath $dir -PathType Container)) { return $false }
  return ((Test-Path -LiteralPath (Join-Path $dir 'apply.ps1') -PathType Leaf) -and
          (Test-Path -LiteralPath (Join-Path $dir 'profile\package.json') -PathType Leaf))
}

function Locate-Repo([string]$dshHome, [string]$explicit) {
  if ($explicit) { return [pscustomobject]@{ path = [IO.Path]::GetFullPath($explicit); source = '-Repo 参数' } }

  # 1) 设置文件里的 repoPath（index.js readSettings）
  $settingsFile = Join-Path $dshHome 'dsh-config-sync.json'
  if (Test-Path -LiteralPath $settingsFile -PathType Leaf) {
    $r = Read-JsonFile $settingsFile
    if ($r.ok -and $r.data -and $r.data.repoPath -and (Test-RepoDir ([string]$r.data.repoPath))) {
      return [pscustomobject]@{ path = [IO.Path]::GetFullPath([string]$r.data.repoPath); source = ($settingsFile + ' -> repoPath') }
    }
  }
  # 2) 环境变量
  if ($env:DSH_CONFIG_REPO -and (Test-RepoDir $env:DSH_CONFIG_REPO)) {
    return [pscustomobject]@{ path = [IO.Path]::GetFullPath($env:DSH_CONFIG_REPO); source = 'env DSH_CONFIG_REPO' }
  }
  # 3) 插件 runtime 目录（sync.ps1:45 默认 RepoRoot = $PSScriptRoot）
  $runtimeDir = Join-Path $dshHome 'profiles\desktop\node_modules\dsh-config-sync-plugin\runtime'
  if (Test-RepoDir $runtimeDir) {
    return [pscustomobject]@{ path = $runtimeDir; source = '插件 runtime（sync.ps1 默认）' }
  }
  # 4) 常见位置（index.js resolveRepo 的清单）
  $candidates = @('D:\dsh-config', 'G:\dsh-config', 'C:\dsh-config', (Join-Path $env:USERPROFILE 'dsh-config'))
  foreach ($c in $candidates) {
    if (Test-RepoDir $c) { return [pscustomobject]@{ path = $c; source = '自动探测' } }
  }
  return [pscustomobject]@{ path = $null; source = '未定位（请用 -Repo 指定）' }
}

function Locate-AppRoot([string]$dshHome, [string]$explicit) {
  if ($explicit) { return [IO.Path]::GetFullPath($explicit) }
  try {
    $rootsPath = Join-Path $dshHome 'config-sync-roots.json'
    if (Test-Path -LiteralPath $rootsPath -PathType Leaf) {
      $r = Read-JsonFile $rootsPath
      if ($r.ok -and $r.data -and $r.data.appRoot) { return [IO.Path]::GetFullPath([string]$r.data.appRoot) }
    }
  } catch { }
  return ''
}

# 栈式遍历文件（避开 Get-ChildItem -Recurse 的长路径崩溃，issue #3 的坑）
function Get-TreeFiles([string]$root, [string[]]$exts, [string]$skipRelRegex, [int]$max = 20000) {
  $out = New-Object System.Collections.ArrayList
  if (-not $root -or -not (Test-Path -LiteralPath $root -PathType Container)) { return @() }
  $stack = New-Object System.Collections.Stack
  $stack.Push([pscustomobject]@{ dir = $root; rel = '' })
  while ($stack.Count -gt 0 -and $out.Count -lt $max) {
    $cur = $stack.Pop()
    $dir = $cur.dir; $rel = $cur.rel
    if ($skipRelRegex -and $rel -match $skipRelRegex) { continue }
    try {
      foreach ($sub in [IO.Directory]::EnumerateDirectories($dir)) {
        $subRel = if ($rel) { $rel + '\' + [IO.Path]::GetFileName($sub) } else { [IO.Path]::GetFileName($sub) }
        if (-not $skipRelRegex -or $subRel -notmatch $skipRelRegex) {
          $stack.Push([pscustomobject]@{ dir = $sub; rel = $subRel })
        }
      }
      foreach ($f in [IO.Directory]::EnumerateFiles($dir)) {
        if ($exts -and $exts.Count -gt 0) {
          $ext = [IO.Path]::GetExtension($f).ToLowerInvariant()
          if ($exts -notcontains $ext) { continue }
        }
        $fileRel = if ($rel) { $rel + '\' + [IO.Path]::GetFileName($f) } else { [IO.Path]::GetFileName($f) }
        # 文件级也要过 skip 正则：trajectories 里的 JSONL 证据片段不是标准 JSON，别当坏文件报
        if ($skipRelRegex -and $fileRel -match $skipRelRegex) { continue }
        [void]$out.Add([pscustomobject]@{ full = $f; rel = $fileRel })
      }
    } catch { }
  }
  return @($out)
}

function Count-Files([string]$root) {
  if (-not $root -or -not (Test-Path -LiteralPath $root -PathType Container)) { return -1 }
  return @(Get-TreeFiles $root $null '').Count
}

# ---------- 开始验证 ----------
if (-not $DshHome) { $DshHome = Join-Path $env:USERPROFILE '.dsh' }
$repoInfo = Locate-Repo $DshHome $Repo
$repo = $repoInfo.path
$appRoot = Locate-AppRoot $DshHome $AppRoot
$meta = [pscustomobject]@{ dshHome = $DshHome; repo = $repo; appRoot = $appRoot; repoSource = $repoInfo.source }

if (-not $Json) {
  Write-Host "=== 另一台机器同步验证（期望版本 $Expected）===" -ForegroundColor Cyan
  Write-Host ("DSH_HOME : " + $DshHome)
  Write-Host ("REPO     : " + $repo + "  (来源: " + $repoInfo.source + ")")
  Write-Host ("AppRoot  : " + $(if ($appRoot) { $appRoot } else { '未定位' }))
  Write-Host ''
}

# 0. 仓库定位
if (-not $repo) {
  bad '仓库未定位到。请用 -Repo "<这台机器的仓库路径>" 指定（例如 -Repo "D:\dsh-config"）。'
} else {
  ok ("仓库定位：" + $repo + "（来源：" + $repoInfo.source + "）")
}

# 1. 插件版本
$pluginPkg = Join-Path $DshHome 'profiles\desktop\node_modules\dsh-config-sync-plugin\package.json'
if (-not (Test-Path -LiteralPath $pluginPkg -PathType Leaf)) {
  bad ("插件未安装：" + $pluginPkg)
} else {
  $r = Read-JsonFile $pluginPkg
  if (-not $r.ok) { bad ("插件 package.json 无法解析：" + $r.error) }
  elseif ([string]$r.data.version -ne $Expected) { bad ("插件版本 " + $r.data.version + " != 期望 " + $Expected) }
  else { ok ("插件版本：" + $r.data.version) }
}

# 2. version.json（发布元数据，不是同步内容；有就顺带核对，没有正常跳过）
if ($repo) {
  $vjCandidates = @(
    (Join-Path $repo 'version.json'),
    (Join-Path $DshHome 'profiles\desktop\node_modules\dsh-config-sync-plugin\version.json')
  )
  $vj = $null
  foreach ($c in $vjCandidates) { if (Test-Path -LiteralPath $c -PathType Leaf) { $vj = $c; break } }
  if (-not $vj) {
    ok 'version.json 不在同步仓库（正常：属发布元数据，版本以插件 package.json 为准）'
  } else {
    $r = Read-JsonFile $vj
    if (-not $r.ok) { bad ("version.json 无法解析：" + $r.error) }
    elseif ([string]$r.data.version -ne $Expected) { warn ("version.json 版本 " + $r.data.version + " != 期望 " + $Expected + "（不影响同步）") }
    else { ok ("version.json 版本：" + $r.data.version) }
  }
}

# 3. 13 个同步分组完整性
if ($repo) {
  $groups = @('profile','prompt','skills','presets','storages-record','settings','mnemon','plugin-data','extra','workspace','conversations','local-plugins','mcp-connectors','connector-accounts')
  $required = @('profile','settings','mnemon','plugin-data')
  foreach ($g in $groups) {
    $n = Count-Files (Join-Path $repo $g)
    if ($n -lt 0) {
      if ($required -contains $g) { bad ("缺失必需组：" + $g) } else { warn ("可选组未找到：" + $g) }
    } elseif ($n -eq 0) {
      if ($required -contains $g) { bad ("必需组为空：" + $g) } else { warn ("可选组为空：" + $g) }
    } else {
      ok ("组 " + $g + "：" + $n + " 个文件")
    }
  }
}

# 4. 关键目录 JSON 合法性（0.4.34 坏转义核心检查）
#    排除 workspace（用户项目）、trajectories（JSONL 证据片段）、cache —— 它们不是标准 JSON
if ($repo) {
  $skipRel = '(^|[\\/])workspace[\\/]|(^|[\\/])trajectories[\\/]|(^|[\\/])cache[\\/]'
  $jsonBad = 0
  $criticalJson = @()
  foreach ($d in @('mnemon','settings','profile','plugin-data')) {
    $criticalJson += @(Get-TreeFiles (Join-Path $repo $d) @('.json') $skipRel)
  }
  foreach ($f in $criticalJson) {
    $r = Read-JsonFile $f.full
    if (-not $r.ok) {
      $jsonBad++
      if ($script:Details.Count -lt 200) { bad ("JSON 非法：" + $f.rel + " — " + $r.error) }
    }
  }
  if ($jsonBad -eq 0) { ok ("关键目录 JSON 全部合法（" + $criticalJson.Count + " 个，含 Windows 路径转义检查）") }
}

# 5. 关键 JSON 单点确认（存在则必须合法）
if ($repo) {
  $single = @(
    'mnemon\runtime\memories.json',
    'mnemon\skills\evals.json',
    'mnemon\skills\ledger.json',
    'mnemon\skills\preferences.json',
    'mnemon\skills\auto-adoption-budget.json',
    'mnemon\data\.dsh-memory-bodies.json',
    'mnemon\state\memory-providers.json',
    'settings\config-sync-toggles.json',
    'settings\dsh-workspaces.json',
    'profile\package.json',
    'plugin-data\manifest.json'
  )
  foreach ($rel in $single) {
    $f = Join-Path $repo $rel
    if (-not (Test-Path -LiteralPath $f -PathType Leaf)) { warn ("关键文件不存在（可能本就没有）：" + $rel); continue }
    $r = Read-JsonFile $f
    if (-not $r.ok) { bad ("关键 JSON 非法：" + $rel + " — " + $r.error) }
    else { ok ("关键 JSON 合法：" + $rel) }
  }
}

# 6. 关键配置里的裸 token（warning）
#    只查会被宿主当路径解析的配置（settings/profile/mnemon 运行时 的 json/yml），
#    排除 mnemon/documents（讲解占位符的文档）与 workspace（用户项目）—— 0.4.30 后正文 token 受保护，属正常。
if ($repo) {
  $bare = 0
  $tokenRe = '\{\{(?:APP_ROOT|DSH_HOME|WORKSPACE_HOME)\}\}(?!\s*[\\/])'
  foreach ($cfgDir in @('settings', 'profile', 'mnemon\runtime')) {
    $cfgFiles = @(Get-TreeFiles (Join-Path $repo $cfgDir) @('.json', '.yml', '.yaml') '')
    foreach ($f in $cfgFiles) {
      try {
        $raw = [IO.File]::ReadAllText($f.full, [Text.Encoding]::UTF8)
        $bare += [regex]::Matches($raw, $tokenRe).Count
      } catch { }
    }
  }
  if ($bare -eq 0) { ok '关键配置无裸占位符 token' }
  else { warn ("关键配置有 " + $bare + " 处裸 token（正文 token 受保护，可能正常，需人工确认是否该展开）") }
}

# 7. plugin-data manifest 与槽一致性
if ($repo) {
  $mfPath = Join-Path $repo 'plugin-data\manifest.json'
  if (-not (Test-Path -LiteralPath $mfPath -PathType Leaf)) {
    bad 'plugin-data/manifest.json 不存在'
  } else {
    $r = Read-JsonFile $mfPath
    if (-not $r.ok) { bad ("plugin-data/manifest.json 非法：" + $r.error) }
    else {
      $slots = @($r.data.slots)
      ok ("plugin-data manifest：" + $slots.Count + " 个槽")
      $short = 0
      foreach ($s in $slots) {
        if (-not $s.id) { continue }
        $d = Join-Path $repo ('plugin-data\' + [string]$s.id)
        $n = Count-Files $d
        $expect = 0
        if ($null -ne $s.files) { $expect = [int]$s.files }
        if ($n -ge 0 -and $n -lt $expect) { $short++; bad ("plugin-data 槽 " + $s.id + " 少文件：manifest " + $expect + "，实际 " + $n) }
      }
      if ($short -eq 0) { ok 'plugin-data 各槽文件数 >= manifest 登记' }
    }
  }
}

# 8. apply 落地检查报告
$landing = Join-Path $DshHome 'pull-landing-check.json'
if (-not (Test-Path -LiteralPath $landing -PathType Leaf)) {
  warn '未找到 pull-landing-check.json（可能还没跑过 pull）'
} else {
  $r = Read-JsonFile $landing
  if (-not $r.ok) { bad ("pull-landing-check.json 非法：" + $r.error) }
  else {
    $issues = @($r.data.issues)
    if ($r.data.ok -eq $false -or $issues.Count -gt 0) {
      bad ("落地检查未通过：issues=" + (($issues | Select-Object -First 8) -join ' | '))
    } else {
      ok '落地检查 ok=true、无 issues'
    }
    if ($r.data.verify) {
      $v = $r.data.verify
      if ([int]$v.missing -gt 0 -or [int]$v.diff -gt 0) { bad ("内容校验：missing=" + $v.missing + " diff=" + $v.diff) }
      else { ok ("内容校验：checked=" + $v.checked + " missing=0 diff=0") }
    }
  }
}

# 9. 本机运行时 mnemon 数据（AppRoot\mnemon）—— 0.4.34 坏转义直接在这里炸
if ($appRoot) {
  $liveRoot = Join-Path $appRoot 'mnemon'
  if (-not (Test-Path -LiteralPath $liveRoot -PathType Container)) {
    warn ("AppRoot 下无 mnemon：" + $liveRoot)
  } else {
    $liveJson = @(Get-TreeFiles $liveRoot @('.json') '(^|[\\/])trajectories[\\/]|(^|[\\/])cache[\\/]')
    $lb = 0
    foreach ($f in $liveJson) {
      $r = Read-JsonFile $f.full
      if (-not $r.ok) { $lb++; if ($script:Details.Count -lt 200) { bad ("本机 mnemon JSON 非法：" + $f.rel + " — " + $r.error) } }
    }
    if ($lb -eq 0) { ok ("本机 mnemon 关键 JSON 全部合法（" + $liveJson.Count + " 个，已排除 trajectories/cache）") }
    ok ("本机 mnemon 运行目录：" + $liveRoot)
  }
} else {
  warn '未定位到 AppRoot，跳过本机 mnemon 运行时检查（可传 -AppRoot）'
}

# 10. PS7-only 参数残留（0.4.33 修的 Split-Path -Extension）
$psDirs = @()
if ($repo) { $psDirs += (Join-Path $repo 'runtime') }
$psDirs += (Join-Path $DshHome 'profiles\desktop\node_modules\dsh-config-sync-plugin\runtime')
$psBad = 0
$seen = @{}
foreach ($pd in $psDirs) {
  foreach ($f in @(Get-TreeFiles $pd @('.ps1') '')) {
    if ($seen.ContainsKey($f.full)) { continue }
    $seen[$f.full] = $true
    try {
      $t = [IO.File]::ReadAllText($f.full, [Text.Encoding]::UTF8)
      if ($t -match 'Split-Path\s+.*-Extension') { $psBad++; bad ("PS7-only 参数残留：" + $f.full) }
    } catch { }
  }
}
if ($psBad -eq 0) { ok '无 Split-Path -Extension 残留（PS 5.1 兼容）' }

# ---------- 汇总 ----------
$verdict = if ($script:Failed -eq 0) { 'ALL_PASS' } else { 'FAIL' }
if ($Json) {
  [pscustomobject]@{
    passed   = $script:Passed
    failed   = $script:Failed
    warnings = $script:Warnings
    verdict  = $verdict
    meta     = $meta
    details  = @($script:Details)
  } | ConvertTo-Json -Depth 6
} else {
  Write-Host ''
  Write-Host ("=== 汇总：" + $script:Passed + " 通过 / " + $script:Failed + " 失败 / " + $script:Warnings + " 警告 ===") -ForegroundColor Cyan
  Write-Host ("DSH_HOME : " + $DshHome)
  Write-Host ("REPO     : " + $repo + "（" + $repoInfo.source + "）")
  Write-Host ("AppRoot  : " + $(if ($appRoot) { $appRoot } else { '未定位' }))
  Write-Host ("VERDICT  : " + $verdict) -ForegroundColor $(if ($verdict -eq 'ALL_PASS') { 'Green' } else { 'Red' })
}

if ($script:Failed -gt 0) { exit 1 }
exit 0
