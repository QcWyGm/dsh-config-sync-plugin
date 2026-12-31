# DSH 配置同步 —— apply.ps1 / capture.ps1 共用的常量与函数
#
# 为什么单独抽一个文件：
#   两个脚本原来各自复制了一份 Say/Ok/Warn/Die、路径段计算、工作区忽略规则、安装目录正则。
#   改一端忘另一端就会出现「capture 归一了、apply 没展开」这类只有跨机才暴露的错，
#   所以统一收在这里，两个脚本用 dot-source 引入（. "$PSScriptRoot\dsh-sync-common.ps1"）。
#
# 纪律：本文件被两个脚本共用，改完必须两端都跑一遍回归（capture → git status 应干净）。

$BS = [string][char]92
# git 的输出是 UTF-8，Windows PowerShell 5.1 默认按当前代码页（936）读管道，
# 中文 commit message 到日志里就成了「鎺掗槦」这种乱码。统一按 UTF-8 解。
try { [Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false) } catch { }
try { $OutputEncoding = New-Object System.Text.UTF8Encoding($false) } catch { }
$AppRootToken       = '{{APP_ROOT}}'
$WorkspaceHomeToken = '{{WORKSPACE_HOME}}'
# 只出现在会话头 cwd 归一里（<home>\im 这类不属于前两个 token 的路径），apply 端不需要展开
$DshHomeToken       = '{{DSH_HOME}}'

function Say($m)  { Write-Host $m }
function Ok($m)   { Write-Host "  [OK] $m" -ForegroundColor Green }
function Warn($m) { Write-Host "  [!]  $m"  -ForegroundColor Yellow }
function Die($m)  { Write-Host "  [X]  $m"  -ForegroundColor Red; exit 1 }

# ---------- 未同步文件清单（notices） ----------
# 为什么单独攒一份文件：capture / sync / apply 是不同进程，各自只能写日志，用户看不到
# 「哪些文件这次没同步」；post-exit 在进度窗口末尾要汇总它，面板（index.js / client.js）
# 要常驻显示它。所以统一落到 ~\.dsh\sync-notices.json，谁跑谁追加，收尾谁读谁用。
# kind：
#   too-large  超过单文件上限（capture 跳过 / push 前从索引剔除 / 历史里已存在）
#   skipped    被规则或占用跳过（不是失败，但用户该知道）
#   failed     写入失败、被远端拒绝等真失败
#   history    历史提交里已存在的超限文件（远端必然拒收，必须改写历史或换仓库）
#   plugin-missing  插件没装在本机（拉取只还原配置，不装依赖；装完要再拉一次）
#   context-state   billion-context 的压缩状态没跟着过来（该会话可能报上下文超长）
$script:SyncNoticeItems = New-Object 'System.Collections.ArrayList'
$script:SyncNoticeHome = $null
$script:SyncNoticeMode = ''
$script:SyncNoticeLoaded = $false

function Get-SyncNoticesPath([string]$dshHome) {
  $h = if ($dshHome) { $dshHome } else { Join-Path $env:USERPROFILE '.dsh' }
  return (Join-Path $h 'sync-notices.json')
}

function Read-SyncNotices([string]$dshHome) {
  try {
    $p = Get-SyncNoticesPath $dshHome
    if (-not (Test-Path -LiteralPath $p)) { return $null }
    return (Get-Content -LiteralPath $p -Raw -Encoding utf8 | ConvertFrom-Json)
  } catch { return $null }
}

function Save-SyncNotices {
  # 没有明确的 home 就不写：Get-SyncNoticesPath 会回落到 %USERPROFILE%\.dsh，
  # 于是一次「没有上下文」的调用就会把本机真实清单改掉（隔离测试/被 sync 调起的子进程都踩过）。
  if (-not $script:SyncNoticeHome) { return }
  try {
    $p = Get-SyncNoticesPath $script:SyncNoticeHome
    $dir = Split-Path -Parent $p
    if ($dir -and -not (Test-Path -LiteralPath $dir)) { New-Item -ItemType Directory -Path $dir -Force | Out-Null }
    # 0.5.03：新增 kind 必须同步加进这里，否则面板分项统计里永远看不到
    # （in-app-root / outside-roots / workspace-unavailable 是 0.5.02 新加的）
    $byKind = [ordered]@{}
    foreach ($k in @('too-large', 'history', 'skipped', 'failed', 'plugin-missing', 'context-state', 'landing', 'pruned', 'in-app-root', 'outside-roots', 'workspace-unavailable')) {
      $byKind[$k] = @($script:SyncNoticeItems | Where-Object { $_.kind -eq $k }).Count
    }
    $obj = [ordered]@{
      at     = [long]([DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds())
      mode   = $script:SyncNoticeMode
      total  = $script:SyncNoticeItems.Count
      byKind = $byKind
      items  = @($script:SyncNoticeItems)
    }
    [IO.File]::WriteAllText($p, ($obj | ConvertTo-Json -Depth 4), (New-Object Text.UTF8Encoding $false))
  } catch { }
}

# 被 sync 调起的子进程（capture / apply）带 -NoResetNotices：它们不能清空清单，
# 但**必须**建立 home/mode 上下文 —— 否则 Add-SyncNotice 会回落到 %USERPROFILE%\.dsh，
# 把本该写到 -DshHome 的条目写进别人家的清单里。
function Set-SyncNoticeContext([string]$dshHome, [string]$mode) {
  if (-not $dshHome) { return }
  $script:SyncNoticeHome = $dshHome
  if ($mode) { $script:SyncNoticeMode = $mode }
  $script:SyncNoticeLoaded = $true
}

# 每个动作开始时清空。被 sync 调起的子脚本（capture）要传 -NoResetNotices，
# 否则它一 Reset 就把父进程已经攒下的条目抹掉。
function Reset-SyncNotices([string]$dshHome, [string]$mode) {
  $script:SyncNoticeHome = $dshHome
  $script:SyncNoticeMode = $mode
  $script:SyncNoticeItems.Clear()
  $script:SyncNoticeLoaded = $true
  Save-SyncNotices
}

function Add-SyncNotice {
  param([string]$Kind = 'skipped', [string]$Path = '', [string]$Reason = '', [long]$Bytes = 0)
  if (-not $Path) { return }
  if (-not $script:SyncNoticeHome) { return }
  $T = Get-SyncToggles $script:SyncNoticeHome
  # 高级开关 notices.emitSkipped（默认开）：关闭时 skipped 类通知不落库。
  # 只拦 skipped，其它 Kind 一律照常记录；判定最前置，关闭时连磁盘合并都省掉。
  if ($Kind -eq 'skipped' -and -not (Test-SyncToggle $T 'notices.emitSkipped')) { return }
  $merge = Test-SyncToggle $T 'notices.crossProcessMerge'
  # 先吃进磁盘上别的进程已经写好的条目（capture 与 sync 是两个进程）
  # 0.4.27 只在第一次加载，之后每次 Save 全量覆盖 → push 与 pull 并发时互相抹清单。
  # 0.4.28：notices.crossProcessMerge（默认开）在每次写入前重新并一次磁盘内容。
  if ((-not $script:SyncNoticeLoaded) -or $merge) {
    $existing = Read-SyncNotices $script:SyncNoticeHome
    if ($existing -and $existing.items) {
      foreach ($it in @($existing.items)) {
        $ek = [string]$it.kind
        $ep = [string]$it.path
        if (-not $ep) { continue }
        $dup = $false
        foreach ($cur in $script:SyncNoticeItems) {
          if ($cur.kind -eq $ek -and $cur.path -eq $ep) { $dup = $true; break }
        }
        if (-not $dup) {
          [void]$script:SyncNoticeItems.Add([ordered]@{ kind = $ek; path = $ep; bytes = [long]$it.bytes; reason = [string]$it.reason })
        }
      }
    }
    $script:SyncNoticeLoaded = $true
  }
  foreach ($it in $script:SyncNoticeItems) {
    if ($it.kind -eq $Kind -and $it.path -eq $Path) {
      # 0.4.27：命中即 return，reason / bytes 永远停在第一条，后面更准确的说明进不来。
      # 0.4.28：同 key 覆盖成最新的非空值。
      if ($Reason -and $it.reason -ne $Reason) { $it.reason = $Reason }
      if ($Bytes -gt 0) { $it.bytes = $Bytes }
      Save-SyncNotices
      return
    }
  }
  [void]$script:SyncNoticeItems.Add([ordered]@{ kind = $Kind; path = $Path; bytes = $Bytes; reason = $Reason })
  Save-SyncNotices
}

# 给窗口/面板用的一行摘要：「2 个超过单文件上限、1 个被远端拒绝」
function Get-SyncNoticesSummary($notices) {
  if (-not $notices -or -not $notices.items -or @($notices.items).Count -eq 0) { return '' }
  $bk = $notices.byKind
  $T = Get-SyncToggles $script:SyncNoticeHome
  $parts = @()
  if ($bk.'too-large' -gt 0) { $parts += ("{0} 个超过单文件上限" -f $bk.'too-large') }
  if ($bk.history -gt 0) { $parts += ("{0} 个历史提交里的超限文件" -f $bk.history) }
  if ($bk.skipped -gt 0) { $parts += ("{0} 个被规则跳过" -f $bk.skipped) }
  if ($bk.failed -gt 0) { $parts += ("{0} 个写入/推送失败" -f $bk.failed) }
  if ($bk.'plugin-missing' -gt 0) { $parts += ("{0} 个插件没装" -f $bk.'plugin-missing') }
  if ($bk.'context-state' -gt 0) { $parts += ("{0} 个会话缺压缩状态" -f $bk.'context-state') }
  if ($bk.'invalid-json' -gt 0) { $parts += ("{0} 个损坏 JSON 已拦截" -f $bk.'invalid-json') }
  # 0.4.27 漏了 landing：摘要里看不到「落地检查没过」，只有点开面板才知道
  if ((Test-SyncToggle $T 'notices.summaryIncludeLanding') -and $bk.landing -gt 0) { $parts += ("{0} 个落地检查未通过" -f $bk.landing) }
  return ($parts -join '、')
}

# Windows PowerShell 5.1 的模块自动加载偶尔拿不到 Get-FileHash（PSModulePath 被别的版本目录污染时，
# 会先撞上一个装不进 5.1 的同名模块，之后这个 cmdlet 就"不存在"了，脚本直接 CommandNotFound 崩掉）。
# 同步链路全靠它判断"文件要不要覆盖"，所以缺了就补一个等价实现，不让一个 cmdlet 决定整条链路生死。
if (-not (Get-Command Get-FileHash -ErrorAction SilentlyContinue)) {
  function Get-FileHash {
    param(
      [Parameter(Mandatory = $true)][string]$LiteralPath,
      [ValidateSet('SHA256', 'SHA1', 'MD5')][string]$Algorithm = 'SHA256'
    )
    $algo = [System.Security.Cryptography.HashAlgorithm]::Create($Algorithm)
    $fs = [System.IO.File]::Open($LiteralPath, 'Open', 'Read', 'ReadWrite')
    try { $bytes = $algo.ComputeHash($fs) } finally { $fs.Dispose(); $algo.Dispose() }
    [pscustomobject]@{
      Algorithm = $Algorithm
      Hash      = (($bytes | ForEach-Object { $_.ToString('X2') }) -join '')
      Path      = $LiteralPath
    }
  }
}

# 默认工作区（<WorkspaceHome>\default-workspace）不参与同步。
# 原因：它的目录名由「本机 WorkspaceHome 绝对路径」编码而来，两台机器的 WorkspaceHome 天然不同，
# 同步过去只会在目标机器上留下一个"文件在、但 DSH 按自己的编码找不到"的目录（表现为该工作区历史为空）。
# 判据只看尾段：编码名一律以 "-default-workspace--" 收尾（含 CJK 转义段也不影响）。
function Test-DefaultWorkspaceDir([string]$dirName) {
  if (-not $dirName) { return $false }
  return ($dirName -like '*-default-workspace--')
}

# git 常常不在当前进程的 PATH 里（尤其是从客户端里起的命令行），按常见安装位置兜底。
# 以前 sync.ps1 / restore.ps1 / post-exit.ps1 各写一份，位置表还不一致（restore 那份写死 C:\Program Files
# 且不认 LOCALAPPDATA），合并到这里。返回 $null 表示没找到，由调用方决定报错还是降级。
# post-exit.ps1 例外：它要在仓库目录缺失时也能跑，所以自带一份最小实现（见该文件注释）。
function Get-GitExe {
  foreach ($p in @(
      (Join-Path $env:ProgramFiles 'Git\cmd\git.exe'),
      (Join-Path $env:LOCALAPPDATA 'Programs\Git\cmd\git.exe'),
      (Join-Path ${env:ProgramFiles(x86)} 'Git\cmd\git.exe')
    )) {
    if ($p -and (Test-Path -LiteralPath $p)) { return $p }
  }
  $c = Get-Command git.exe -ErrorAction SilentlyContinue
  if ($c) { return $c.Source }
  return $null
}

# 求 $full 相对 $base 的路径：按路径段数取尾巴，避免 8.3 短路径（ADMINI~1）或大小写差异导致 Substring 算错
function Get-RelPath([string]$base, [string]$full) {
  # Fast path: $full is under $base from the same enumeration (99.9%). Substring avoids two -split + Where-Object.
  if ($full.StartsWith($base, [StringComparison]::OrdinalIgnoreCase)) {
    $tail = $full.Substring($base.Length)
    if ($tail.Length -gt 0 -and ($tail[0] -eq '\' -or $tail[0] -eq '/')) {
      $rel = $tail.TrimStart('\','/')
      if ($rel) { return $rel }
    }
    return $null
  }
  # Fallback: base/full disagree on case or 8.3 short path (ADMINI~1). Count path segments instead.
  $b = @($base -split '\\' | Where-Object { $_ -ne '' })
  $f = @($full -split '\\' | Where-Object { $_ -ne '' })
  if ($f.Count -le $b.Count) { return $null }
  return ($f[$b.Count..($f.Count - 1)] -join '\')
}

# ---------- 长路径安全枚举（0.4.28，issue #3） ----------
#
# 真实故障（GitHub issue #3，插件 0.4.27）：sessions 下出现超长目录名时，
# `Get-ChildItem -LiteralPath $src -Recurse -File -Force` 抛「指定的路径或文件名太长」终止错误，
# 而 capture.ps1 是 ErrorActionPreference='Stop'，于是**整个 capture 中止**，这一轮 sync 判定失败、
# 一次都走不到 commit/push。面板只显示「推送失败（改动还在本地，下次再推）」，
# 从仓库侧看像"推不上去"，实际是抓取阶段就挂了。
#
# 两条防线：
#   ① 逐目录枚举（栈式），每个目录单独 try/catch —— 一个坏目录只丢它自己，
#      把「整轮失败」降级成「那个会话这轮不同步」，并记一条 notice。
#   ② 路径长度 ≥ 240 时给 `\\?\` 前缀（实测本机 PS 5.1 对 `\\?\` 的
#      EnumerateFiles / Copy-Item / Get-FileHash / [IO.FileInfo] 全部可用）。
#
# 为什么不一刀切改成 pwsh 7：本机与用户机器上都可能只有 5.1（issue 里那台两台都装了，
# 但 0.4.27 全程硬编码 powershell.exe）。pwsh 优先是**加分项**（见 Select-PowerShellExe），
# 不能当唯一依赖 —— 否则「没装 pwsh 的机器」这条修复等于没做。

# 路径超长时加 \\?\ 前缀；已经加过或不需要加的原样返回。
# 注意：\\?\ 只接受反斜杠绝对路径，UNC（\\server\share）要写成 \\?\UNC\server\share。
function Get-LongPathSafe([string]$path) {
  if (-not $path) { return $path }
  if ($path.StartsWith('\\?\')) { return $path }
  # 240 是保守阈值：Win32 的 260 上限要扣掉 8.3 名与结尾 \0 的余量，
  # 而单段目录名本身还受 248 限制，留 20 字符缓冲能覆盖绝大多数越界情形。
  if ($path.Length -lt 240) { return $path }
  if ($path.StartsWith('\\')) { return '\\?\UNC\' + $path.Substring(2) }
  if ($path.Length -ge 2 -and $path[1] -eq ':') { return '\\?\' + $path }
  return $path
}

# 去掉 \\?\ / \\?\UNC\ 前缀，还原成普通路径（写进 manifest、算相对路径前都要去）
function Get-LongPathPlain([string]$path) {
  if (-not $path) { return $path }
  if ($path.StartsWith('\\?\UNC\')) { return '\\' + $path.Substring(8) }
  if ($path.StartsWith('\\?\')) { return $path.Substring(4) }
  return $path
}

# 本轮枚举里被跳过的目录（供 Add-SyncNotice 汇总；脚本级，由 Reset-SyncLongPathSkips 清空）
$script:SyncLongPathSkips = New-Object System.Collections.ArrayList

function Reset-SyncLongPathSkips {
  if ($null -eq $script:SyncLongPathSkips) { $script:SyncLongPathSkips = New-Object System.Collections.ArrayList }
  $script:SyncLongPathSkips.Clear()
}

function Get-SyncLongPathSkips { return @($script:SyncLongPathSkips) }

# 把本轮跳过的目录写成 skipped notice：面板/窗口小结里能看见，而不是静默丢内容。
# $Label 是给人看的分组名（'会话'、'工作区资料' …），$DshHome 为空时只打 Warn 不落 notice。
function Write-SyncLongPathSkips([string]$DshHome, [string]$Label) {
  $items = @($script:SyncLongPathSkips)
  if ($items.Count -eq 0) { return }
  foreach ($it in $items) {
    Warn ('  路径过长，本轮跳过（{0}）：{1}（{2}）' -f $Label, [string]$it.Path, [string]$it.Reason)
    if ($DshHome) {
      Add-SyncNotice -Kind 'skipped' -Path ([string]$it.Path) -Reason ('路径超过 Windows 260 字符上限，本轮没同步：' + [string]$it.Reason + '。改用 pwsh 7 运行可避免（见 README「长路径」一节）。')
    }
  }
}

<#
  .SYNOPSIS
  逐目录栈式枚举文件，单目录失败只跳过该目录（长路径 / 权限 / 占用都不再打死整轮）。
  .DESCRIPTION
  返回 FileInfo 列表（FullName 可能带 \\?\ 前缀，用 Get-LongPathPlain 还原）。
  与 Get-ChildItem -Recurse 的差异只有一点：坏目录降级为「跳过 + 记录」，不抛终止错误。
  -MaxDepth 0 表示不限；-SkipReparse 默认跳过 junction/符号链接（跟着链走会抓走外部文件）。
#>
function Get-TreeFiles {
  param(
    [string]$Root,
    [int]$MaxDepth = 0,
    [switch]$SkipReparse,
    [string]$Label = '',
    [switch]$Quiet
  )
  $out = New-Object System.Collections.ArrayList
  if (-not $Root) { return @() }
  if (-not (Test-Path -LiteralPath $Root)) { return @() }
  $stack = New-Object System.Collections.Stack
  $stack.Push(@{ Path = $Root; Depth = 0 })
  while ($stack.Count -gt 0) {
    $cur = $stack.Pop()
    $dir = [string]$cur.Path
    $depth = [int]$cur.Depth
    $probe = Get-LongPathSafe $dir
    try {
      $subDirs = @([IO.Directory]::EnumerateDirectories($probe))
    } catch {
      # 连目录都列不出来：记一条跳过，继续下一目录（绝不向上抛）
      [void]$script:SyncLongPathSkips.Add([ordered]@{ Path = (Get-LongPathPlain $dir); Reason = ('枚举目录失败：' + $_.Exception.Message) })
      if (-not $Quiet) { Warn ('  跳过目录（枚举失败）：{0} — {1}' -f $dir, $_.Exception.Message) }
      continue
    }
    try {
      foreach ($f in @([IO.Directory]::EnumerateFiles($probe))) {
        try {
          $fi = [IO.FileInfo]::new($f)
          [void]$out.Add([pscustomobject]@{
            FullName = (Get-LongPathPlain $fi.FullName)
            Name     = $fi.Name
            Length   = [long]$fi.Length
            LastWriteTimeUtc = $fi.LastWriteTimeUtc
            Extension = $fi.Extension
          })
        } catch {
          # 单个文件读不到属性（正在被写 / 名字非法）：跳过它，不影响其它文件
          [void]$script:SyncLongPathSkips.Add([ordered]@{ Path = (Get-LongPathPlain $f); Reason = ('读取文件属性失败：' + $_.Exception.Message) })
        }
      }
    } catch {
      [void]$script:SyncLongPathSkips.Add([ordered]@{ Path = (Get-LongPathPlain $dir); Reason = ('枚举文件失败：' + $_.Exception.Message) })
    }
    if ($MaxDepth -gt 0 -and $depth -ge $MaxDepth) { continue }
    foreach ($d in $subDirs) {
      if ($SkipReparse) {
        try {
          $attr = [IO.File]::GetAttributes((Get-LongPathSafe $d))
          if ($attr -band [IO.FileAttributes]::ReparsePoint) { continue }
        } catch { continue }
      }
      $stack.Push(@{ Path = (Get-LongPathPlain $d); Depth = ($depth + 1) })
    }
  }
  return @($out)
}

# 只要顶层子目录名（等价 Get-ChildItem -Directory，但坏目录不抛错）
function Get-TreeDirs {
  param([string]$Root, [switch]$Quiet)
  $out = New-Object System.Collections.ArrayList
  if (-not $Root -or -not (Test-Path -LiteralPath $Root)) { return @() }
  try {
    foreach ($d in @([IO.Directory]::EnumerateDirectories((Get-LongPathSafe $Root)))) {
      $plain = Get-LongPathPlain $d
      [void]$out.Add([pscustomobject]@{ FullName = $plain; Name = ([IO.Path]::GetFileName($plain)) })
    }
  } catch {
    [void]$script:SyncLongPathSkips.Add([ordered]@{ Path = $Root; Reason = ('枚举子目录失败：' + $_.Exception.Message) })
    if (-not $Quiet) { Warn ('  跳过目录（枚举失败）：{0} — {1}' -f $Root, $_.Exception.Message) }
  }
  return @($out)
}

# 复制单文件，源/目标任一侧超长时自动加 \\?\ 前缀（Copy-Item 实测支持带前缀的 -LiteralPath）。
# 0.4.108：Defender 拦截降级下沉到公共层（唯一判据仍是 dsh-bundle.ps1 的 Test-BundleDefenderBlock，
# 唯一跳过台账仍是 Add-BundleApplySkip）；独立点源 common 时用 Get-Command 保护，不依赖 bundle 脚本。
function Copy-FileSafe([string]$src, [string]$dst, [switch]$BackupRole) {
  $err = $null
  try {
    Copy-Item -LiteralPath (Get-LongPathSafe $src) -Destination (Get-LongPathSafe $dst) -Force -ErrorAction Stop
  } catch {
    $err = $_
    $defenderCmd = Get-Command -Name Test-BundleDefenderBlock -ErrorAction SilentlyContinue
    $blocked = $false
    if ($defenderCmd) { try { $blocked = [bool](Test-BundleDefenderBlock $err) } catch { $blocked = $false } }
    if (-not $blocked) { throw }
    $rel = [string]$src
    $why = [string]$err.Exception.Message
    $skipCmd = Get-Command -Name Add-BundleApplySkip -ErrorAction SilentlyContinue
    if (-not $BackupRole -and $skipCmd) {
      # 正常落地角色：统一写 $script:BundleApplySkipped 与 Add-SyncNotice -Kind 'skipped'（内部自带去重）
      Add-BundleApplySkip $rel ([string]$dst) $why ([string]$dst)
      return
    }
    # 备份角色或 bundle 脚本未加载：只告警 + notice，不写 BundleApplySkipped 门禁项
    # 0.5.03：措辞要跟真实原因走。原先这里（以及 bundle 的 Add-BundleApplySkip）一律写
    # 「Windows Defender 拦截」，但能走到这里的原因也可能是目标被别的进程占用、路径被文件占住等，
    # 用户按提示去加排除项是白费功夫。只在判据确实认为像 Defender 时才这么说。
    $looksDefender = $blocked
    $head = if ($looksDefender) { '疑似 Windows Defender 拦截单个文件' } else { '单个文件写入失败' }
    $msg = $head + '，已跳过并继续：' + $rel + '（' + $why + '）'
    if (Get-Command Warn -ErrorAction SilentlyContinue) { Warn $msg } else { Write-Host ('  [!]  ' + $msg) -ForegroundColor Yellow }
    if (Get-Command Add-SyncNotice -ErrorAction SilentlyContinue) {
      Add-SyncNotice -Kind 'skipped' -Path $rel -Reason ($head + '，文件未落地：' + $why)
    }
    return
  }
}

# 把 $srcDir 的内容合并进 $dstDir：目标已存在同名子目录时不能再用 Copy-Item -Recurse（会套娃成 x\x）
function CopyMerge($srcDir, $dstDir) {
  if (-not (Test-Path -LiteralPath $dstDir)) { New-Item -ItemType Directory -Path $dstDir -Force | Out-Null }
  Get-ChildItem -LiteralPath $srcDir -Force | ForEach-Object {
    $d = Join-Path $dstDir $_.Name
    if ($_.PSIsContainer) { CopyMerge $_.FullName $d }
    else { Copy-FileSafe $_.FullName $d }
  }
}

# ---------- 工作区资料：忽略清单 ----------
$wsSkipDirs  = @('.git','node_modules','sessions','attachments','logs','_tmp','staging','.dsh','.agent-teams','models')
$wsSkipFiles = @('Thumbs.db','desktop.ini','.DS_Store')
$wsSkipExt   = @('.bak','.tmp','.log','.whl','.safetensors','.ckpt')
# 单文件上限：Gitee 免费版单文件 100MB、仓库总量 1GB。超过一律不进仓库——
# 真实事故：默认工作区的 img-gen\models 里 sd_xl_base_1.0.safetensors(6.6GB) + 三个 torch*.whl(各 2.3GB)
# 共 13.8GB 被同步进仓库，既拖垮每次同步、又把云端配额顶爆（push 被 pre-receive 拒绝）。
# 这类大文件本来就该留在本机（原件在工作区目录里不动），同步只搬配置/资料。
$wsMaxFileBytes = 100MB

function Test-WorkspaceIgnored([string]$rel) {
  # 只按「目录段」判忽略，最后一段是文件名不算目录（否则一个恰好叫 logs 的文件会被误跳过）
  $parts = @($rel.Replace($BS,'/') -split '/' | Where-Object { $_ -ne '' })
  # 0.4.01：项目级技能在工作区的 .dsh\skills\ 下，而 .dsh 整个被 wsSkipDirs 排除，
  # 导致项目技能永远不同步。这里给「.dsh/skills/」开定向例外：只有恰好位于
  # .dsh\skills\ 之下的内容放行，其余 .dsh 内容（会话缓存/token/配置）仍照旧跳过。
  $isProjectSkill = ($parts.Count -ge 3 -and $parts[0] -eq '.dsh' -and $parts[1] -eq 'skills')
  $dirParts = if ($parts.Count -gt 1) { @($parts[0..($parts.Count-2)]) } else { @() }
  foreach ($seg in $dirParts) {
    if ($isProjectSkill -and ($seg -eq '.dsh' -or $seg -eq 'skills')) { continue }
    if ($wsSkipDirs -contains $seg) { return $true }
    # 0.4.111：bundle 展开/同步临时目录只按目录段跳过，防止 capture 把残留当成工作区内容抓取；
    # 仅匹配目录段（$dirParts），恰好同名的文件不受影响。
    if ($seg -like '.bundle-expand-*' -or $seg -like '.dsh-sync-tmp-*') { return $true }
  }
  $leaf = if ($parts.Count -gt 0) { $parts[$parts.Count-1] } else { '' }
  if ($wsSkipFiles -contains $leaf) { return $true }
  if ($wsSkipExt -contains ([IO.Path]::GetExtension($leaf).ToLower())) { return $true }
  if ($leaf -like '*.bak-*') { return $true }
  return $false
}

function Remove-SyncTrackedWithBackup([string]$target, [string]$backupRoot, [string]$reason) {
  # 统一删除前留底：文件直接复制，目录逐文件复制（保留 $backupRoot 下的相对结构），再删。
  # 调用方负责算 backupRoot（含 stamp / slot 等层次），并在调用前判镜像开关/规则保护。
  if (-not $target -or -not (Test-Path -LiteralPath $target)) { return 0 }
  $n = 0
  $isDir = (Get-Item -LiteralPath $target -Force).PSIsContainer
  if ($isDir) {
    $files = @(Get-TreeFiles -Root $target -Quiet)
    foreach ($fi in $files) {
      $rel = Get-RelPath $target $fi.FullName
      if (-not $rel) { continue }
      $bk = Join-Path $backupRoot $rel
      $bkDir = Split-Path -Parent $bk
      if ($bkDir -and -not (Test-Path -LiteralPath $bkDir)) { New-Item -ItemType Directory -Path $bkDir -Force | Out-Null }
      Copy-FileSafe $fi.FullName $bk -BackupRole
      Add-SyncNotice -Kind 'pruned' -Path $fi.FullName -Reason $reason
      $n++
    }
    Remove-Item -LiteralPath (Get-LongPathSafe $target) -Recurse -Force
  } else {
    if (-not (Test-Path -LiteralPath $backupRoot)) { New-Item -ItemType Directory -Path $backupRoot -Force | Out-Null }
    Copy-FileSafe $target (Join-Path $backupRoot (Split-Path -Leaf $target)) -BackupRole
    Add-SyncNotice -Kind 'pruned' -Path $target -Reason $reason
    Remove-Item -LiteralPath (Get-LongPathSafe $target) -Force
    $n = 1
  }
  return $n
}

# ---------- 客户端安装目录 ----------
# 仓库里凡是「客户端安装目录」的绝对路径，一律存成 {{APP_ROOT}}/ 前缀；
# apply 时展开成本机路径，capture 时归一成占位符。
#
# 关键修复（2026-11-10）：旧版正则把目录名写死成 DeepSeekHarness，
# 客户端装在 D:\DSH 时占位符机制整体失效（本机路径原样入库 → 另一台 lock 与 package.json 对不上 → install 半装 → 启动崩）。
# 现在按「本机 -AppRoot 的实际末级目录名」生成正则：DSH、DeepSeekHarness、任意目录名都能命中。
function Get-AppRootLeaf([string]$appRoot) {
  $leaf = Split-Path -Leaf ($appRoot.TrimEnd('\', '/'))
  if ([string]::IsNullOrWhiteSpace($leaf)) { $leaf = 'DeepSeekHarness' }
  return $leaf
}

function Get-AppRootPattern([string]$appRoot) {
  $leaf = Get-AppRootLeaf $appRoot
  # 匹配 [盘符]:[\...\]<末级目录名>，含 JSON 双反斜杠写法；不匹配 <名字>-xxx 这类更长的目录
  # 关键修正：排除反斜杠边界，避免吞掉 JSON 里的 \"
  # (?<![A-Za-z0-9_\]) 排除前置反斜杠；(?![\w-\]) 排除后置反斜杠
  # [^\s"',;()\[\]\\] 排除路径字符类里的反斜杠
  return ('(?i)(?<![A-Za-z0-9_\\])[A-Z]:[\\/]+(?:[^\s"''`,;()\[\]\\]*[\\/]+)?' + [regex]::Escape($leaf) + '(?![\w-\\])(?:[\\/]+)?')
}

function Get-AppRootFwd([string]$appRoot) {
  return ($appRoot -replace '\\', '/').TrimEnd('/')
}

# 字面 {{TOKEN}} 保护：只保护后面不跟路径分隔符的 token（文档里引用的 "{{DSH_HOME}}"），
# {{APP_ROOT}}/x 这类真正的路径占位符仍照常展开。用哨兵先占位，替换完再还原。
$LiteralTokenPattern = '\{\{(APP_ROOT|DSH_HOME|WORKSPACE_HOME)\}\}(?!\s*(\\|/))'
$script:LiteralTokenBackup = @()
function Protect-LiteralTokens([string]$text) {
  if (-not $text) { return $text }
  $script:LiteralTokenBackup = @()
  return [regex]::Replace($text, $LiteralTokenPattern, {
    param($m)
    $i = $script:LiteralTokenBackup.Count
    $script:LiteralTokenBackup += $m.Value
    return ('__DSH_LITERAL_TOKEN_{0}__' -f $i)
  })
}
function Restore-LiteralTokens([string]$text) {
  if (-not $text) { return $text }
  for ($i = $script:LiteralTokenBackup.Count - 1; $i -ge 0; $i--) {
    $text = $text.Replace(('__DSH_LITERAL_TOKEN_{0}__' -f $i), $script:LiteralTokenBackup[$i])
  }
  return $text
}

# 把文本里「本机安装目录」的各种写法整体替换成 $replacement。
# 先做字面替换（覆盖任意目录名、任意盘符，这是主路径），再用正则兜底别的机器残留的同名目录。
function Convert-AppRootText([string]$text, [string]$appRoot, [string]$replacement) {
  $fwd   = Get-AppRootFwd $appRoot
  $plain = $appRoot.TrimEnd('\', '/')
  $text = $text.Replace($plain, $replacement)
  $text = $text.Replace($fwd,   $replacement)
  # JSON 里的双反斜杠写法：D:\\DeepSeekHarness。
  # 0.4.29 修复：旧代码用 ($plain -replace '\\','\\\\') 想把单反斜杠变双反斜杠，
  # 但 .NET Regex.Replace 的 replacement 段里反斜杠不是转义字符 → 每个 '\' 变成 4 个，
  # 长路径（多段目录）永远匹配不上，A 机真实路径原样留在仓库 → B 机展开不了。
  # 改用字面 .Replace，确保 "C:\\Users\\...\\appA" 这种 JSON 路径能 token 化。
  $dblPlain = $plain.Replace('\', '\\')
  $text = $text.Replace($dblPlain, $replacement)
  # 兜底：别的机器残留的同名目录（任意盘符）
  $pattern = Get-AppRootPattern $appRoot
  return [regex]::Replace($text, $pattern, ($replacement + '/'))
}

# ---------- 文本读写（保 BOM） ----------
# 0.4.107：魔数 + NUL + 严格 UTF-8 三连判据。还原侧展开占位符前必须先过这一关，
# 否则无扩展名的 content-addressable 二进制文件会经宽松 UTF8.GetString 变成 U+FFFD 并回写损坏。
function Test-SyncBinaryBytes([byte[]]$bytes) {
  if ($null -eq $bytes -or $bytes.Length -eq 0) { return $false }
  if ([Array]::IndexOf($bytes, [byte]0, 0, [Math]::Min($bytes.Length, 65536)) -ge 0) { return $true }
  $magic = @(
    @(0x89,0x50,0x4E,0x47), @(0xFF,0xD8), @(0x47,0x49,0x46,0x38),
    @(0x50,0x4B,0x03,0x04), @(0x28,0xB5,0x2F,0xFD), @(0x25,0x50,0x44,0x46),
    @(0x7F,0x45,0x4C,0x46), @(0x1F,0x8B), @(0x4D,0x5A)
  )
  foreach ($m in $magic) {
    if ($bytes.Length -lt $m.Length) { continue }
    $hit = $true
    for ($i = 0; $i -lt $m.Length; $i++) { if ($bytes[$i] -ne [byte]$m[$i]) { $hit = $false; break } }
    if ($hit) { return $true }
  }
  try {
    $strictUtf8 = New-Object System.Text.UTF8Encoding -ArgumentList $false, $true
    [void]$strictUtf8.GetString($bytes)
  } catch [System.Text.DecoderFallbackException] { return $true }
  return $false
}

function Read-TextPreserveBom([string]$path) {
  $bytes = [IO.File]::ReadAllBytes($path)
  # 0.4.107：严格 UTF-8 解码；非法字节序列直接抛错，绝不静默替换为 U+FFFD 后回写。
  $strictUtf8 = New-Object System.Text.UTF8Encoding -ArgumentList $false, $true
  $text = $strictUtf8.GetString($bytes)
  if ($text.Length -gt 0 -and $text[0] -eq [char]0xFEFF) { $text = $text.Substring(1) }
  return $text
}

function Write-TextPreserveBom([string]$path, [string]$text) {
  $hasBom = $false
  if (Test-Path -LiteralPath $path) {
    $b = [IO.File]::ReadAllBytes($path)
    $hasBom = ($b.Length -ge 3 -and $b[0] -eq 0xEF -and $b[1] -eq 0xBB -and $b[2] -eq 0xBF)
  }
  [IO.File]::WriteAllText($path, $text, (New-Object Text.UTF8Encoding($hasBom, $false)))
}

# ---------- JSON 可解析性校验（0.4.57） ----------
# mnemon 台账（ledger.json 等）由插件自写，技能正文里未转义的引号/反斜杠会让整份 JSON 损坏，
# 旧版 capture/apply 不校验就复制，坏文件随同步跨机扩散，对端技能管理页报
# "Skills Source file is unreadable ... Expected ',' or '}' after property value"。
# 这里只做解析校验、返回结构化结果，不自动改内容（损坏 JSON 无法可靠修复，恢复走备份/git 历史）。
# 返回：Ok / Error / Position / Line / Column（位置解析兼容 PS7 与 PS5.1 报错文案）。
function Test-JsonFileParseable {
  param(
    [Parameter(Mandatory = $true)][string]$Path,
    [switch]$AllowEmpty
  )
  $res = [pscustomobject]@{ Ok = $false; Error = ''; Position = -1; Line = -1; Column = -1 }
  if (-not (Test-Path -LiteralPath $Path)) { $res.Error = 'file-not-found'; return $res }
  try {
    $text = Read-TextPreserveBom $Path
  } catch {
    $res.Error = 'read-failed: ' + $_.Exception.Message
    return $res
  }
  if ([string]::IsNullOrWhiteSpace($text)) {
    if ($AllowEmpty) { $res.Ok = $true; return $res }
    $res.Error = 'empty-file'
    return $res
  }
  try {
    [void]($text | ConvertFrom-Json -ErrorAction Stop)
    $res.Ok = $true
    return $res
  } catch {
    $msg = [string]$_.Exception.Message
    $res.Error = $msg
    if ($msg -match 'position\s+(\d+)') { $res.Position = [int]$Matches[1] }
    if ($msg -match 'line\s+(\d+)\s+column\s+(\d+)') {
      $res.Line = [int]$Matches[1]; $res.Column = [int]$Matches[2]
    } elseif ($msg -match 'line\s+(\d+)') {
      $res.Line = [int]$Matches[1]
    }
    return $res
  }
}

# 仅对 mnemon 下的 .json 做校验（.jsonc 带注释、mnemon 实际不使用，避免误判）。
function Test-MnemonJsonRel([string]$Rel) {
  return ($Rel -like '*.json')
}

# ---------- 宿主版本 ----------
# 真正的 app 版本在 <AppRoot>\resources\app\package.json 的 version；
# <AppRoot>\version 里是 Electron 版本（44.7.0 这种），拿它当版本依据会误判「两端已对齐」。
#
# 两种客户端构建都要认：
#   解包版 → <AppRoot>\resources\app\package.json
#   打包版 → <AppRoot>\resources\app.asar（里面仍有 dsh\package.json，版本与本机 app 版一致）
# 只认前者时，打包版机器会「读不到版本」→ 跳过校验，bundle 探路也全落空。
function Get-AsarEntryText([string]$asar, [string]$entryPath) {
  # entryPath 用 '/' 分段，例如 'dsh/package.json'；读不到返回 $null。
  # asar 结构：16 字节头（偏移 4 = header 长度，偏移 12 = JSON 长度，数据从 8+headerSize 起算）。
  #
  # 这里**不整体 JSON.parse**：asar 头部有 5.7MB，而 PowerShell 5.1 的 ConvertFrom-Json
  # （JavaScriptSerializer）默认上限 2MB，直接解析必然抛 "length of the string exceeds"。
  # 改为在头部文本里定位锚点 '"dsh":{"files":{' 后的第一个 '"package.json":{'，
  # 从它紧邻的 "size"/"offset" 取值，再把那一段小文件读出来（小文件解析没有上限问题）。
  if (-not (Test-Path -LiteralPath $asar)) { return $null }
  if ($entryPath -notmatch '^(.+)/([^/]+)$') { return $null }
  $parent = $Matches[1]
  $leaf = $Matches[2]
  $fs = $null
  try {
    $fs = [IO.File]::Open($asar, [IO.FileMode]::Open, [IO.FileAccess]::Read, [IO.FileShare]::ReadWrite)
    $head = New-Object byte[] 16
    if ($fs.Read($head, 0, 16) -ne 16) { return $null }
    $headerSize = [int64][BitConverter]::ToUInt32($head, 4)
    $jsonLen = [int][BitConverter]::ToUInt32($head, 12)
    if ($jsonLen -lt 2 -or $jsonLen -gt 200MB) { return $null }
    $jsonBytes = New-Object byte[] $jsonLen
    $read = 0
    while ($read -lt $jsonLen) {
      $n = $fs.Read($jsonBytes, $read, $jsonLen - $read)
      if ($n -le 0) { return $null }
      $read += $n
    }
    $text = [Text.Encoding]::UTF8.GetString($jsonBytes)
    $anchor = '"' + $parent + '":{"files":{'
    $ai = $text.IndexOf($anchor)
    if ($ai -lt 0) { return $null }
    $ei = $text.IndexOf('"' + $leaf + '":{', $ai)
    if ($ei -lt 0) { return $null }
    $chunk = $text.Substring($ei, [Math]::Min(400, $text.Length - $ei))
    $m = [regex]::Match($chunk, '"size":(\d+),"offset":"?(\d+)"?')
    if (-not $m.Success) { return $null }
    $size = [int64]$m.Groups[1].Value
    $off = [int64]$m.Groups[2].Value
    if ($size -le 0 -or $size -gt 8MB) { return $null }
    $fs.Position = [int64](8 + $headerSize) + $off
    $bytes = New-Object byte[] $size
    $read = 0
    while ($read -lt $size) {
      $n = $fs.Read($bytes, $read, $size - $read)
      if ($n -le 0) { return $null }
      $read += $n
    }
    return [Text.Encoding]::UTF8.GetString($bytes)
  } catch { return $null } finally { if ($fs) { $fs.Dispose() } }
}

function Get-HostAppVersion([string]$appRoot) {
  $p = Join-Path $appRoot 'resources\app\package.json'
  if (Test-Path -LiteralPath $p) {
    try { return [string](Get-Content -LiteralPath $p -Raw -Encoding utf8 | ConvertFrom-Json).version } catch { }
  }
  $asar = Join-Path $appRoot 'resources\app.asar'
  if (Test-Path -LiteralPath $asar) {
    $text = Get-AsarEntryText $asar 'dsh/package.json'
    if ($text) {
      try { return [string]($text | ConvertFrom-Json).version } catch { }
    }
  }
  return $null
}

# 宿主自带 bundle 的落点：解包版在 resources\app\dsh\node_modules，打包版在 app.asar.unpacked\dsh\node_modules。
function Get-HostDshNodeModules([string]$appRoot) {
  return @(
    (Join-Path $appRoot 'resources\app\dsh\node_modules'),
    (Join-Path $appRoot 'resources\app.asar.unpacked\dsh\node_modules')
  )
}

function Get-HostNodeExe([string]$appRoot) {
  $p = Join-Path $appRoot 'resources\runtime\primary-runtime\dependencies\node\bin\node.exe'
  if (Test-Path -LiteralPath $p) { return $p }
  # 后台自动同步是从客户端进程拉起来的，PATH 里往往**没有** node（用户交互终端里才有）。
  # 只认 PATH 会让「会话头部 cwd 修正」在无人值守时静默跳过，拉取后会话全部变成
  # 带 {{APP_ROOT}} 占位符的文件，DSH 一个都不登记 —— 用户看到的就是「工作区还在、会话没了」。
  # 所以这里把常见安装位置也探一遍。
  $guesses = @()
  foreach ($base in @($env:ProgramFiles, ${env:ProgramFiles(x86)}, $env:LOCALAPPDATA)) {
    if (-not $base) { continue }
    $guesses += (Join-Path $base 'nodejs\node.exe')
    $guesses += (Join-Path $base 'Programs\nodejs\node.exe')
    $guesses += (Join-Path $base 'Volta\bin\node.exe')
    $guesses += (Join-Path $base 'fnm\node.exe')
  }
  foreach ($g in $guesses) {
    if (Test-Path -LiteralPath $g) { return $g }
  }
  try {
    $c = Get-Command node -ErrorAction Stop
    if ($c -and $c.Source) { return $c.Source }
  } catch { }
  return $null
}

# 能跑 Node 脚本的「执行器」：优先真 Node；没有的话用客户端自带的 Electron
# （ELECTRON_RUN_AS_NODE=1 时它就是 node，自带 zstd，版本通常比用户装的还新）。
# 用户机器上经常根本没装独立 Node —— 只认 node.exe 会让会话头部永远修不了。
function Get-HostNodeRunner([string]$appRoot) {
  $node = Get-HostNodeExe $appRoot
  if ($node) { return @{ Exe = $node; Electron = $false } }
  if (-not (Test-Path -LiteralPath $appRoot)) { return $null }
  $exes = @(Get-ChildItem -LiteralPath $appRoot -Filter '*.exe' -File -ErrorAction SilentlyContinue |
            Where-Object { $_.Name -notmatch 'Uninstall' })
  $hostExe = $exes | Where-Object { $_.Name -match 'DeepSeek Harness' } | Select-Object -First 1
  if (-not $hostExe) { $hostExe = $exes | Select-Object -First 1 }
  if ($hostExe) { return @{ Exe = $hostExe.FullName; Electron = $true } }
  return $null
}

$script:AsarBundleNameCache = @{}
# 打包版客户端把宿主 bundle 整个塞在 app.asar 里（dsh/node_modules/<pkg>），磁盘上**没有**对应目录。
# 只按路径判断会让 asar 版机器把 20 多个自带 bundle 全误报成「找不到」，进而误删实验性 bundle。
# 这里交给客户端自带 node 读 asar 头，列出包内 node_modules 下的包名（两级，够 @scope/name）。
function Get-AsarBundleNames([string]$appRoot) {
  $asar = Join-Path $appRoot 'resources\app.asar'
  if (-not (Test-Path -LiteralPath $asar)) { return $null }
  $node = Get-HostNodeExe $appRoot
  if (-not $node) { return $null }
  if ($script:AsarBundleNameCache.ContainsKey($asar)) { return $script:AsarBundleNameCache[$asar] }
  $js = @'
const fs=require('fs');
const a=process.argv[2];
const fd=fs.openSync(a,'r');const h=Buffer.alloc(16);fs.readSync(fd,h,0,16,0);
const jl=h.readUInt32LE(12);const b=Buffer.alloc(jl);fs.readSync(fd,b,0,jl,16);fs.closeSync(fd);
const t=JSON.parse(b.toString('utf8'));
const nm=(t.files&&t.files.dsh&&t.files.dsh.files&&t.files.dsh.files.node_modules)||(t.files&&t.files.node_modules);
const out=[];
(function walk(node,prefix,depth){
  if(!node||!node.files||depth>2) return;
  for(const [k,v] of Object.entries(node.files)){
    const name=prefix?prefix+'/'+k:k;
    if(v&&v.files){ out.push(name); walk(v,name,depth+1); }
  }
})(nm,'',1);
process.stdout.write(JSON.stringify(out));
'@
  $tmp = Join-Path $env:TEMP ('asar-names-' + [Guid]::NewGuid().ToString('N') + '.cjs')
  try {
    [IO.File]::WriteAllText($tmp, $js, (New-Object Text.UTF8Encoding($false)))
    $raw = (& $node $tmp $asar 2>$null | Out-String)
    $names = @($raw.Trim() | ConvertFrom-Json)
    $script:AsarBundleNameCache[$asar] = $names
    return $names
  } catch {
    $script:AsarBundleNameCache[$asar] = $null
    return $null
  } finally {
    if (Test-Path -LiteralPath $tmp) { Remove-Item -LiteralPath $tmp -Force -ErrorAction SilentlyContinue }
  }
}

# 判断 bundle 是否存在于宿主（路径 or asar 包内）。判不了返回 $true（宁可放过，也别误删）。
function Test-HostBundle([string]$appRoot, [string]$bundle) {
  $rel = ($bundle -replace '/', '\')
  foreach ($m in (Get-HostDshNodeModules $appRoot)) {
    if (Test-Path -LiteralPath (Join-Path $m ($rel + '\package.json'))) { return $true }
  }
  $names = Get-AsarBundleNames $appRoot
  if ($null -eq $names) { return $true }
  return ($names -contains $bundle)
}

function Get-HostElectronVersion([string]$appRoot) {
  $p = Join-Path $appRoot 'version'
  if (-not (Test-Path -LiteralPath $p)) { return $null }
  return (Read-TextPreserveBom $p).Trim()
}

<#
  semver 比较（0.4.19 新增，供 capture 契约单向采纳 / sync 契约生成共用）：
  返回 1 = a 更新，-1 = b 更新，0 = 相等。b 更新但解析失败时返回 0（当作「无法比较」），
  调用方对 0 一律按「保持现状」处理，保证旧机器永远拉不低契约。
  支持数字段 + 预发布段（0.2.2-rc.5 > 0.2.2-rc.2 > 0.2.2）；不含构建段（+build 忽略）。
#>
function Compare-Semver([string]$a, [string]$b) {
  $a = ('' + $a).Trim(); $b = ('' + $b).Trim()
  if ($a -ceq $b) { return 0 }
  $parse = {
    param([string]$v)
    if ($v -notmatch '^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.\-]+))?$') { return $null }
    $pre = $null
    if ($Matches[4]) { $pre = $Matches[4] -split '\.' }
    return [pscustomobject]@{
      Major = [long]$Matches[1]; Minor = [long]$Matches[2]; Patch = [long]$Matches[3]; Pre = $pre
    }
  }
  $pa = & $parse $a
  $pb = & $parse $b
  if (-not $pa -or -not $pb) { return 0 }
  foreach ($f in @('Major', 'Minor', 'Patch')) {
    if ($pa.$f -gt $pb.$f) { return 1 }
    if ($pa.$f -lt $pb.$f) { return -1 }
  }
  # 主版本段相等：无预发布 > 有预发布（semver 规则 11）
  if (-not $pa.Pre -and -not $pb.Pre) { return 0 }
  if (-not $pa.Pre) { return 1 }
  if (-not $pb.Pre) { return -1 }
  $n = [Math]::Min($pa.Pre.Count, $pb.Pre.Count)
  for ($i = 0; $i -lt $n; $i++) {
    $x = $pa.Pre[$i]; $y = $pb.Pre[$i]
    if ($x -ceq $y) { continue }
    $xn = 0L; $yn = 0L
    $xIsNum = [long]::TryParse($x, [ref]$xn)
    $yIsNum = [long]::TryParse($y, [ref]$yn)
    if ($xIsNum -and $yIsNum) {
      if ($xn -gt $yn) { return 1 }
      if ($xn -lt $yn) { return -1 }
      continue
    }
    # 数字段 < 文本段（semver 规则 12）
    if ($xIsNum) { return -1 }
    if ($yIsNum) { return 1 }
    $c = [string]::CompareOrdinal($x, $y)
    if ($c -ne 0) { return [Math]::Sign($c) }
  }
  if ($pa.Pre.Count -gt $pb.Pre.Count) { return 1 }
  if ($pa.Pre.Count -lt $pb.Pre.Count) { return -1 }
  return 0
}

# ---------- 客户端根（AppRoot）自动定位 ----------
# 客户端可能装在任意盘/任意目录，也会被卸载重装到别处；脚本里写死一个盘符换机或换盘就废。
# 定位顺序：显式参数（且要对得上）→ 环境变量 → 注册表卸载项的 InstallLocation（最权威）→ 常见位置。
function Test-AppRootDir([string]$path) {
  if ([string]::IsNullOrWhiteSpace($path)) { return $false }
  $p = $path.TrimEnd('\', '/')
  # 0.4.111：显式传入不存在的盘符时 Join-Path 会抛 DriveNotFoundException，
  # 这里统一当作「无效客户端根」返回 $false，交由上层 Die 给出清晰提示。
  try {
    return (Test-Path -LiteralPath (Join-Path $p 'resources\app.asar')) -or (Test-Path -LiteralPath (Join-Path $p 'resources\app\package.json'))
  } catch { return $false }
}

function Get-InstalledAppLocation([string]$namePattern) {
  $roots = @(
    'HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall\*',
    'HKLM:\SOFTWARE\WOW6432Node\Microsoft\Windows\CurrentVersion\Uninstall\*',
    'HKCU:\SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall\*'
  )
  foreach ($r in $roots) {
    try {
      $items = Get-ItemProperty -Path $r -ErrorAction Stop
    } catch { continue }
    foreach ($it in $items) {
      if (-not $it) { continue }
      if ($it.DisplayName -and ($it.DisplayName -like $namePattern) -and $it.InstallLocation) {
        if (Test-AppRootDir $it.InstallLocation) { return $it.InstallLocation.TrimEnd('\', '/') }
      }
    }
  }
  return $null
}

function Resolve-DshAppRoot([string]$explicit) {
  $tried = @()
  if ($explicit) {
    if (Test-AppRootDir $explicit) { return $explicit.TrimEnd('\', '/') }
    $tried += $explicit
  }
  if ($env:DSH_APP_ROOT) {
    if (Test-AppRootDir $env:DSH_APP_ROOT) { return $env:DSH_APP_ROOT.TrimEnd('\', '/') }
    $tried += $env:DSH_APP_ROOT
  }
  $reg = Get-InstalledAppLocation '*DeepSeek Harness*'
  if ($reg) { return $reg }
  $candidates = @()
  foreach ($r in @($env:LOCALAPPDATA, $env:ProgramFiles, ${env:ProgramFiles(x86)})) {
    if ($r) { $candidates += (Join-Path $r 'Programs\DeepSeekHarness'); $candidates += (Join-Path $r 'DeepSeekHarness') }
  }
  $candidates += 'D:\DeepSeekHarness', 'D:\DSH', 'G:\DeepSeekHarness', 'G:\DSH', 'E:\DeepSeekHarness'
  if ($env:DSH_HOME) {
    # .dsh 与客户端常在同一层盘位的不同目录，这里只做兜底试探
    $candidates += (Join-Path (Split-Path -Parent $env:DSH_HOME) 'DeepSeekHarness')
  }
  foreach ($c in $candidates) {
    if ($c -and (Test-AppRootDir $c)) { return $c.TrimEnd('\', '/') }
  }
  return $null
}

# 0.4.111：显式 -AppRoot / $env:DSH_APP_ROOT 的防误回落判定（保持 Resolve-DshAppRoot 签名与返回不变）。
# 返回 ordered dict：explicit（显式值）、resolved（自动解析结果）、explicitValid、
# explicitFallback（显式值无效或与解析结果不一致，意味着发生了回落）、implicit（无显式值且自动定位命中）。
function Resolve-DshAppRootPolicy([string]$explicit) {
  $explicitValue = $explicit
  if ([string]::IsNullOrWhiteSpace($explicitValue) -and $env:DSH_APP_ROOT) { $explicitValue = $env:DSH_APP_ROOT }
  $explicitIsValid = [bool]($explicitValue -and (Test-AppRootDir $explicitValue))
  $resolved = Resolve-DshAppRoot $explicit
  $explicitNorm = if ($explicitValue) { $explicitValue.TrimEnd('\', '/') } else { '' }
  $resolvedNorm = if ($resolved) { $resolved.TrimEnd('\', '/') } else { '' }
  $hasExplicit = -not [string]::IsNullOrWhiteSpace($explicitValue)
  $differs = [bool]($hasExplicit -and (-not $explicitIsValid -or $resolvedNorm -ne $explicitNorm))
  return [ordered]@{
    explicit         = $explicitNorm
    resolved         = $resolvedNorm
    explicitValid    = $explicitIsValid
    explicitFallback = $differs
    implicit         = [bool](-not $hasExplicit -and $resolvedNorm)
  }
}

# ---------- 同步内容勾选（config-sync-scope.json）----------
# 面板「同步内容」卡片的落点：每组一行、组内还能排除单项。文件不存在 = 全勾（老行为不变）。
# 纪律：勾选只决定「要不要处理」——跳过就是既不抓也不还原；
#       只有 deleteCloud 打开时才顺手删掉仓库里那份副本（默认关闭，删了就不可逆）。
$SyncScopeGroups = @('profile', 'prompt', 'skills', 'presets', 'storages-record', 'settings', 'mnemon', 'local-plugins', 'plugin-data', 'extra', 'workspace', 'conversations', 'mcp-connectors', 'connector-accounts')

# ---------- 插件数据 / 额外路径（0.3.51 起）----------
# 背景：以前的同步范围是白名单（十组固定清单），新装的插件如果自己往 <DshHome>\<插件名>\ 或
# 自定义目录里写配置/数据，默认一个都带不走。这里补两组：
#   plugin-data —— 自动枚举 <DshHome> 的一级子目录（排除已被其他组覆盖的系统目录），每个插件一项，
#                  递归收符合规则的小文件；
#   extra       —— 用户在面板上自己填的额外路径（文件或目录），一项一条。
# 两组的规则都写在配置文件 <DshHome>\config-sync-extra.json（本机，不进仓库）：
# 排除名单可改、单文件上限可改（硬顶 100MB —— GitHub 单文件超过 100MB 会被拒收，调大也没用）。
$SyncExtraHardMaxBytes = 104857600

$SyncExtraDefaultSkipDirs = @(
  'backups',
  'sessions'
)

# 0.4.95：一级跳过默认只保留备份目录 backups；0.4.97 起追加 sessions——
# sessions 由 conversations 专用链路同步（归一化+去重+seq 护栏+跨机映射），跳过原始字节副本，
# 避免重复/损坏副本进仓库；仍可在「高级开关 → 排除名单 → 插件数据一级目录跳过」面板增删。
# 历史快照类子目录（snapshots / rewind-snapshots / checkpoints / versions / backups）仍由 exclude 规则排除；
# sessions.bak-* / attachments.bak-* 一类备份槽由 Get-PluginDataSlots 的固定规则跳过。
$SyncExtraDefaultExclude = @(
  '*.db', '*.db-*', '*.db3', '*.sqlite', '*.sqlite3', '*.sqlite-*', '*.db-shm', '*.db-wal',
  '*.node', '*.exe', '*.dll', '*.asar', '*.pak', '*.bin', '*.iso', '*.img',
  '*.zip', '*.7z', '*.rar', '*.tar', '*.gz', '*.tgz', '*.mp4', '*.mkv', '*.avi',
  '*.log', '*.log.*', '*.tmp', '*.bak', '*.bak-*', '*.old', '*.orig', '*.swp',
  '*.pyc', '.env', '*.env',
  'api-key', '*.pem', '*.key', '*.p12', '*.pfx', '*.crt',
  '*cache*', '*token*', '*secret*', '*credential*', '*password*', '*vault*',
  'snapshots', 'rewind-snapshots', '*-snapshots', 'checkpoints', 'versions', 'backups',
  'node_modules', '.git', '.cache', '__pycache__', '.venv'
)

# 0.4.109 P2：内置运行时槽二进制白名单。仅豁免 plugin-data:dsh-runtimes
# （capture 的 Get-PluginDataFiles 传槽名 dsh-runtimes，两种口径都识别），
# 不改动上面的通用排除规则，避免其它槽的 *.exe/*.dll/*.node/*.bin 灌进仓库。
$SyncRuntimeWhitelistDeny = @('*.pyc', '.env', '*.env', '*.pem', '*.key', '*.p12', '*.pfx', '*.crt', 'api-key', '*credential*', '*password*', '*vault*', '__pycache__')
$SyncRuntimeWhitelistSlot = 'dsh-runtimes'
$SyncRuntimeWhitelistPatterns = @(
  'dsh-primary-runtime\dependencies\node\bin\node.exe',
  'dsh-primary-runtime\dependencies\python\python*.exe',
  'dsh-primary-runtime\dependencies\python\python*.dll',
  'dsh-primary-runtime\dependencies\python\DLLs\*.dll',
  'dsh-primary-runtime\dependencies\python\vcruntime140*.dll',
  'dsh-primary-runtime\dependencies\python\tcl\*\*.dll',
  'dsh-primary-runtime\dependencies\python\Lib\site-packages\*.libs\*.dll',
  'dsh-primary-runtime\dependencies\python\Lib\venv\scripts\nt\python*.exe',
  'dsh-primary-runtime\dependencies\python\Lib\site-packages\pip\_vendor\distlib\*.exe',
  'dsh-primary-runtime\dependencies\pnpm\dist\vendor\fastlist-*.exe',
  'dsh-primary-runtime\dependencies\pnpm\dist\node_modules\.bin\*',
  'dsh-primary-runtime\dependencies\pnpm\dist\node_modules\@reflink\reflink-win32-x64-msvc\reflink.win32-x64-msvc.node',
  # 0.4.110 P2：python Lib / pnpm dist / include / node README 全子树（*.pyc/.pem/凭据由 Deny 表兜底）
  'dsh-primary-runtime\dependencies\python\Lib\**',
  'dsh-primary-runtime\dependencies\pnpm\dist\**',
  'dsh-primary-runtime\dependencies\python\include\**',
  'dsh-primary-runtime\dependencies\node\node_modules\README.txt'
)

function Test-SyncRuntimeSegPrefix([string[]]$parts, [string[]]$pp) {
  if ($parts.Count -lt $pp.Count) { return $false }
  for ($i = 0; $i -lt $pp.Count; $i++) {
    $seg = $pp[$i]
    if ($seg.Contains('*')) {
      $wp = New-Object System.Management.Automation.WildcardPattern($seg, [System.Management.Automation.WildcardOptions]::IgnoreCase)
      if (-not $wp.IsMatch($parts[$i])) { return $false }
    } elseif ($seg -ine $parts[$i]) { return $false }
  }
  return $true
}
function Test-SyncRuntimeWhitelistHit([string]$relName, [string]$slotId, [bool]$isDir = $false) {
  if (-not $relName) { return $false }
  if ($slotId -ne $SyncRuntimeWhitelistSlot -and $slotId -ne ('plugin-data:' + $SyncRuntimeWhitelistSlot)) { return $false }
  $norm = ($relName -replace '/', '\').TrimStart('\')
  if (-not $norm) { return $false }
  $parts = @($norm -split '[\\/]' | Where-Object { $_ })
  # 0.4.110：白名单放行不覆盖 *.pyc/.pem/凭据/缓存段，防止把证书或密钥一并采集
  foreach ($seg in $parts) {
    foreach ($deny in $SyncRuntimeWhitelistDeny) {
      $wd = New-Object System.Management.Automation.WildcardPattern($deny, [System.Management.Automation.WildcardOptions]::IgnoreCase)
      if ($wd.IsMatch($seg)) { return $false }
    }
  }
  foreach ($pat in $SyncRuntimeWhitelistPatterns) {
    $prefixOnly = $pat.EndsWith('\**')
    $patBase = if ($prefixOnly) { $pat.Substring(0, $pat.Length - 3) } else { $pat }
    $pp = @(($patBase -replace '/', '\') -split '[\\/]' | Where-Object { $_ })
    if ($isDir -and -not $prefixOnly) {
      # 目录段剪枝：只要该目录可能是白名单文件的祖先就放行进入，
      # 否则 node_modules / *.libs 等会被 Get-PluginDataFiles 整棵剪掉。
      if ($parts.Count -gt $pp.Count) { continue }
      if (Test-SyncRuntimeSegPrefix $parts $pp) { return $true }
    } elseif ($prefixOnly -or $isDir) {
      if (Test-SyncRuntimeSegPrefix $parts $pp) { return $true }
    } else {
      if ($parts.Count -ne $pp.Count) { continue }
      $wp = New-Object System.Management.Automation.WildcardPattern($pat, [System.Management.Automation.WildcardOptions]::IgnoreCase)
      if ($wp.IsMatch($norm)) { return $true }
    }
  }
  return $false
}

# 0.4.51 连接器账号凭据组：只列白名单文件，原样字节保真同步（含明文 token，用户已明确要求跨机复用授权）。
# Captured files stay under the config-sync repo's connector-accounts/ tree; never copy them into the plugin source repo or package.
function Get-ConnectorAccountFiles([string]$DshHome) {
  $files = New-Object System.Collections.ArrayList
  if (-not $DshHome) { return @($files) }
  foreach ($name in @('.trae-auth.json', '.trae-auth.cn.json', '.trae-auth.ai.json', '.trae-auth.global.json')) {
    $f = Join-Path $DshHome $name
    if (Test-Path -LiteralPath $f -PathType Leaf) {
      [void]$files.Add([pscustomobject][ordered]@{ Rel = $name; Full = $f })
    }
  }
  $vault = Join-Path $DshHome 'workbuddy-vault'
  if (Test-Path -LiteralPath $vault -PathType Container) {
    foreach ($f in @(Get-ChildItem -LiteralPath $vault -Recurse -File -Force -Filter '*.json' -ErrorAction SilentlyContinue)) {
      $rel = Get-RelPath $DshHome $f.FullName
      if ($rel) { [void]$files.Add([pscustomobject][ordered]@{ Rel = $rel; Full = $f.FullName }) }
    }
  }
  return @($files)
}

# 凭据内容嗅探：名字看不出、内容里却带登录态的文件（workbuddy-vault\cn\<hash>.json 就是这种，
# 里面是 accessToken）不能进仓库。抓取时读前 8KB 判一次，命中就跳过并 Warn。
$SyncExtraSecretMarkers = @(
  '"accesstoken"', '"refreshtoken"', '"idtoken"', '"apikey"', '"api_key"',
  '"clientsecret"', '"privatekey"', '"password"', 'authorization: bearer'
)

# 0.4.109 P2：纯文本源码（openpyxl/pip 等）里 `password` 常是形参名或文档词，
# 只对这些扩展名改用高置信度 token 模式，避免把 4 个 Python 源码误判为凭据。
$SyncExtraSecretSourceExts = @('.py', '.pyi', '.js', '.mjs', '.cjs', '.ts', '.tsx', '.jsx', '.h', '.hpp', '.c', '.cpp', '.cc', '.java', '.go', '.rs')
$SyncExtraSecretTokenPatterns = @(
  '(?i)(api[_-]?key|client[_-]?secret|private[_-]?key|access[_-]?token|refresh[_-]?token|id[_-]?token)\s*[:=]\s*["'']?[A-Za-z0-9_\-.+/=]{16,}',
  '(?i)authorization\s*:\s*bearer\s+[A-Za-z0-9_\-.+/=]{16,}',
  '(?i)"(accesstoken|refreshtoken|idtoken|apikey|api_key|clientsecret|privatekey|password)"\s*:\s*"[^"]{6,}"',
  '(?i)-----BEGIN (RSA |EC |OPENSSH |DSA )?PRIVATE KEY-----'
)

function Test-SyncExtraSecret([string]$file) {
  try {
    if ((Get-Item -LiteralPath $file -Force).Length -gt 8MB) { return $false }
    $bytes = [IO.File]::ReadAllBytes($file)
    if ($bytes.Length -gt 8192) { $bytes = $bytes[0..8191] }
    # 二进制里到处是 NUL，别拿它当文本嗅探（真正的二进制文件另有扩展名清单挡着）
    if ($bytes -contains 0) { return $false }
    $text = ([Text.Encoding]::UTF8.GetString($bytes)).ToLowerInvariant()
    $ext = ([IO.Path]::GetExtension($file)).ToLowerInvariant()
    if ($SyncExtraSecretSourceExts -contains $ext) {
      foreach ($rx in $SyncExtraSecretTokenPatterns) {
        if ([regex]::IsMatch($text, $rx, [Text.RegularExpressions.RegexOptions]::IgnoreCase)) { return $true }
      }
      return $false
    }
    foreach ($m in $SyncExtraSecretMarkers) { if ($text.Contains($m)) { return $true } }
    return $false
  } catch { return $false }
}

# 自动枚举时被凭据嗅探挡下的文件：抓完集中 Warn 一次，用户知道"这些没进来、为什么"
$script:SyncExtraSecretSkips = New-Object System.Collections.ArrayList
function Reset-SyncExtraSecretSkips { $script:SyncExtraSecretSkips.Clear() }
function Get-SyncExtraSecretSkips { return @($script:SyncExtraSecretSkips) }

function Get-SyncExtraPath([string]$DshHome) { return (Join-Path $DshHome 'config-sync-extra.json') }

function Get-SyncExtraConfig([string]$DshHome) {
  $pd = [pscustomobject]@{
    enabled     = $true
    maxFileBytes = $SyncExtraHardMaxBytes
    exclude     = @($SyncExtraDefaultExclude)
    skipDirs    = @($SyncExtraDefaultSkipDirs)
  }
  # 0.4.94：排除名单与单文件上限收编为高级开关（exclude.*，随配置同步）。
  # 开关是唯一权威源；旧的 config-sync-extra.json 只保留 pluginData.enabled 与 extra.*。
  if ($DshHome) {
    $T = Get-SyncToggles $DshHome
    $v = [int64](Get-SyncToggleNum $T 'exclude.pluginDataMaxFileBytes')
    if ($v -gt 0) { $pd.maxFileBytes = [Math]::Min($v, [int64]$SyncExtraHardMaxBytes) }
    $pd.exclude  = @(Get-SyncToggleList $T 'exclude.pluginDataPatterns')
    $pd.skipDirs = @(Get-SyncToggleList $T 'exclude.pluginDataSkipDirs')
  }
  $ex = [pscustomobject]@{ enabled = $true; paths = @() }
  $f = $null
  if ($DshHome) { $f = Get-SyncExtraPath $DshHome }
  if ($f -and (Test-Path -LiteralPath $f)) {
    try {
      $j = Get-Content -LiteralPath $f -Raw -Encoding utf8 | ConvertFrom-Json
      if ($j.pluginData) {
        if ($null -ne $j.pluginData.PSObject.Properties['enabled']) { $pd.enabled = ($j.pluginData.enabled -ne $false) }
      }
      if ($j.extra) {
        if ($null -ne $j.extra.PSObject.Properties['enabled']) { $ex.enabled = ($j.extra.enabled -ne $false) }
        if ($j.extra.PSObject.Properties['paths'] -and $j.extra.paths) {
          $ex.paths = @($j.extra.paths | Where-Object { $_ -and $_.id -and $_.src } | ForEach-Object {
              [pscustomobject]@{ id = [string]$_.id; src = [string]$_.src; label = [string]$(if ($_.label) { $_.label } else { $_.id }) }
            })
        }
      }
    } catch {
      Warn ("config-sync-extra.json 解析失败，按默认规则处理：" + $_.Exception.Message)
    }
  }
  return [pscustomobject]@{ version = 1; pluginData = $pd; extra = $ex }
}

function Save-SyncExtraConfig([string]$DshHome, $cfg) {
  $j = [ordered]@{
    version  = 1
    pluginData = [ordered]@{
      enabled      = ($cfg.pluginData.enabled -ne $false)
      maxFileBytes = [int64]$cfg.pluginData.maxFileBytes
      exclude      = @($cfg.pluginData.exclude | Where-Object { $_ })
      skipDirs     = @($cfg.pluginData.skipDirs | Where-Object { $_ })
    }
    extra    = [ordered]@{
      enabled = ($cfg.extra.enabled -ne $false)
      paths   = @($cfg.extra.paths | Where-Object { $_ } | ForEach-Object { [ordered]@{ id = [string]$_.id; src = [string]$_.src; label = [string]$_.label } })
    }
  }
  $f = Get-SyncExtraPath $DshHome
  [IO.File]::WriteAllText($f, ($j | ConvertTo-Json -Depth 6), (New-Object Text.UTF8Encoding($false)))
  return $f
}

# 把「排除名单」开关落成 .git/info/exclude 的本机自动段（.gitignore 仍保留仓库级固定规则）。
# 在 git add -A 之前调用；同一段整段替换，段外内容原样保留。
# .git/info/exclude 只在当前克隆生效，所以它不随仓库同步（避免每台机器改 .gitignore 冲突），
# 每台机器在 push 前由本函数按自己的开关重新生成。
function Write-SyncGitExclude([string]$DshHome, [string]$RepoRoot) {
  if (-not $DshHome -or -not $RepoRoot) { return }
  $gitDir = Join-Path $RepoRoot '.git'
  if (-not (Test-Path -LiteralPath $gitDir -PathType Container)) { return }
  $infoDir = Join-Path $gitDir 'info'
  if (-not (Test-Path -LiteralPath $infoDir -PathType Container)) {
    New-Item -ItemType Directory -Path $infoDir -Force | Out-Null
  }
  $f = Join-Path $infoDir 'exclude'
  $T = Get-SyncToggles $DshHome
  $paths = New-Object System.Collections.ArrayList
  if (Test-SyncToggle $T 'exclude.conversationsFiles') { [void]$paths.Add('conversations/') }
  foreach ($p in @(Get-SyncToggleList $T 'exclude.repoPaths')) {
    $s = ([string]$p).Trim()
    if ($s) { [void]$paths.Add($s) }
  }
  $start = '# >>> dsh-config-sync exclude (auto) >>>'
  $end   = '# <<< dsh-config-sync exclude <<<'
  $old = ''
  if (Test-Path -LiteralPath $f) {
    try { $old = [IO.File]::ReadAllText($f) } catch { $old = '' }
  }
  $nl = if ($old -match "`r`n") { "`r`n" } else { "`n" }
  $lines = @($start, '# 由 dsh-config-sync 每次推送前根据「高级开关 → 排除名单」重写；手改这里的段会被下次覆盖。')
  foreach ($p in $paths) { $lines += $p }
  $lines += $end
  $block = ($lines -join $nl)
  $sIdx = $old.IndexOf($start, [StringComparison]::Ordinal)
  $eIdx = if ($sIdx -ge 0) { $old.IndexOf($end, $sIdx, [StringComparison]::Ordinal) } else { -1 }
  if ($sIdx -ge 0 -and $eIdx -gt $sIdx) {
    $before = $old.Substring(0, $sIdx)
    $afterIdx = $eIdx + $end.Length
    while ($afterIdx -lt $old.Length -and ($old[$afterIdx] -eq "`r" -or $old[$afterIdx] -eq "`n")) { $afterIdx++ }
    $after = if ($afterIdx -lt $old.Length) { $old.Substring($afterIdx) } else { '' }
    if ($before.Length -gt 0 -and -not $before.EndsWith("`n")) { $before += $nl }
    $out = $before + $block + $nl
    if ($after.Length -gt 0) { $out += $after }
  } else {
    $out = $old
    if ($out.Length -gt 0 -and -not $out.EndsWith("`n")) { $out += $nl }
    if ($out.Length -gt 0) { $out += $nl }
    $out += $block + $nl
  }
  [IO.File]::WriteAllText($f, $out, (New-Object Text.UTF8Encoding($false)))
}

# 排除判定：文件名或任一路径段命中通配就排除；超过单文件上限也排除（返回原因，空串表示通过）
function Test-SyncExtraSkip([string]$relName, [long]$size, $cfg, [string]$slotId = '', [bool]$isDir = $false) {
  $max = [Math]::Min([int64]$cfg.pluginData.maxFileBytes, [int64]$SyncExtraHardMaxBytes)
  if ($size -gt $max) { return 'too-big' }
  if (-not $relName) { return '' }
  # 0.4.109 P2：runtime 槽白名单先于通用通配排除，放行二进制引导文件与祖先目录段
  if (Test-SyncRuntimeWhitelistHit $relName $slotId $isDir) { return '' }
  $parts = @($relName -split '[\\/]' | Where-Object { $_ })
  $name = if ($parts.Count -gt 0) { $parts[$parts.Count - 1] } else { $relName }
  $pats = @($cfg.pluginData.exclude)
  foreach ($p in $pats) {
    $wp = New-Object System.Management.Automation.WildcardPattern($p, [System.Management.Automation.WildcardOptions]::IgnoreCase)
    if ($wp.IsMatch($name)) { return 'excluded' }
    foreach ($seg in $parts) { if ($wp.IsMatch($seg)) { return 'excluded' } }
  }
  return ''
}

# 插件数据槽：<DshHome> 一级目录（跳过系统/已覆盖目录与隐藏目录）
function Get-PluginDataSlots([string]$DshHome, $cfg) {
  $out = New-Object System.Collections.ArrayList
  if (-not $DshHome -or -not (Test-Path -LiteralPath $DshHome)) { return @() }
  $skip = @($cfg.pluginData.skipDirs)
  foreach ($d in (Get-ChildItem -LiteralPath $DshHome -Directory -Force -ErrorAction SilentlyContinue)) {
    $name = $d.Name
    if (-not $name) { continue }
    if ($skip -contains $name) { continue }
    # 0.4.91：备份槽（sessions.bak-* / attachments.bak-* / *.bak）不进仓库。
    # 这些是 sessionsreset / forcecloud 留下的历史快照副本，体积巨大且随每次重置翻倍，
    # 是仓库膨胀主因。槽名这一层不参与 Get-PluginDataFiles 的 rel 匹配（baseDir=槽根），
    # exclude 里的 *.bak-* 挡不住"槽名本身带 .bak-"，必须在枚举槽时挡掉。
    # 正常的 sessions / attachments 槽不带 .bak-，不受影响。
    if ($name -like '*.bak-*' -or $name -like '*.bak') { continue }
    if ($name.StartsWith('.')) { continue }
    [void]$out.Add([pscustomobject]@{ id = $name; label = $name; src = $d.FullName })
  }
  return @($out)
}

# 递归枚举一个槽里「规则允许」的文件
# 0.4.27：depth 上限 8、条数上限 4000，到顶直接 return —— 不 Warn、不记 notice、manifest 无字段，
#         超限的文件无声消失（用户看到"已同步"却少了内容）。
# 0.4.28：上限改由 limits.pluginDataMaxFiles / limits.pluginDataMaxDepth 控制；
#         一旦触发截断，把槽 id 记进 $script:SyncPluginDataTruncated，由调用方 Warn + 记 notice + 写 manifest。
$script:SyncPluginDataTruncated = @{}

function Reset-SyncPluginDataTruncated { $script:SyncPluginDataTruncated = @{} }

function Get-SyncPluginDataTruncated([string]$slotId) {
  if (-not $slotId) { return $false }
  return [bool]$script:SyncPluginDataTruncated[$slotId]
}

function Get-PluginDataFiles([string]$slotDir, $cfg, [string]$baseDir = '', $T = $null, [string]$slotId = '') {
  $files = New-Object System.Collections.ArrayList
  if (-not $T) { $T = Get-SyncToggles '' }
  $limit = Get-SyncToggleNum $T 'limits.pluginDataMaxFiles'
  $maxDepth = Get-SyncToggleNum $T 'limits.pluginDataMaxDepth'
  $script:SyncPluginDataTruncHit = $false
  if (-not $baseDir) { $baseDir = $slotDir }
  function Get-FilesInner([string]$dir, [int]$depth) {
    if ($depth -gt $maxDepth -or $files.Count -ge $limit) { $script:SyncPluginDataTruncHit = $true; return }
    foreach ($f in (Get-ChildItem -LiteralPath $dir -File -Force -ErrorAction SilentlyContinue)) {
      if ($files.Count -ge $limit) { $script:SyncPluginDataTruncHit = $true; return }
      $rel = Get-RelPath $baseDir $f.FullName
      if (Test-SyncExtraSkip $rel ([long]$f.Length) $cfg $slotId) { continue }
      if (Test-SyncExtraSecret $f.FullName) { [void]$script:SyncExtraSecretSkips.Add($rel); continue }
      [void]$files.Add([pscustomobject]@{ rel = $rel; full = $f.FullName; size = [long]$f.Length })
    }
    foreach ($sub in (Get-ChildItem -LiteralPath $dir -Directory -Force -ErrorAction SilentlyContinue)) {
      if ($files.Count -ge $limit) { $script:SyncPluginDataTruncHit = $true; return }
      # junction / 符号链接一律不跟：pocs、imports 这类目录常是指到别处（甚至别的盘）的链接，
      # 跟进会把几千个外部文件当成"插件数据"抓走，还会一路撞到上限被截断
      if ($sub.Attributes -band [IO.FileAttributes]::ReparsePoint) { continue }
      $subRel = Get-RelPath $baseDir $sub.FullName
      if (-not $subRel) { $subRel = $sub.Name }
      if (Test-SyncExtraSkip $subRel 0 $cfg $slotId $true) {
        # 目录段命中排除名单时不再下去（node_modules / .git / *cache* 这类）
        $pats = @($cfg.pluginData.exclude)
        $hit = $false
        foreach ($p in $pats) {
          $wp = New-Object System.Management.Automation.WildcardPattern($p, [System.Management.Automation.WildcardOptions]::IgnoreCase)
          if ($wp.IsMatch($sub.Name)) { $hit = $true; break }
        }
        if ($hit) { continue }
      }
      Get-FilesInner $sub.FullName ($depth + 1)
    }
  }
  Get-FilesInner $slotDir 0
  if ($script:SyncPluginDataTruncHit -and $slotId) { $script:SyncPluginDataTruncated[$slotId] = $true }
  return @($files)
}

# 必需组：不许取消勾选。理由都是"不勾就报错"这一个事实：
#   profile 里的 package.json / cordis.patch.yml 是 apply 的前置条件 —— 仓库缺它们，apply.ps1 直接 Die；
#   同一组的 host-contract.json 用于实验 bundle 门控；版本差异不再阻断，只提示，不会因此拒绝铺配置。
# 所以这里（以及面板）都把 profile 钉死为开启，手改 JSON 关掉也按开启处理。
$SyncRequiredGroups = @('profile', 'workspace', 'conversations')

function Test-SyncRequiredGroup([string]$Group) { return ($SyncRequiredGroups -contains $Group) }

function Get-SyncScopePath([string]$DshHome) { return (Join-Path $DshHome 'config-sync-scope.json') }

function Get-SyncScope([string]$DshHome) {
  $path = Get-SyncScopePath $DshHome
  $fallback = [pscustomobject]@{ version = 1; deleteCloud = $false; groups = [pscustomobject]@{} }
  if (-not $path -or -not (Test-Path -LiteralPath $path)) { return $fallback }
  try {
    $raw = Get-Content -LiteralPath $path -Raw -Encoding utf8
    if (-not $raw -or -not $raw.Trim()) { return $fallback }
    $obj = $raw | ConvertFrom-Json
    if ($null -eq $obj) { return $fallback }
    if ($null -eq $obj.PSObject.Properties['deleteCloud']) {
      $obj | Add-Member -NotePropertyName deleteCloud -NotePropertyValue $false -Force
    }
    if ($null -eq $obj.PSObject.Properties['groups']) {
      $obj | Add-Member -NotePropertyName groups -NotePropertyValue ([pscustomobject]@{}) -Force
    }
    return $obj
  } catch {
    Warn ("config-sync-scope.json 解析失败，按「全勾」处理：" + $_.Exception.Message)
    return $fallback
  }
}

function Get-SyncScopeGroup($Scope, [string]$Group) {
  if (-not $Scope -or -not $Scope.groups) { return $null }
  $p = $Scope.groups.PSObject.Properties[$Group]
  if ($null -eq $p) { return $null }
  return $p.Value
}

function Test-SyncGroupEnabled($Scope, [string]$Group) {
  # 必需组永远为真：否则取消勾选 → 仓库缺 profile → 另一台 apply 直接 Die
  if (Test-SyncRequiredGroup $Group) { return $true }
  $g = Get-SyncScopeGroup $Scope $Group
  if ($null -eq $g) { return $true }
  $p = $g.PSObject.Properties['enabled']
  if ($null -ne $p -and $p.Value -eq $false) { return $false }
  return $true
}

function Test-SyncItemEnabled($Scope, [string]$Group, [string]$Item) {
  # 0.4.61（issue #6）：必需组的语义是「整组不可关」，不是「组内每项也不可排除」。
  # profile 的 package.json / cordis.patch.yml 是 apply 的硬前提，单项继续锁死；
  # workspace / conversations 放开单项排除 —— 被排除的工作区仍写进 workspace-registry.json、
  # 仍合并会话归属，只是不抓目录内容。这样 D:\Code 这类父目录工作区可以单独排掉，
  # 不至于一次 push 把整棵项目树灌进配置仓库。
  # 组级仍由 Test-SyncGroupEnabled 恒真钉死，所以「整组必选」的保证不变。
  if ($Group -eq 'profile') { return $true }
  if (-not (Test-SyncGroupEnabled $Scope $Group)) { return $false }
  $g = Get-SyncScopeGroup $Scope $Group
  if ($null -eq $g) { return $true }
  $p = $g.PSObject.Properties['excluded']
  if ($null -eq $p) { return $true }
  return (-not (@($p.Value) -contains $Item))
}

function Test-SyncDeleteCloud($Scope) {
  if (-not $Scope) { return $false }
  return ($Scope.deleteCloud -eq $true)
}

# 整组被跳过时调用：deleteCloud 打开就把仓库里那份删掉；默认什么都不做（留着，以后勾回来接着用）
# 0.4.28：mirror.deleteCloud 开关与 scope.deleteCloud 是「与」关系 —— 两个都开才真删。
# 开关默认关，所以即使旧 scope 文件里留着 deleteCloud:true，也不会再把仓库副本删掉。
function Skip-SyncGroup($Scope, [string]$RepoRoot, [string]$Group) {
  Warn ("跳过（未勾选同步）：" + $Group)
  if (-not (Test-SyncDeleteCloud $Scope)) { return }
  if (-not (Test-SyncToggle (Get-SyncToggles $script:SyncToggleHome) 'mirror.deleteCloud')) {
    Warn ('  （scope.deleteCloud 已开，但 mirror.deleteCloud 开关关闭 → 保留仓库副本 ' + $Group + '）')
    return
  }
  $target = Join-Path $RepoRoot $Group
  if (Test-Path -LiteralPath $target) {
    Remove-Item -LiteralPath $target -Recurse -Force
    Warn ("已按「删除云端副本」移除仓库里的 " + $Group)
  }
}

# 组内单项被跳过时调用（item 是仓库里的相对路径，如 skills\foo、settings\x.json）
function Skip-SyncItem($Scope, [string]$RepoRoot, [string]$Group, [string]$Item, [string]$RepoRel) {
  if (-not (Test-SyncDeleteCloud $Scope) -or -not $RepoRel) { return }
  if (-not (Test-SyncToggle (Get-SyncToggles $script:SyncToggleHome) 'mirror.deleteCloud')) {
    Warn ('  （scope.deleteCloud 已开，但 mirror.deleteCloud 开关关闭 → 保留仓库副本 ' + $RepoRel + '）')
    return
  }
  $target = Join-Path $RepoRoot $RepoRel
  if (Test-Path -LiteralPath $target) {
    Remove-Item -LiteralPath $target -Recurse -Force
    Warn ("已按「删除云端副本」移除仓库里的 " + $RepoRel)
  }
}

# ============================================================
# 高级开关（config-sync-toggles.json）—— 0.4.28
# -----------------------------------------------------------
# 落点：<DshHome>\config-sync-toggles.json，结构 { version:1, values:{ <id>: <值> } }。
# 定义源（含中英文说明与后果）在包根的 toggles-schema.json；这里只放**默认值表**，
# 由 tools/selftest.mjs 断言两边一致，避免 schema 与实现漂移。
#
# 纪律：
#   1) 读不到文件 / 字段缺失 = 用默认值（默认值必须等于「不丢内容」那一侧）。
#   2) 这里的开关只决定「怎么做」，不决定「要不要同步」——后者是 config-sync-scope.json。
#   3) sync=true 的项会进仓库 settings\config-sync-toggles.json，随同步到另一台机器；
#      sync=false 的项是本机行为开关（自检、阻断、越权检查），不进仓库。
# ============================================================
$SyncTogglesVersion = 1

$SyncToggleDefaults = [ordered]@{
  'compare.deepVerify'            = $true
  'compare.fastPath'              = $false
  'compare.binaryRawHash'         = $true
  'compare.binaryExts'            = @('.zst', '.zstd', '.tgz', '.zip', '.7z', '.gz', '.png', '.jpg', '.jpeg', '.gif', '.ico', '.bmp', '.webp', '.exe', '.dll', '.node', '.wasm', '.pdf', '.dat', '.woff', '.woff2', '.ttf', '.otf', '.asar', '.pak', '.bin', '.sqlite', '.db', '.pyd', '.msg', '.enc', '.tcl', '.pyi', '.h', '.py', '.lib', '.emf', '.ppm')
  # 0.4.32：混合快筛——低风险大文件按 mtime 快筛提速，关键文本仍全量哈希保准确
  'compare.hybridMode'            = $true
  'compare.fastPathExts'          = @('.zst', '.zstd', '.tgz', '.zip', '.7z', '.gz', '.png', '.jpg', '.jpeg', '.gif', '.ico', '.bmp', '.webp', '.exe', '.dll', '.node', '.wasm', '.pdf', '.dat', '.woff', '.woff2', '.ttf', '.otf', '.asar', '.pak', '.bin', '.sqlite', '.db')
  'mirror.workspace'              = $false
  'mirror.session'                = $false
  'mirror.skills'                 = $false
  'mirror.pluginData'             = $false
  'mirror.extra'                  = $false
  'mirror.respectRules'           = $true
  'mirror.deleteCloud'            = $false
  # 0.5.6-test.6：落地点与登记表保护
  #   landing.manifestDriven     —— 落地点以仓库 sync-manifest.json 的占位符为准（老仓库无清单时退回兼容推断）
  #   landing.refuseOutOfRoot    —— 展开后的落点不在本机根内一律拒写（只告警，记 out-of-root.json）
  #   landing.requireConfirmedRoots —— 本机路径没配置时先提示配置并说明后果（不静默兜底）
  #   landing.acceptDefaults     —— 允许把「仅兜底推导」的根当已确认（默认否，需显式确认）
  #   pluginData.storagesRegistryExclude —— storages 槽里的工作区登记表不入库（只走合并链路）
  'landing.manifestDriven'        = $true
  'landing.refuseOutOfRoot'       = $true
  'landing.requireConfirmedRoots' = $true
  'landing.acceptDefaults'        = $false
  'pluginData.storagesRegistryExclude' = $true
  'limits.pluginDataMaxFiles'     = 4000
  'limits.pluginDataMaxDepth'     = 8
  'limits.truncationNotice'       = $true
  'limits.defaultWorkspaceFiles'  = $true
  # 0.5.6-test.3：默认工作区改为「跨机稳定槽 default-workspace + 铺回本机默认工作区」，
  # 不再是各机按标题/路径自说自话，所以默认打开才是完整同步；不想要的人在面板关掉即可。
  'limits.emptyDirs'              = $true
  # 0.5.6-test.3：空目录登记（workspace/workspace-dirs.json）与拉取端重建。关掉就回到「只搬文件」。
  # 0.4.84：默认改为关闭（opt-in）。分包把大目录打成 tgz 入 git，历史体积只增不减、
  # 还会把占位符包铺到各机器；需要的人显式打开，打开后行为与 0.4.83 一致。
  'bundle.enabled'                = $false
  'bundle.probeEnabled'           = $false
  'bundle.includeSlots'           = @()
  'bundle.excludeSlots'           = @()
  'bundle.autoRelease'            = $false
  'bundle.minFiles'               = 2000
  'bundle.targetMB'               = 80
  'bundle.hardMB'                 = 94
  'bundle.autoDetect'             = $true
  'bundle.releaseHistory'         = $false
  'bundle.repoCapMB'              = 950
  'limits.sessionProjcache'       = $false
  'restore.snapshotTypeGuard'     = $true
  'restore.skills'                = $true
  'restore.presets'               = $true
  'restore.pluginData'            = $true
  'restore.extra'                 = $true
  'restore.mnemon'                = $true
  'mirror.mnemonRuntime'          = $true
  'mirror.mnemonDocuments'        = $true
  'mirror.mnemonSkills'           = $true
  'mirror.mnemonMarket'           = $true
  # 0.4.58：mnemon 台账跨机进化建议降级（project-dsh 源路径在本机缺失时自动 dismissed，可恢复）
  'mnemon.validateJson'           = $true
  'mnemon.crossMachineEvolution'  = $true
  # 0.4.57 三个开关补进默认值表（schema 已声明 default，PS 运行时此前漏接、默认回退 false）
  'sessions.autoHideCapture'      = $true
  'sessions.smArchiveAlign'       = $false
  # 0.5.6：隐藏/归档状态（global.archivedSessionIds）是本机 UI 偏好，默认不跨机同步。
  # 关着时：拉取不接收仓库隐藏集合、推送只写后台会话的确定性隐藏；打开才回到旧语义。
  'workspace.syncHiddenState'     = $false
  # 打开跨机同步后的污染保护阈值（百分比）：仓库隐藏集合若会把登记会话隐藏比例推过该值、
  # 且比本机原来高 10 个百分点以上，判定为对端灌入的历史集合，本轮整批不接收。
  'workspace.hiddenFloodPercent'  = 60
  # 隐藏集合里「没有任何工作区登记」的孤儿 id 默认清掉，避免归档数量无意义膨胀。
  'workspace.pruneOrphanHidden'   = $true
  'restore.rollbackToPoint'       = $false
  'restore.verifyAfterWrite'      = $true
  'restore.verifyMaxFiles'        = 5000
  'restore.settingsSelfBackup'    = $true
  'restore.pruneBackup'           = $true
  'landing.contentVerify'         = $true
  'landing.countCompare'          = $true
  # 0.4.55：工作区槽位（如 DSH破甲 这类含大量脚本/构建产物/运行时改写文件的目录）默认不做逐文件 SHA256，
  # 只核「仓库有、本机有没有」+ 总量计数；需要字节级对账时在高级开关里打开。
  'landing.contentVerifyWorkspace' = $false
  # 0.4.55：单个核对区/槽位仓库文件数超过该阈值（0=不限）时，本轮降级为只核缺失、不逐文件哈希，
  # 避免大工作区在 pull 收尾跑十几分钟全量哈希（故障机实测 63115 文件 / 约 10 分钟 / 49046 条噪音 diff）。
  'landing.contentVerifyMaxFiles' = 20000
  'landing.blockOnFail'           = $false
  # 0.4.56：会话 ID 跨 segment 重复防护。检测与采集去重默认开；孤儿目录还原、自动移动存量默认关，
  # 存量重复的备份隔离走面板「会话重复与工作区健康」卡手动执行（可回滚）。
  'sessions.duplicateDetect'      = $true
  'sessions.captureDedup'         = $true
  # 0.5.03：对不上已登记工作区的「孤儿」会话目录（目录名是源机路径编码）默认不收、也不铺回，
  # 避免仓库和每台机器被这类永远认不出的死目录撑脏；需要旧行为时打开。
  'sessions.syncOrphanDirs'       = $false
  'sessions.applyCanonicalOnly'   = $false
  'sessions.autoRepairDuplicates' = $false
  'notices.emitSkipped'           = $true
  # 0.4.89：schema sync=true，补进默认值表才能让 Export/Import 的 $SyncToggleDefaults 门槛放行
  'notices.backgroundStatusCache' = $false
  'notices.summaryIncludeLanding' = $true
  'notices.maxPerGroup'           = 5
  'notices.crossProcessMerge'     = $true
  'safety.forceOverride'          = $false
  'safety.conflictBackupHash'     = $true
  'safety.fingerprintFull'        = $true
  'safety.localPendingFullScan'   = $true
  # 0.4.62：推送被远端拒收（配额/文件超限/pre-receive）后才清 history 重试；默认开，正常推送不受影响
  'safety.cleanupGitHistoryOnPushFailure' = $true
  # 0.4.87 重启场景开关（schema 均 sync=true）：不在默认值表里的话，
  # Export 的 $T.Contains / Import 的 $merged.Contains 都会把它们挡掉，清单补了也不跨机。
  'restart.master'                = $true
  'restart.autoPull'              = $true
  'restart.autoPush'              = $false
  'restart.manualPull'            = $true
  'restart.manualPush'            = $true
  'restart.emptyPull'             = $true
  'restart.restore'               = $true
  'selftest.endToEnd'             = $true
  'selftest.isolatedHome'         = $true
  'selftest.repoAutoDetect'       = $true
  # 0.4.94：排除名单收编为高级开关（sync=true），默认值即原内置规则。
  'exclude.conversationsFiles'     = $true
  'exclude.repoPaths'              = @(
    'conversations/_session-log-guard-backup/',
    'plugin-data/sessions.bak-forcecloud-*/',
    'plugin-data/attachments.bak-forcecloud-*/'
  )
  'exclude.pluginDataPatterns'     = @($SyncExtraDefaultExclude)
  'exclude.pluginDataSkipDirs'     = @($SyncExtraDefaultSkipDirs)
  'exclude.pluginDataMaxFileBytes' = 104857600
}

# 数字型开关的上下限（与 toggles-schema.json 的 min/max 一致）
$SyncToggleRanges = @{
  'limits.pluginDataMaxFiles' = @(100, 200000)
  'limits.pluginDataMaxDepth' = @(1, 32)
  'notices.maxPerGroup'       = @(1, 200)
  'bundle.minFiles'           = @(100, 100000)
  'bundle.targetMB'           = @(10, 90)
  'bundle.hardMB'             = @(20, 94)
  'bundle.repoCapMB'          = @(100, 1024)
  'restore.verifyMaxFiles'    = @(0, 200000)
  'landing.contentVerifyMaxFiles' = @(0, 200000)
  'exclude.pluginDataMaxFileBytes' = @(1048576, 104857600)
  # 0.5.6：隐藏状态污染保护阈值只允许 10%~100%，低于 10% 等于什么都会误判
  'workspace.hiddenFloodPercent' = @(10, 100)
}

$script:SyncToggleCache = $null
$script:SyncToggleHome = ''

function Get-SyncTogglesPath([string]$DshHome) { return (Join-Path $DshHome 'config-sync-toggles.json') }

function Reset-SyncToggleCache {
  $script:SyncToggleCache = $null
  $script:SyncToggleHome = ''
}

function Get-SyncToggles([string]$DshHome) {
  if ($script:SyncToggleCache -and $script:SyncToggleHome -eq $DshHome) { return $script:SyncToggleCache }
  $vals = [ordered]@{}
  foreach ($k in $SyncToggleDefaults.Keys) { $vals[$k] = $SyncToggleDefaults[$k] }
  $path = if ($DshHome) { Get-SyncTogglesPath $DshHome } else { '' }
  if ($path -and (Test-Path -LiteralPath $path)) {
    try {
      $raw = Get-Content -LiteralPath $path -Raw -Encoding utf8
      if ($raw -and $raw.Trim()) {
        $obj = $raw | ConvertFrom-Json
        $bag = $null
        if ($null -ne $obj.PSObject.Properties['values']) { $bag = $obj.values }
        elseif ($null -ne $obj.PSObject.Properties['toggles']) { $bag = $obj.toggles }
        if ($bag) {
          foreach ($p in $bag.PSObject.Properties) {
            $id = [string]$p.Name
            $raw2 = $p.Value
            if (-not $vals.Contains($id)) {
              # 0.4.31：新插件的分区开关 id 只在 registry + toggles-schema 里声明，
              # 未必写进 $SyncToggleDefaults。用户显式写进 config-sync-toggles.json 的
              # bool 值必须接纳，否则 Test-PluginRelEnabled 读不到值会误判为「默认放行」，
              # 关闭分区不生效。非 bool 的未知字段仍忽略，避免无关字段污染。
              if ($raw2 -is [bool]) { $vals[$id] = [bool]$raw2 }
              continue
            }
            $dv = $SyncToggleDefaults[$id]
            if ($dv -is [bool]) {
              if ($null -eq $raw2) { continue }
              $vals[$id] = [bool]$raw2
            } elseif ($dv -is [int] -or $dv -is [long]) {
              $n = 0
              if ([int64]::TryParse([string]$raw2, [ref]$n)) {
                $lo = 0; $hi = [int64]::MaxValue
                if ($SyncToggleRanges.ContainsKey($id)) { $lo = [int64]$SyncToggleRanges[$id][0]; $hi = [int64]$SyncToggleRanges[$id][1] }
                if ($n -lt $lo) { $n = $lo }
                if ($n -gt $hi) { $n = $hi }
                $vals[$id] = [int]$n
              }
            } elseif ($dv -is [array]) {
              if ($raw2 -is [array]) {
                $vals[$id] = @($raw2 | ForEach-Object { [string]$_ } | Where-Object { $_ })
              } elseif ($null -ne $raw2) {
                $s = [string]$raw2
                if ($s) { $vals[$id] = @($s) }
              }
            } else {
              $vals[$id] = $raw2
            }
          }
        }
      }
    } catch {
      Warn ("config-sync-toggles.json 解析失败，按默认值处理：" + $_.Exception.Message)
    }
  }
  $script:SyncToggleCache = $vals
  $script:SyncToggleHome = $DshHome
  return $vals
}

function Test-SyncToggle($T, [string]$Id) {
  if (-not $T -or -not $T.Contains($Id)) { return [bool]$SyncToggleDefaults[$Id] }
  return [bool]$T[$Id]
}

function Get-SyncToggleNum($T, [string]$Id) {
  if (-not $T -or -not $T.Contains($Id)) { return [int]$SyncToggleDefaults[$Id] }
  return [int]$T[$Id]
}

function Get-SyncToggleList($T, [string]$Id) {
  if (-not $T -or -not $T.Contains($Id)) { return @($SyncToggleDefaults[$Id]) }
  return @($T[$Id])
}

# 把生效值写进 config-sync-toggles.json（面板保存用；只写与默认不同的项，手改起来清爽）
function Save-SyncToggles([string]$DshHome, $Values) {
  $out = [ordered]@{}
  foreach ($k in $SyncToggleDefaults.Keys) {
    if (-not $Values -or -not $Values.Contains($k)) { continue }
    $v = $Values[$k]
    $dv = $SyncToggleDefaults[$k]
    if ($dv -is [array]) {
      $a = @($v | ForEach-Object { [string]$_ } | Where-Object { $_ })
      if (($a -join '|') -ne (@($dv) -join '|')) { $out[$k] = $a }
    } elseif ($dv -is [bool]) {
      if ([bool]$v -ne [bool]$dv) { $out[$k] = [bool]$v }
    } else {
      if ([int]$v -ne [int]$dv) { $out[$k] = [int]$v }
    }
  }
  $payload = [ordered]@{ version = $SyncTogglesVersion; values = $out }
  $f = Get-SyncTogglesPath $DshHome
  $dir = Split-Path -Parent $f
  if ($dir -and -not (Test-Path -LiteralPath $dir)) { New-Item -ItemType Directory -Path $dir -Force | Out-Null }
  [IO.File]::WriteAllText($f, ($payload | ConvertTo-Json -Depth 6), (New-Object Text.UTF8Encoding($false)))
  Reset-SyncToggleCache
  return $f
}

# 二进制判定：统一入口，避免 .zstd 这类压缩流在文本归一化里失真
function Test-SyncBinaryPath([string]$path, $T) {
  $exts = Get-SyncToggleList $T 'compare.binaryExts'
  $e = [IO.Path]::GetExtension($path).ToLower()
  if (-not $e) { return $false }
  return ($exts -contains $e)
}

# 镜像删除前的统一闸门：开关 + 「被规则挡掉的不算删除」
# $Blocked 为 $true 表示这个 rel 在本次枚举里被忽略规则/体积/凭据嗅探挡下（不是真的不在本机）
function Test-SyncMirrorAllowed($T, [string]$ToggleId, [bool]$Blocked) {
  if (-not (Test-SyncToggle $T $ToggleId)) { return $false }
  if ($Blocked -and (Test-SyncToggle $T 'mirror.respectRules')) { return $false }
  return $true
}

# ============================================================
# 开关随同步走（0.4.28）
# -----------------------------------------------------------
# 问题：config-sync-scope.json / config-sync-extra.json / config-sync-toggles.json 都在
# <DshHome> 根，**都不在仓库里** —— A 机调好的同步策略到了 B 机全是默认值，两台机器行为不一致，
# 而「两台机器同步后要完全一致」正是这套插件的目的。
# 做法：sync=true 的开关（含 0.4.29 的 4 个 mirror.mnemon*）导出成仓库里的 settings\config-sync-toggles.json，
# 拉取时反向合并回本机。sync=false 的 9 项（自检、阻断、越权检查、回退）是本机策略，不跨机。
# ============================================================
$SyncToggleSyncIds = @(
  'compare.deepVerify', 'compare.fastPath', 'compare.binaryRawHash', 'compare.binaryExts',
  'compare.hybridMode', 'compare.fastPathExts',
  'mirror.workspace', 'mirror.session', 'mirror.skills', 'mirror.pluginData', 'mirror.extra',
  'mirror.respectRules', 'mirror.deleteCloud',
  'limits.pluginDataMaxFiles', 'limits.pluginDataMaxDepth', 'limits.truncationNotice',
  'limits.defaultWorkspaceFiles',
  'limits.sessionProjcache',
  'restore.skills', 'restore.presets', 'restore.pluginData', 'restore.extra', 'restore.mnemon',
  'mirror.mnemonRuntime', 'mirror.mnemonDocuments', 'mirror.mnemonSkills', 'mirror.mnemonMarket',
  'mnemon.validateJson', 'mnemon.crossMachineEvolution',
  'sessions.autoHideCapture', 'sessions.smArchiveAlign',
  'restore.verifyAfterWrite', 'restore.settingsSelfBackup', 'restore.pruneBackup', 'restore.verifyMaxFiles',
  'landing.contentVerify', 'landing.countCompare', 'landing.contentVerifyWorkspace', 'landing.contentVerifyMaxFiles',
  'sessions.duplicateDetect', 'sessions.captureDedup', 'sessions.applyCanonicalOnly', 'sessions.autoRepairDuplicates',
  'notices.emitSkipped', 'notices.summaryIncludeLanding', 'notices.maxPerGroup', 'notices.backgroundStatusCache',
  'bundle.enabled', 'bundle.includeSlots', 'bundle.excludeSlots', 'bundle.autoRelease', 'bundle.minFiles', 'bundle.targetMB', 'bundle.hardMB', 'bundle.autoDetect'
  'safety.conflictBackupHash', 'safety.fingerprintFull', 'safety.cleanupGitHistoryOnPushFailure',
  # 0.4.87 重启场景开关：总开关 + 6 个场景开关（schema 均 sync=true）
  'restart.master', 'restart.autoPull', 'restart.autoPush', 'restart.manualPull', 'restart.manualPush', 'restart.emptyPull', 'restart.restore',
  # 0.4.94 排除名单开关（schema 均 sync=true）
  'exclude.conversationsFiles', 'exclude.repoPaths', 'exclude.pluginDataPatterns', 'exclude.pluginDataSkipDirs', 'exclude.pluginDataMaxFileBytes'
)

# ---- mnemon 子目录 → 开关映射（capture / apply 共用，0.4.29）----
# 4 个开关把 mnemon 目录切成 4 块；未归类的根文件（README / index 等）默认同步，避免丢内容。
function Get-MnemonToggleId([string]$rel) {
  $r = ([string]$rel) -replace '/', '\'
  if ($r -match '^(runtime|data|state)(\\|$)') { return 'mirror.mnemonRuntime' }
  if ($r -match '^documents(\\|$)') { return 'mirror.mnemonDocuments' }
  if ($r -match '^skills\\(trajectories|versions)(\\|$)') { return 'mirror.mnemonSkills' }
  if ($r -match '^skills\\evals\.json$') { return 'mirror.mnemonSkills' }
  if (@('ledger.json', 'preferences.json', 'auto-adoption-budget.json') -contains $r) { return 'mirror.mnemonSkills' }
  if ($r -match '^skills\\(ledger|preferences|auto-adoption-budget)\.json$') { return 'mirror.mnemonSkills' }
  if ($r -match '^skills\\market(\\|$)') { return 'mirror.mnemonMarket' }
  return $null
}
function Test-MnemonRelEnabled($T, [string]$rel, [string]$AppRoot = '', [string]$DshHome = '') {
  # 0.4.31 薄兼容封装：保留旧调用点，内部转调通用分区判定（registry 优先，缺文件走内置 mnemon 规则）。
  return (Test-PluginRelEnabled $T (Get-PluginRegistry $AppRoot $DshHome) 'mnemon' $rel)
}

# ---------- 通用插件分区开关注册表（0.4.31） ----------
# registry 是声明文件：新插件加分区开关只需在 registry.json 加 partition、在 toggles-schema.json 加 toggle，
# ps1 侧通用函数读 match 规则，不改 toggle 默认值机制。
$script:PluginRegistryCache = $null
$script:PluginRegistryCacheKey = ''

function Get-PluginRegistryPath([string]$AppRoot, [string]$DshHome = '') {
  $local = ''
  if ($AppRoot) { $local = Join-Path $AppRoot 'plugin-toggle-registry.json' }
  if ($local -and (Test-Path -LiteralPath $local)) { return $local }
  $homeDir = $DshHome
  if (-not $homeDir -and $script:SyncNoticeHome) { $homeDir = $script:SyncNoticeHome }
  if (-not $homeDir -and $env:USERPROFILE) { $homeDir = Join-Path $env:USERPROFILE '.dsh' }
  if ($homeDir -and (Test-Path -LiteralPath $homeDir)) {
    try {
      $hits = @(Get-ChildItem -LiteralPath (Join-Path $homeDir 'profiles') -Directory -Filter '*' -ErrorAction SilentlyContinue |
        ForEach-Object { Join-Path $_.FullName 'node_modules\dsh-config-sync-plugin\plugin-toggle-registry.json' } |
        Where-Object { Test-Path -LiteralPath $_ })
      if ($hits.Count -gt 0) { return $hits[0] }
    } catch { }
  }
  if ($local) { return $local }
  return ''
}

function Get-PluginRegistry([string]$AppRoot, [string]$DshHome = '', [switch]$Refresh) {
  $path = Get-PluginRegistryPath $AppRoot $DshHome
  $key = $path + '|' + $(if ($path -and (Test-Path -LiteralPath $path)) { [string](Get-Item -LiteralPath $path).LastWriteTimeUtc.Ticks } else { '0' })
  if (-not $Refresh -and $script:PluginRegistryCache -and $script:PluginRegistryCacheKey -eq $key) { return $script:PluginRegistryCache }
  $empty = [pscustomobject]@{ version = 1; plugins = @() }
  # 没有 registry 文件时退回内置 mnemon 规则（与旧 Get-MnemonToggleId 完全等价），
  # 保证老插件包/隔离沙箱里 0.4.29 的 mnemon 分区行为不变。
  $builtinMnemon = [pscustomobject]@{
    id = 'mnemon'; dataDirToken = '{{APP_ROOT}}/mnemon'; group = 'mnemon'
    partitions = @(
      [pscustomobject]@{ toggleId = 'mirror.mnemonRuntime'; match = @('^(runtime|data|state)(\\|$)') },
      [pscustomobject]@{ toggleId = 'mirror.mnemonDocuments'; match = @('^documents(\\|$)') },
      [pscustomobject]@{ toggleId = 'mirror.mnemonSkills'; match = @('^skills\\(trajectories|versions)(\\|$)', '^skills\\evals\.json$', '^ledger\.json$', '^preferences\.json$', '^auto-adoption-budget\.json$', '^skills\\(ledger|preferences|auto-adoption-budget)\.json$') },
      [pscustomobject]@{ toggleId = 'mirror.mnemonMarket'; match = @('^skills\\market(\\|$)') }
    )
  }
  if (-not $path -or -not (Test-Path -LiteralPath $path)) {
    $builtin = [pscustomobject]@{ version = 1; plugins = @($builtinMnemon) }
    $script:PluginRegistryCache = $builtin
    $script:PluginRegistryCacheKey = $key
    return $builtin
  }
  try {
    $raw = Get-Content -LiteralPath $path -Raw -Encoding UTF8
    $obj = $null
    if ($raw -and $raw.Trim()) { $obj = $raw | ConvertFrom-Json }
    if (-not $obj -or -not $obj.plugins) { throw 'registry 缺 plugins 字段' }
    $plugins = @()
    foreach ($p in @($obj.plugins)) {
      if (-not $p -or -not $p.id -or -not $p.dataDirToken) { continue }
      $parts = @()
      foreach ($pt in @($p.partitions)) {
        if (-not $pt -or -not $pt.toggleId -or -not $pt.match) { continue }
        $regexes = @()
        foreach ($m in @($pt.match)) {
          if (-not $m) { continue }
          try { [void][regex]::new([string]$m); $regexes += [string]$m } catch { Warn ('插件 ' + $p.id + ' 的分区正则非法，跳过该条：' + $m) }
        }
        if ($regexes.Count -gt 0) { $parts += [pscustomobject]@{ toggleId = [string]$pt.toggleId; match = $regexes } }
      }
      $plugins += [pscustomobject]@{ id = [string]$p.id; dataDirToken = [string]$p.dataDirToken; group = [string]$(if ($p.group) { $p.group } else { $p.id }); partitions = $parts }
    }
    $reg = [pscustomobject]@{ version = [int]$(if ($obj.version) { $obj.version } else { 1 }); plugins = $plugins }
    $script:PluginRegistryCache = $reg
    $script:PluginRegistryCacheKey = $key
    return $reg
  } catch {
    Warn ('plugin-toggle-registry.json 解析失败，按默认放行：' + $_.Exception.Message)
    $script:PluginRegistryCache = $empty
    $script:PluginRegistryCacheKey = $key
    return $empty
  }
}

function Reset-PluginRegistryCache { $script:PluginRegistryCache = $null; $script:PluginRegistryCacheKey = '' }

function Get-PluginPartitionToggleId($reg, [string]$pluginId, [string]$rel) {
  if (-not $reg -or -not $reg.plugins -or -not $pluginId -or -not $rel) { return '' }
  $r = ([string]$rel).Replace('/', '\')
  foreach ($p in @($reg.plugins)) {
    if ([string]$p.id -ne $pluginId) { continue }
    foreach ($pt in @($p.partitions)) {
      foreach ($m in @($pt.match)) {
        try { if ($r -match $m) { return [string]$pt.toggleId } } catch { }
      }
    }
    return ''
  }
  return ''
}

function Test-PluginRelEnabled($T, $reg, [string]$pluginId, [string]$rel) {
  $id = Get-PluginPartitionToggleId $reg $pluginId $rel
  if (-not $id) { return $true }
  # 新插件的分区开关只在 registry + toggles-schema 里声明，未必写进 $SyncToggleDefaults；
  # Test-SyncToggle 对未知 id 会取 [bool]$null = $false，导致整段被误判为「关闭」而漏同步。
  # 未知 id（默认值表与本机值表都没有）按「默认放行」处理，显式写 false 仍然生效。
  $hasDefault = $false
  $hasValue = $false
  try { $hasDefault = $SyncToggleDefaults.Contains($id) } catch { $hasDefault = $false }
  try { if ($T) { $hasValue = $T.Contains($id) } } catch { $hasValue = $false }
  if (-not $hasDefault -and -not $hasValue) { return $true }
  return (Test-SyncToggle $T $id)
}

function Resolve-PluginDataDirs($reg, [string]$AppRoot, [string]$DshHome, [string]$WorkspaceHome, [switch]$AllowMissing) {
  $out = New-Object System.Collections.ArrayList
  if (-not $reg -or -not $reg.plugins) { return @() }
  $roots = Get-SyncRoots $DshHome $AppRoot $WorkspaceHome
  foreach ($p in @($reg.plugins)) {
    $token = [string]$p.dataDirToken
    if ($token -notmatch '^\{\{(APP_ROOT|DSH_HOME|WORKSPACE_HOME)\}\}(/|$)') {
      Warn ('插件 ' + $p.id + ' 的 dataDirToken 不是白名单 token，跳过：' + $token)
      continue
    }
    $expanded = Expand-TokenText $token $roots
    $miss = @(Get-MissingTokens $expanded)
    if ($miss.Count -gt 0 -or $expanded -match '\{\{') {
      Warn ('插件 ' + $p.id + ' 的 dataDirToken 展开后仍有占位符，跳过：' + $token)
      continue
    }
    $src = $expanded.Replace('/', $BS).TrimEnd('\')
    if (-not (Test-Path -LiteralPath $src)) {
      # apply 端目标目录往往还不存在（首次拉取），必须允许它作为候选返回，由还原段 New-Item 创建；
      # capture 端源目录不存在则确实没有数据可抓，Warn + 跳过。
      if (-not $AllowMissing) {
        Warn ('插件 ' + $p.id + ' 的 dataDir 不存在，跳过：' + $src)
        continue
      }
    }
    [void]$out.Add([pscustomobject]@{ id = [string]$p.id; src = $src; group = [string]$p.group })
  }
  return @($out)
}

function Get-CordisDataDirs([string]$patchPath) {
  $out = New-Object System.Collections.ArrayList
  if (-not $patchPath -or -not (Test-Path -LiteralPath $patchPath)) { return @() }
  try {
    $lines = @(Get-Content -LiteralPath $patchPath -Encoding UTF8)
    $id = ''
    for ($i = 0; $i -lt $lines.Count; $i++) {
      $line = [string]$lines[$i]
      if ($line -match '^\s*-\s*id:\s*(.+?)\s*$') {
        $id = $matches[1].Trim().Trim('"', "'")
        continue
      }
      if ($id -and $line -match '^\s*dataDir:\s*(.+?)\s*$') {
        $dir = $matches[1].Trim().Trim('"', "'")
        if ($dir) { [void]$out.Add([pscustomobject]@{ id = $id; dataDir = $dir }) }
        $id = ''
      }
    }
  } catch { Warn ('解析 cordis.patch.yml 的 dataDir 失败：' + $_.Exception.Message) }
  return @($out)
}

function Get-SyncTogglesRepoPath([string]$RepoRoot) { return (Join-Path $RepoRoot 'settings\config-sync-toggles.json') }

# 把本机生效值导出到仓库（只写 sync=true 的项，写全量值而不是差量：
# 差量文件在另一台机器上叠加到它自己的默认值上会算出不同结果）
function Export-SyncTogglesToRepo([string]$DshHome, [string]$RepoRoot) {
  if (-not $DshHome -or -not $RepoRoot) { return 0 }
  $T = Get-SyncToggles $DshHome
  $out = [ordered]@{}
  foreach ($id in $SyncToggleSyncIds) {
    if (-not $T.Contains($id)) { continue }
    $out[$id] = $T[$id]
  }
  $payload = [ordered]@{ version = $SyncTogglesVersion; syncedAt = (Get-Date).ToString('o'); values = $out }
  $f = Get-SyncTogglesRepoPath $RepoRoot
  $dir = Split-Path -Parent $f
  if ($dir -and -not (Test-Path -LiteralPath $dir)) { New-Item -ItemType Directory -Path $dir -Force | Out-Null }
  $json = $payload | ConvertTo-Json -Depth 6
  $old = ''
  if (Test-Path -LiteralPath $f) { try { $old = [IO.File]::ReadAllText($f) } catch { $old = '' } }
  if ($old -and (($old -replace "`r`n", "`n") -eq ($json -replace "`r`n", "`n"))) { return 0 }
  [IO.File]::WriteAllText($f, $json, (New-Object Text.UTF8Encoding($false)))
  return $SyncToggleSyncIds.Count
}

# 从仓库合并回本机（sync=true 的项以仓库为准，本机 sync=false 的项一律不动）
function Import-SyncTogglesFromRepo([string]$DshHome, [string]$RepoRoot) {
  if (-not $DshHome -or -not $RepoRoot) { return 0 }
  $f = Get-SyncTogglesRepoPath $RepoRoot
  if (-not (Test-Path -LiteralPath $f)) { return 0 }
  $repoBag = $null
  try {
    $obj = Get-Content -LiteralPath $f -Raw -Encoding utf8 | ConvertFrom-Json
    if ($null -ne $obj.PSObject.Properties['values']) { $repoBag = $obj.values }
    elseif ($null -ne $obj.PSObject.Properties['toggles']) { $repoBag = $obj.toggles }
  } catch {
    Warn ('仓库里的 settings\config-sync-toggles.json 解析失败，跳过开关同步：' + $_.Exception.Message)
    return 0
  }
  if (-not $repoBag) { return 0 }
  $cur = Get-SyncToggles $DshHome
  $merged = [ordered]@{}
  foreach ($k in $SyncToggleDefaults.Keys) { $merged[$k] = $cur[$k] }
  $n = 0
  foreach ($p in $repoBag.PSObject.Properties) {
    $id = [string]$p.Name
    if ($SyncToggleSyncIds -notcontains $id) { continue }
    if (-not $merged.Contains($id)) { continue }
    $dv = $SyncToggleDefaults[$id]
    $raw = $p.Value
    if ($dv -is [bool]) {
      if ($null -eq $raw) { continue }
      $merged[$id] = [bool]$raw
    } elseif ($dv -is [int] -or $dv -is [long]) {
      $nv = 0
      if (-not [int64]::TryParse([string]$raw, [ref]$nv)) { continue }
      $lo = 0; $hi = [int64]::MaxValue
      if ($SyncToggleRanges.ContainsKey($id)) { $lo = [int64]$SyncToggleRanges[$id][0]; $hi = [int64]$SyncToggleRanges[$id][1] }
      if ($nv -lt $lo) { $nv = $lo }
      if ($nv -gt $hi) { $nv = $hi }
      $merged[$id] = [int]$nv
    } elseif ($dv -is [array]) {
      if ($raw -is [array]) { $merged[$id] = @($raw | ForEach-Object { [string]$_ } | Where-Object { $_ }) }
      elseif ($null -ne $raw -and [string]$raw) { $merged[$id] = @([string]$raw) }
    } else {
      $merged[$id] = $raw
    }
    $n++
  }
  if ($n -eq 0) { return 0 }
  # 只写「与默认不同」的项，保持本机文件干净；sync=false 的项已经在 $cur 里被保留
  $changed = 0
  foreach ($id in $SyncToggleDefaults.Keys) {
    $dv = $SyncToggleDefaults[$id]
    $lv = $cur[$id]
    $mv = $merged[$id]
    if ($dv -is [array]) { if ((@($lv) -join '|') -ne (@($mv) -join '|')) { $changed++ } }
    elseif ($dv -is [bool]) { if ([bool]$lv -ne [bool]$mv) { $changed++ } }
    else { if ([int]$lv -ne [int]$mv) { $changed++ } }
  }
  Save-SyncToggles $DshHome $merged | Out-Null
  return $changed
}

# ============================================================
# 内置运行时链接修复
# -----------------------------------------------------------
# 现象：插件页点「卸载」或装新插件时报
#   Cannot find module '<AppRoot>\resources\runtime\primary-runtime\dependencies\pnpm\bin\pnpm.mjs'
# 原因：客户端把内置运行时实际放在 <DshHome>\dsh-runtimes\dsh-primary-runtime，
#       而装卸插件时的 pnpm 调用拼的却是安装目录下的 resources\runtime\primary-runtime。
#       客户端升级会重建 resources\runtime（清空它），链接就此消失，之后所有
#       link: 型插件的装卸都会失败（插件本体没坏，是 pnpm 找不到）。
# 做法：每次 apply 幂等补回一次 junction。只建、不删、不覆盖已有真实目录。
# ============================================================
function Test-PrimaryRuntimeBootstrap([string]$dshHome) {
  $root = Join-Path $dshHome 'dsh-runtimes\dsh-primary-runtime'
  $need = @(
    'dependencies\node\bin\node.exe',
    'dependencies\python\python.exe',
    'dependencies\python\python312.dll'
  )
  $missing = @()
  foreach ($rel in $need) {
    if (-not (Test-Path -LiteralPath (Join-Path $root $rel) -PathType Leaf)) { $missing += $rel }
  }
  return [pscustomobject]@{ Ready = ($missing.Count -eq 0); Root = $root; Missing = $missing }
}

function Repair-PrimaryRuntimeLink([string]$appRoot, [string]$dshHome) {
  if (-not $appRoot -or -not $dshHome) { return }
  $target     = Join-Path $dshHome 'dsh-runtimes\dsh-primary-runtime'
  $targetProbe = Join-Path $target 'dependencies\pnpm\bin\pnpm.mjs'
  $link       = Join-Path $appRoot 'resources\runtime\primary-runtime'
  $linkProbe  = Join-Path $link 'dependencies\pnpm\bin\pnpm.mjs'

  # 判据只认「能不能解析出 pnpm.mjs」，不比路径字符串：
  # $dshHome 可能传成 8.3 短名（如 ADMINI~1），而 junction 的 Target 是长名，
  # 字符串一比就误判成「指向别处」，白报一次告警。
  if (Test-Path -LiteralPath $link) {
    if (Test-Path -LiteralPath $linkProbe) {
      Ok '内置运行时链接已就绪'
      $rtBoot = Test-PrimaryRuntimeBootstrap $dshHome
      if (-not $rtBoot.Ready) { Warn ("内置运行时引导三件套不完整，缺少：" + ($rtBoot.Missing -join ', ')) }
      return
    }
    $item = Get-Item -LiteralPath $link -Force
    if ($item.LinkType -and $item.Target) {
      Warn ("内置运行时链接在，但取不到 pnpm.mjs（指向 " + [string](@($item.Target)[0]) + "）；本次不动，需人工确认")
    } else {
      Warn ("客户端自带运行时目录存在，但里面没有 pnpm.mjs（" + $link + "）；本次不动，若装卸插件失败请检查客户端安装是否完整")
    }
    return
  }

  # 探针必须落到 pnpm.mjs 本身：只看目录存在会误判「运行时齐了」，而客户端真正 require 的是这个文件
  if (-not (Test-Path -LiteralPath $targetProbe)) {
    Warn ("本机没有可用的内置运行时（" + $target + "），跳过链接修复；插件装卸仍会失败，先让客户端把运行时装好")
    return
  }
  $rtBoot = Test-PrimaryRuntimeBootstrap $dshHome
  if (-not $rtBoot.Ready) { Warn ("内置运行时引导三件套不完整，缺少：" + ($rtBoot.Missing -join ', ')) }

  $parent = Split-Path -Parent $link
  if (-not (Test-Path -LiteralPath $parent)) {
    Warn ("缺少 " + $parent + "（客户端目录结构有变？），跳过运行时链接修复")
    return
  }

  try {
    New-Item -ItemType Junction -Path $link -Target $target -ErrorAction Stop | Out-Null
    Ok ("已补回内置运行时链接：" + $link + " -> " + $target)
  } catch {
    Warn ("补内置运行时链接失败：" + $_.Exception.Message + "；可手动执行：cmd /c mklink /J `"" + $link + "`" `"" + $target + "`"")
  }
}

# ---------- 远端地址 → 主机名 / 认证自检提示（0.3.27）----------
<#
  插件不挑平台：远端地址只校验「写法」（git@host:path / ssh:// / https://），
  Gitee、GitHub、GitLab、自建 Gitea 走的是同一套 fetch/push/pull。
  这两个函数只解决「报错文案」：以前自检提示写死 ssh -T git@gitee.com，
  用 GitHub/GitLab 的人照着敲会连到错的主机；现在按 origin 的真实主机名现算。
#>
function Get-RemoteHost([string]$Url) {
  if ([string]::IsNullOrWhiteSpace($Url)) { return '' }
  $u = $Url.Trim()
  if ($u -match '^ssh://(?:[^@/]+@)?([^/:]+)') { return $Matches[1] }   # ssh://git@host:22/owner/repo.git
  if ($u -match '^[^@/\s]+@([^:/\s]+):')        { return $Matches[1] }   # git@host:owner/repo.git
  if ($u -match '^https?://([^/]+)')            { return $Matches[1] }   # https://host/owner/repo.git
  return ''
}

<#
  HTTPS 地址没有 SSH 自检这一说：凭据走 Git 凭据管理器（GCM）或 URL 里的 token；
  只有 SSH 地址才给 ssh -T git@<host>。
#>
function Get-RemoteAuthHint([string]$Url) {
  $hostName = Get-RemoteHost $Url
  if ($Url -match '^https?://') {
    if ($hostName) { return ("先确认 " + $hostName + " 的 HTTPS 凭据（Git 凭据管理器里的账号/私人令牌）：git ls-remote --heads origin") }
    return '先确认 HTTPS 凭据（Git 凭据管理器里的账号/私人令牌）：git ls-remote --heads origin'
  }
  if ($hostName) { return ("先自检 SSH：ssh -T git@" + $hostName) }
  return '先自检 SSH：用 origin 里的真实主机名（ssh -T git@<host>）'
}

<#
  提交前先探一次远端凭据（issue #3 的第二个观察）。

  真实事故：**没有可用凭据**的机器上，git 想打开控制台设备 CON 让用户输用户名；
  进程没有 console 时，Git for Windows 会在**当前工作目录创建一个名为 CON 的普通文件**
  （内容就是 "Username for 'https://github.com'..."）。之后 `git add -A` 报
  `fatal: unable to stat 'CON': No such file or directory`，把后续所有 push 卡死在提交阶段 ——
  一次「连不上云端」的失败，升级成「仓库里留了个删不掉的怪文件」。

  两道防线：
    ① 进 git add 之前先 `ls-remote --heads origin`：失败就明确说「本机缺凭据」，
       不去动索引（此时仓库状态仍是干净的，用户配好凭据重跑即可）。
    ② 顺手清掉历史遗留的 CON 文件（`\\?\` 路径才能删，普通 Remove-Item 会打不开）。

  返回 [ordered]@{ Ok; Skipped; Reason; Purged }
#>
function Test-GitRemoteAuth {
  param(
    [string]$RepoRoot,
    [string]$GitExe = '',
    [int]$TimeoutSeconds = 25
  )
  $res = [ordered]@{ Ok = $false; Skipped = $true; Reason = ''; Purged = @() }
  if (-not $RepoRoot) { $res.Reason = '没有仓库路径'; return $res }
  if (-not $GitExe) { $GitExe = Get-GitExe }
  if (-not $GitExe) { $res.Reason = '找不到 git.exe'; return $res }

  # ② 先清 CON 遗留：它会让 add 直接失败，而且普通路径删不掉（\\?\ 才打得开）。
  # 坑：`Test-Path -LiteralPath <repo>\CON` 对这种设备名一律返回 False（哪怕文件真在），
  # 所以必须用 .NET 枚举看名字，再用 [IO.File]::Delete + \\?\ 前缀删（实测这三步都可行）。
  $weirdNames = @('CON', 'con', 'NUL', 'nul', 'AUX', 'aux', 'PRN', 'prn', 'COM1', 'LPT1')
  try {
    foreach ($f in @([IO.Directory]::EnumerateFiles((Get-LongPathSafe $RepoRoot), '*', [IO.SearchOption]::TopDirectoryOnly))) {
      $leaf = [IO.Path]::GetFileName($f)
      if ($weirdNames -notcontains $leaf) { continue }
      try {
        [IO.File]::Delete((Get-LongPathSafe $f))
        $res.Purged += $leaf
      } catch { }
    }
  } catch { }

  $remote = ''
  try {
    $remote = (& "$env:ComSpec" /c ('"' + $GitExe + '" -C "' + $RepoRoot + '" remote get-url origin 2>nul') | Out-String).Trim()
  } catch { }
  if (-not $remote) { $res.Reason = '仓库没有 origin'; return $res }

  # ① 探一次（ls-remote 只读，不写本地 refs，失败也不留半截状态）
  $job = Start-Job -ScriptBlock {
    param($g, $r)
    $o = (& "$env:ComSpec" /c ('"' + $g + '" -C "' + $r + '" ls-remote --heads origin 2>&1') | Out-String)
    [pscustomobject]@{ Code = $LASTEXITCODE; Out = $o }
  } -ArgumentList $GitExe, $RepoRoot
  $done = $job | Wait-Job -Timeout $TimeoutSeconds
  if (-not $done) {
    Stop-Job $job -ErrorAction SilentlyContinue
    Remove-Job $job -Force -ErrorAction SilentlyContinue
    $res.Reason = ('ls-remote 超过 {0} 秒没返回（网络或凭据交互卡住）' -f $TimeoutSeconds)
    return $res
  }
  $r = @(Receive-Job $job -ErrorAction SilentlyContinue)
  Remove-Job $job -Force -ErrorAction SilentlyContinue
  $code = if ($r.Count -gt 0) { [int]$r[0].Code } else { 1 }
  $out = if ($r.Count -gt 0) { [string]$r[0].Out } else { '' }
  if ($code -eq 0) { $res.Ok = $true; $res.Skipped = $false; return $res }
  $res.Skipped = $false
  $tail = ($out -split "`n" | Where-Object { $_.Trim() } | Select-Object -Last 2) -join ' / '
  $res.Reason = ('ls-remote 退出码 {0}：{1}' -f $code, $tail)
  return $res
}

# ---------- 跨机路径根（0.3.30 起） ----------
# 两台机器的客户端装在哪、.dsh 在哪、工作区根在哪，通常都不一样。仓库里凡是这些根下面的
# 绝对路径一律存成占位符，落地时再展开成本机值：
#   {{APP_ROOT}}       客户端安装目录
#   {{DSH_HOME}}       ~\.dsh
#   {{WORKSPACE_HOME}} 工作区根
#   {{ROOT:<key>}}     用户自选目录（ComfyUI 模型目录、mihomo 之类），键值由用户在面板里确认一次
# 仓库里一律用正斜杠（{{APP_ROOT}}/xxx），JSON 里不会出现 \ 转义问题，PowerShell / Node 也都认。
function Get-SyncRootsPath([string]$DshHome) { return (Join-Path $DshHome 'config-sync-roots.json') }
function Get-PendingPathsPath([string]$DshHome) { return (Join-Path $DshHome 'config-sync-pending-paths.json') }

function ConvertTo-FwdPath([string]$p) {
  if (-not $p) { return '' }
  return $p.Replace('\', '/')
}

# 同一个路径在文本里可能出现成 4 种写法（原样 / JSON 双反斜杠 / 正斜杠 / JSON 转义斜杠）
function Get-PathVariants([string]$p) {
  if (-not $p) { return @() }
  $bs = [string][char]92
  $out = New-Object System.Collections.ArrayList
  [void]$out.Add($p)
  [void]$out.Add($p.Replace($bs, $bs + $bs))
  [void]$out.Add($p.Replace($bs, '/'))
  [void]$out.Add($p.Replace($bs, $bs + '/'))
  return @($out | Where-Object { $_ })
}

function Get-SyncRoots([string]$DshHome, [string]$AppRoot = '', [string]$WorkspaceHome = '') {
  $o = [ordered]@{
    version       = 2
    appRoot       = ''
    dshHome       = $DshHome
    workspaceHome = ''
    dataRoot      = ''
    dataRootSource = ''
    custom        = [ordered]@{}
    confirmed     = @()
    updatedAt     = ''
  }
  $f = Get-SyncRootsPath $DshHome
  if (Test-Path -LiteralPath $f) {
    try {
      $j = Get-Content -LiteralPath $f -Raw -Encoding utf8 | ConvertFrom-Json
      if ($j.appRoot) { $o.appRoot = [string]$j.appRoot }
      if ($j.dshHome) { $o.dshHome = [string]$j.dshHome }
      if ($j.workspaceHome) { $o.workspaceHome = [string]$j.workspaceHome }
      # 0.5.02：dataRoot 是本机数据根（工作区 + 记忆），与 workspaceHome 双键同值；老面板丢键时靠它恢复
      if ($null -ne $j.PSObject.Properties['dataRoot']) { $o.dataRoot = [string]$j.dataRoot }
      if ($null -ne $j.PSObject.Properties['dataRootSource']) { $o.dataRootSource = [string]$j.dataRootSource }
      if ($j.custom) { foreach ($k in @($j.custom.PSObject.Properties.Name | Where-Object { $_ })) { $o.custom[$k] = [string]$j.custom.$k } }
      if ($j.confirmed) { $o.confirmed = @($j.confirmed) }
      $o.updatedAt = [string]$j.updatedAt
    } catch { }
  }
  # roots.json 是用户确认过的值，优先；没有才用本次探测/传参
  if (-not $o.appRoot -and $AppRoot) { $o.appRoot = $AppRoot }
  if (-not $o.workspaceHome -and $o.dataRoot) { $o.workspaceHome = $o.dataRoot }
  if (-not $o.dataRoot -and $o.workspaceHome) { $o.dataRoot = $o.workspaceHome }
  if (-not $o.workspaceHome -and $WorkspaceHome) { $o.workspaceHome = $WorkspaceHome }
  # 用户主目录也能自动探测，不用问人：有些配置把工作区建在 Documents\deepseek-harness 下，
  # 那个路径既不在安装目录也不在 .dsh / 工作区根里，不归一就会把老机器的用户名带过去。
  if (-not $o.custom.Contains('userHome')) { $o.custom['userHome'] = [string]$env:USERPROFILE }
  return [pscustomobject]$o
}

function Save-SyncRoots([string]$DshHome, $roots) {
  $roots.updatedAt = (Get-Date).ToString('s')
  $f = Get-SyncRootsPath $DshHome
  # 0.5.02：dataRoot / dataRootSource / migrateDefaultWorkspace / compat 必须原样保留——
  # 面板保存路径时会整份重写 roots.json，丢掉 dataRoot 就等于把用户选的数据根清空。
  $prevDataRoot = ''; $prevSource = ''; $prevMigrate = $null; $prevCompat = $null
  if (Test-Path -LiteralPath $f) {
    try {
      $e = Get-Content -LiteralPath $f -Raw -Encoding utf8 | ConvertFrom-Json
      if ($null -ne $e.PSObject.Properties['dataRoot']) { $prevDataRoot = [string]$e.dataRoot }
      if ($null -ne $e.PSObject.Properties['dataRootSource']) { $prevSource = [string]$e.dataRootSource }
      if ($null -ne $e.PSObject.Properties['migrateDefaultWorkspace']) { $prevMigrate = [bool]$e.migrateDefaultWorkspace }
      if ($null -ne $e.PSObject.Properties['compat']) { $prevCompat = $e.compat }
    } catch { }
  }
  $j = [ordered]@{
    version       = 2
    appRoot       = [string]$roots.appRoot
    dshHome       = [string]$roots.dshHome
    workspaceHome = [string]$roots.workspaceHome
    dataRoot      = $(if ($null -ne $roots.PSObject.Properties['dataRoot'] -and $roots.dataRoot) { [string]$roots.dataRoot } elseif ($prevDataRoot) { $prevDataRoot } else { [string]$roots.workspaceHome })
    dataRootSource = $(if ($null -ne $roots.PSObject.Properties['dataRootSource'] -and $roots.dataRootSource) { [string]$roots.dataRootSource } elseif ($prevSource) { $prevSource } else { 'panel' })
    custom        = $(if ($roots.custom) { $roots.custom } else { [ordered]@{} })
    confirmed     = @($roots.confirmed)
    updatedAt     = $roots.updatedAt
  }
  if ($null -ne $prevMigrate) { $j['migrateDefaultWorkspace'] = $prevMigrate }
  if ($null -ne $prevCompat) { $j['compat'] = $prevCompat }
  Write-TextAtomic $f (($j | ConvertTo-Json -Depth 8) + "`n")
  return $f
}

# 本机路径 → 占位符（capture 用）。长根先替换，避免根互相包含时替换错位。
function ConvertTo-TokenText([string]$text, $roots) {
  if (-not $text) { return $text }
  $items = New-Object System.Collections.ArrayList
  if ($roots.appRoot -and $roots.appRoot.Length -ge 3) { [void]$items.Add(@{ Token = '{{APP_ROOT}}'; Value = [string]$roots.appRoot }) }
  if ($roots.workspaceHome -and $roots.workspaceHome.Length -ge 5) { [void]$items.Add(@{ Token = '{{WORKSPACE_HOME}}'; Value = [string]$roots.workspaceHome }) }
  if ($roots.dshHome -and $roots.dshHome.Length -ge 5) { [void]$items.Add(@{ Token = '{{DSH_HOME}}'; Value = [string]$roots.dshHome }) }
  if ($roots.custom) {
    if ($roots.custom -is [System.Collections.IDictionary]) {
      # capture 传进来的 custom 是有序字典（键就是真实的 userHome 之类），不能走 PSObject.Properties
      foreach ($k in @($roots.custom.Keys)) {
        $v = [string]($roots.custom[$k])
        if ($k -and $v -and $v.Length -ge 3) { [void]$items.Add(@{ Token = ('{{ROOT:' + $k + '}}'); Value = $v }) }
      }
    } else {
      foreach ($k in @($roots.custom.PSObject.Properties.Name | Where-Object { $_ })) {
        $v = [string]($roots.custom.PSObject.Properties[$k].Value)
        if ($v -and $v.Length -ge 3) { [void]$items.Add(@{ Token = ('{{ROOT:' + $k + '}}'); Value = $v }) }
      }
    }
  }
  $sorted = @($items | Sort-Object { $_.Value.Length } -Descending)
  foreach ($r in $sorted) {
    foreach ($v in (Get-PathVariants $r.Value)) { $text = $text.Replace($v, $r.Token) }
  }
  # 占位符后面那一段路径的分隔符统一成正斜杠：{{APP_ROOT}}\x、{{APP_ROOT}}\\x\\y 都变成 {{APP_ROOT}}/x、/y。
  # 只动紧跟在占位符后面的那一段（到引号/逗号/空白为止），不碰 JSON 里别的字符串。
  $text = [regex]::Replace($text, '(\{\{(?:APP_ROOT|DSH_HOME|WORKSPACE_HOME|ROOT:[A-Za-z0-9_.\-]+)\}\})((?:\\\\|\\(?!")|/)(?:\\(?!")|[^\\"\s,;:}{\[\]])*)', { param($m) $m.Groups[1].Value + ($m.Groups[2].Value.Replace('\\', '/').Replace('\', '/')) })
  # 自选目录的占位符没配值时会原样留着，交给 apply 报 pending
  return $text
}

# 占位符 → 本机路径（apply 用）。值统一用正斜杠展开。
function Expand-TokenText([string]$text, $roots) {
  if (-not $text) { return $text }
  $text = $text.Replace('{{APP_ROOT}}', (ConvertTo-FwdPath ([string]$roots.appRoot)))
  $text = $text.Replace('{{WORKSPACE_HOME}}', (ConvertTo-FwdPath ([string]$roots.workspaceHome)))
  $text = $text.Replace('{{DSH_HOME}}', (ConvertTo-FwdPath ([string]$roots.dshHome)))
  if ($roots.custom) {
    if ($roots.custom -is [System.Collections.IDictionary]) {
      foreach ($k in @($roots.custom.Keys)) {
        $v = [string]($roots.custom[$k])
        if ($k -and $v) { $text = $text.Replace(('{{ROOT:' + $k + '}}'), (ConvertTo-FwdPath $v)) }
      }
    } else {
      foreach ($k in @($roots.custom.PSObject.Properties.Name | Where-Object { $_ })) {
        $v = [string]($roots.custom.PSObject.Properties[$k].Value)
        if ($v) { $text = $text.Replace(('{{ROOT:' + $k + '}}'), (ConvertTo-FwdPath $v)) }
      }
    }
  }
  return $text
}
# 文本里还剩哪些没展开的占位符（apply 用；返回去重后的 token 列表）
function Get-MissingTokens([string]$text) {
  if (-not $text) { return @() }
  $m = [regex]::Matches($text, '\{\{(APP_ROOT|DSH_HOME|WORKSPACE_HOME|ROOT:[A-Za-z0-9_.\-]+)\}\}')
  $set = @{}
  foreach ($x in $m) { $set[$x.Value] = $true }
  return @($set.Keys)
}

# 0.4.111：从 apply.ps1 提升到公共库，供 restore 写后校验与 apply 落地校验共用。
# 判断「仓库文本含 {{APP_ROOT}} 等占位符、落地文本已展开为本机路径」是否属于设计内差异：
# 两边统一经 Expand-TokenText → ConvertTo-TokenText 归一到占位符空间（并统一 LF）再比；
# 非文本、过大或仓库端不含占位符时返回 $false。
function Test-SyncTokenNormalizedEqual([string]$repoFile, [string]$localFile, $roots) {
  try {
    if ((Get-Item -LiteralPath $repoFile -Force).Length -gt 10485760) { return $false }
    if ((Get-Item -LiteralPath $localFile -Force).Length -gt 10485760) { return $false }
    $repoRaw = [IO.File]::ReadAllText($repoFile)
    if ($repoRaw -notmatch '\{\{(APP_ROOT|DSH_HOME|WORKSPACE_HOME|ROOT:[A-Za-z0-9_.\-]+)\}\}') { return $false }
    $localRaw = [IO.File]::ReadAllText($localFile)
    $repoNorm = (ConvertTo-TokenText (Expand-TokenText $repoRaw $roots) $roots) -replace "`r`n", "`n"
    $localNorm = (ConvertTo-TokenText $localRaw $roots) -replace "`r`n", "`n"
    return ($repoNorm -eq $localNorm)
  } catch { return $false }
}

function Write-PendingPaths([string]$DshHome, $items) {
  $f = Get-PendingPathsPath $DshHome
  $j = [ordered]@{ generatedAt = (Get-Date).ToString('s'); missing = @($items) }
  [IO.File]::WriteAllText($f, ($j | ConvertTo-Json -Depth 6), (New-Object Text.UTF8Encoding($false)))
  return $f
}

function Clear-PendingPaths([string]$DshHome) {
  $f = Get-PendingPathsPath $DshHome
  if (Test-Path -LiteralPath $f) { Remove-Item -LiteralPath $f -Force -ErrorAction SilentlyContinue }
}

# ============ 0.5.6-test.6：落点清单 / 预检 / 越界保护（capture 与 apply 共用） ============

# 绝对路径 → 占位符（最长前缀优先）。不在任何已知根下就原样返回绝对路径（表示不可移植）。
function ConvertTo-TokenPath([string]$Path, $Roots) {
  if (-not $Path) { return $Path }
  $p = $Path.Replace('/', '\').TrimEnd('\')
  $cands = New-Object System.Collections.ArrayList
  if ($Roots.appRoot) { [void]$cands.Add([pscustomobject]@{ t = '{{APP_ROOT}}'; v = ([string]$Roots.appRoot).Replace('/', '\').TrimEnd('\') }) }
  if ($Roots.dshHome) { [void]$cands.Add([pscustomobject]@{ t = '{{DSH_HOME}}'; v = ([string]$Roots.dshHome).Replace('/', '\').TrimEnd('\') }) }
  if ($Roots.workspaceHome) { [void]$cands.Add([pscustomobject]@{ t = '{{WORKSPACE_HOME}}'; v = ([string]$Roots.workspaceHome).Replace('/', '\').TrimEnd('\') }) }
  if ($Roots.custom -is [System.Collections.IDictionary]) {
    foreach ($k in @($Roots.custom.Keys)) {
      if ($k -and $Roots.custom[$k]) { [void]$cands.Add([pscustomobject]@{ t = ('{{ROOT:' + $k + '}}'); v = ([string]$Roots.custom[$k]).Replace('/', '\').TrimEnd('\') }) }
    }
  } elseif ($Roots.custom) {
    foreach ($k in @($Roots.custom.PSObject.Properties.Name | Where-Object { $_ })) {
      $v = [string]$Roots.custom.$k
      if ($v) { [void]$cands.Add([pscustomobject]@{ t = ('{{ROOT:' + $k + '}}'); v = $v.Replace('/', '\').TrimEnd('\') }) }
    }
  }
  $best = $null
  foreach ($c in $cands) {
    if (-not $c.v) { continue }
    if ($p -ieq $c.v -or $p.StartsWith($c.v + '\', [System.StringComparison]::OrdinalIgnoreCase)) {
      if (-not $best -or $c.v.Length -gt $best.v.Length) { $best = $c }
    }
  }
  if ($best) {
    $rest = $p.Substring($best.v.Length).TrimStart('\')
    return $(if ($rest) { $best.t + '/' + $rest.Replace('\', '/') } else { $best.t })
  }
  return $p.Replace('\', '/')
}

# 目标路径是否落在本机任一已知根内（越界 = 会写到别的盘/别人的目录，必须拒写）
function Test-PathWithinRoots([string]$Path, $Roots) {
  if (-not $Path) { return $false }
  $p = $Path.Replace('/', '\').TrimEnd('\')
  $rs = New-Object System.Collections.ArrayList
  foreach ($x in @($Roots.appRoot, $Roots.dshHome, $Roots.workspaceHome)) { if ($x) { [void]$rs.Add(([string]$x).Replace('/', '\').TrimEnd('\')) } }
  if ($Roots.custom -is [System.Collections.IDictionary]) {
    foreach ($k in @($Roots.custom.Keys)) { if ($Roots.custom[$k]) { [void]$rs.Add(([string]$Roots.custom[$k]).Replace('/', '\').TrimEnd('\')) } }
  } elseif ($Roots.custom) {
    foreach ($k in @($Roots.custom.PSObject.Properties.Name)) { $v = [string]$Roots.custom.$k; if ($v) { [void]$rs.Add($v.Replace('/', '\').TrimEnd('\')) } }
  }
  foreach ($r in $rs) {
    if ($p -ieq $r -or $p.StartsWith($r + '\', [System.StringComparison]::OrdinalIgnoreCase)) { return $true }
  }
  return $false
}

# 读仓库的落点清单（没有就是老仓库，调用方退回兼容推断）
function Get-SyncManifest([string]$RepoRoot) {
  $f = Join-Path $RepoRoot 'sync-manifest.json'
  if (-not (Test-Path -LiteralPath $f)) { return $null }
  try { return (Get-Content -LiteralPath $f -Raw -Encoding utf8 | ConvertFrom-Json) } catch { return $null }
}

# 落点表：清单里的占位符 → 本机路径。返回 $null 表示仓库没有清单。
function Get-ManifestLandings([string]$RepoRoot, $Roots) {
  $mf = Get-SyncManifest $RepoRoot
  if (-not $mf -or -not $mf.slots) { return $null }
  $out = New-Object System.Collections.ArrayList
  foreach ($s in @($mf.slots)) {
    $tgt = [string]$s.target
    $exp = $(if ($tgt) { Expand-TokenText $tgt $Roots } else { '' })
    $miss = @(Get-MissingTokens $exp)
    [void]$out.Add([pscustomobject]@{
        id            = [string]$s.id
        type          = [string]$s.type
        target        = $tgt
        expanded      = $(if ($exp) { $exp.Replace('/', '\') } else { '' })
        portable      = [bool]$s.portable
        missingTokens = $miss
        ok            = [bool]($tgt -and $miss.Count -eq 0)
        exclude       = @($s.exclude | Where-Object { $_ })
      })
  }
  return $out
}

# 源机绝对路径 → 本机路径（按源根前缀替换；替换不了返回 $null）
function Resolve-SourcePathToLocal([string]$Path, $SourceRoots, $Roots) {
  if (-not $Path -or -not $SourceRoots) { return $null }
  $p = $Path.Replace('/', '\').TrimEnd('\')
  $srcUserHome = ''
  if ($SourceRoots.PSObject.Properties['userHome']) { $srcUserHome = [string]$SourceRoots.userHome }
  $localUserHome = ''
  if ($Roots.custom -is [System.Collections.IDictionary]) { $localUserHome = [string]$Roots.custom['userHome'] }
  $map = @(
    [pscustomobject]@{ s = [string]$SourceRoots.appRoot; d = [string]$Roots.appRoot },
    [pscustomobject]@{ s = [string]$SourceRoots.dshHome; d = [string]$Roots.dshHome },
    [pscustomobject]@{ s = [string]$SourceRoots.workspaceHome; d = [string]$Roots.workspaceHome },
    [pscustomobject]@{ s = $srcUserHome; d = $localUserHome }
  )
  $best = $null
  foreach ($m in $map) {
    if (-not $m.s -or -not $m.d) { continue }
    $sv = $m.s.Replace('/', '\').TrimEnd('\')
    if ($p -ieq $sv -or $p.StartsWith($sv + '\', [System.StringComparison]::OrdinalIgnoreCase)) {
      if (-not $best -or $sv.Length -gt $best.s.Length) { $best = [pscustomobject]@{ s = $sv; d = $m.d.Replace('/', '\').TrimEnd('\') } }
    }
  }
  if (-not $best) { return $null }
  return ($best.d + $p.Substring($best.s.Length))
}

# 预检：硬缺失（写了就会错位/没地方落）与软缺失（只有兜底推导值，需显式确认）
function Test-SyncRootsPreflight($Roots, $Landings) {
  $hard = New-Object System.Collections.ArrayList
  $soft = New-Object System.Collections.ArrayList
  if (-not $Roots.appRoot) {
    [void]$hard.Add('客户端安装目录（{{APP_ROOT}}）未配置：所有 {{APP_ROOT}} 落点都无处可落，插件数据与工作区资源会整批缺失。')
  } elseif (-not (Test-Path -LiteralPath ([string]$Roots.appRoot))) {
    [void]$hard.Add('客户端安装目录不存在：' + [string]$Roots.appRoot + ' —— 落点会按这个路径创建，盘符不对请先在面板改路径。')
  }
  $srcTag = ''
  if ($Roots.PSObject.Properties['dataRootSource']) { $srcTag = [string]$Roots.dataRootSource }
  if ($srcTag -in @('derived', 'detected')) {
    [void]$soft.Add('工作区根（{{WORKSPACE_HOME}}）当前只有推导值：' + [string]$Roots.workspaceHome + '（来源 ' + $srcTag + '）。若不是你选定的位置，工作区与会话数据会落到这里。')
  }
  if ($Landings) {
    foreach ($l in @($Landings)) {
      if (-not $l.portable) { [void]$hard.Add('落点 ' + $l.id + ' 在推送端就不在任何已知根下，等于不可移植，本机无法定位。'); continue }
      if (@($l.missingTokens).Count -gt 0) { [void]$hard.Add('落点 ' + $l.id + ' 引用了本机未配置的路径 ' + (@($l.missingTokens) -join ',') + '：该项不会落地。') }
    }
  }
  return [pscustomobject]@{ hard = @($hard); soft = @($soft); ok = (@($hard).Count -eq 0) }
}

# 落点报告：写 sync-landing-report.json（面板「本次落点」卡片读它），可选同时打到控制台
function Write-SyncLandingReport([string]$DshHome, [string]$Kind, $Landings, $Preflight, $Written = @(), [bool]$Blocked = $false, [switch]$ToHost) {
  $rows = New-Object System.Collections.ArrayList
  foreach ($l in @($Landings | Where-Object { $_ })) {
    [void]$rows.Add([ordered]@{
        id            = [string]$l.id
        type          = [string]$l.type
        target        = [string]$l.target
        landing       = [string]$l.expanded
        portable      = [bool]$l.portable
        ok            = [bool]$l.ok
        missingTokens = @($l.missingTokens)
      })
  }
  $j = [ordered]@{
    generatedAt    = (Get-Date).ToString('o')
    kind           = $Kind
    blocked        = $Blocked
    manifestDriven = (@($rows).Count -gt 0)
    hard           = @($(if ($Preflight) { @($Preflight.hard) } else { @() }))
    soft           = @($(if ($Preflight) { @($Preflight.soft) } else { @() }))
    slots          = @($rows)
    written        = @($Written)
  }
  $f = Join-Path $DshHome 'sync-landing-report.json'
  try { [IO.File]::WriteAllText($f, ((($j | ConvertTo-Json -Depth 8)) -replace "`r`n", "`n"), (New-Object Text.UTF8Encoding($false))) } catch { }
  if ($ToHost) {
    $tag = $(if ($Blocked) { '未通过' } else { '通过' })
    Write-Host ('  预检：' + $tag + ('；落点 {0} 项' -f @($rows).Count))
    foreach ($r in $rows) {
      $mark = $(if ($r.ok) { '√' } else { '×' })
      $shown = $(if ($r.landing) { $r.landing } else { '(无法展开)' })
      Write-Host ('   {0} {1,-24} {2}' -f $mark, $r.id, $shown)
    }
  }
  return $f
}

# 占位符给人看的中文说明（面板「路径确认」用，apply 记 pending 时也带上）
function Get-TokenHint([string]$token) {
  switch ($token) {
    '{{APP_ROOT}}' { return '客户端安装目录（DeepSeekHarness 所在的目录）' }
    '{{DSH_HOME}}' { return '.dsh 配置目录（一般是 %USERPROFILE%\.dsh）' }
    '{{WORKSPACE_HOME}}' { return '工作区根目录（工作区都建在这下面）' }
    default {
      $key = $token -replace '^\{\{ROOT:', ''
      $key = $key -replace '\}\}$', ''
      return ('自选目录：' + $key + ' —— 这台机器上对应的路径由你来定')
    }
  }
}

# ---------- 会话日志跨机护栏（按 seq 对账，防 corrupt / seq gap）----------
# 为什么需要它：
#   会话日志（session.v4.jsonl.zstd）是 append-only 的多帧 zstd，每个事件一行、带连续 seq。
#   同步是「整文件覆盖」：capture 把本机整份拷进仓库，apply 把仓库整份铺回本机。
#   两台机器同时在同一个会话里跑，各自 append 出不同 lineage；整文件覆盖必然让其中一方的
#   事件整段消失。更糟的是「拼接」——本机文件被换成较短版本后 DSH 仍按自己的计数继续
#   append，于是「A 的前 N 条 + B 从 M 起」首尾相接，启动时报
#     corrupt session log: released v2 row N has seq gap (expected N, got M)
#   写到这一步事件已经丢了，只能人工处理。所以写入之前先做一次 seq 对账。
#
# 判据（append-only 的硬性质）：同源两份日志去掉首帧后，短的那份必然是长的那份的字节前缀。
#   take_src  源是目标的严格超集 → 覆盖（正常路径，零额外风险）
#   keep_dst  目标更全或两边相同 → 不写，绝不回退（保护「本机更新」的那一侧）
#   merge     两边各有对方没有的事件（真分叉），或目标自身已断档但能被源补齐
#             → 按 seq 求并集后写入，一个事件都不丢
#   失败      并集仍有空洞（事件真的丢了）→ 拒绝写，Warn + 记 notices，等人工介入
#
# 退路：找不到 Node/Electron 执行器、或护栏自身报错时退回原来的整文件覆盖（并 Warn）。
# 护栏是多加的一层保护，不能让没装 Node 的机器彻底同步不了。

# 会话日志文件名判定（与 DSH 的 ARTIFACT_NAMES 对齐：session.v4.jsonl.zstd / session.jsonl.zstd / session.jsonl ...）
function Test-SessionLogFile([string]$relOrName) {
  if (-not $relOrName) { return $false }
  $leaf = @(($relOrName -replace '/', '\') -split '\\')[-1]
  return ($leaf -match '^session(\.[A-Za-z0-9]+)*\.jsonl(\.zstd)?$')
}

function Get-SessionLogGuardPath([string]$scriptRoot, [string]$repoRoot) {
  # 0.4.109：权威版本在包内 ..\tools\session-log-guard.mjs（含 frame0HasBody）；
  # runtime\tools 下的旧残留（17576B）不含 frame0HasBody，排后并做版本鉴权，防止劫持首帧防护。
  $authoritative = @()
  if ($scriptRoot) { $authoritative += (Join-Path $scriptRoot '..\tools\session-log-guard.mjs') }
  if ($repoRoot) { $authoritative += (Join-Path $repoRoot 'tools\session-log-guard.mjs') }
  foreach ($p in $authoritative) {
    if (Test-Path -LiteralPath $p) { return $p }
  }
  $legacy = @()
  foreach ($base in @($scriptRoot, $repoRoot)) {
    if (-not $base) { continue }
    $legacy += (Join-Path $base 'tools\session-log-guard.mjs')
    $legacy += (Join-Path $base 'runtime\tools\session-log-guard.mjs')
  }
  foreach ($p in $legacy) {
    if (-not (Test-Path -LiteralPath $p)) { continue }
    try { if ([IO.File]::ReadAllText($p).Contains('frame0HasBody')) { return $p } } catch { }
  }
  return $null
}

# $Jobs: @( @{ Src = '<要采用的候选>'; Dst = '<当前生效的那份>'; WriteTo = '<把赢家写到哪里>' }, ... )
# 返回 [ordered]@{ Ok; Total; Take; Merge; Keep; Failed; Results; Skipped; Reason }
# 一次调用把整批会话日志跑完：一台机器几十个会话，逐个起 node 光进程启动就要好几秒。
function Invoke-SessionLogGuard {
  param(
    [object[]]$Jobs,
    [string]$AppRoot,
    [string]$ScriptRoot,
    [string]$RepoRoot,
    [string]$BackupDir
  )
  $res = [ordered]@{ Ok = $true; Total = 0; Take = 0; Merge = 0; Keep = 0; Failed = 0; Results = @(); Skipped = $true; Reason = '' }
  if (-not $Jobs -or @($Jobs).Count -eq 0) { $res.Reason = '没有需要带护栏写入的会话日志'; return $res }
  $jobs = @($Jobs)

  $helper = Get-SessionLogGuardPath $PSScriptRoot $RepoRoot
  if (-not $helper) {
    $res.Reason = '找不到 tools\session-log-guard.mjs'
    return $res
  }
  $runner = Get-HostNodeRunner $AppRoot
  if (-not $runner) {
    $res.Reason = '这台机器既没有 Node 也找不到客户端本体'
    return $res
  }

  $stamp = Get-Date -Format 'yyyyMMddHHmmssfff'
  $jobPath = Join-Path ([IO.Path]::GetTempPath()) ('dsh-sessionlog-job-{0}-{1}.json' -f $stamp, $PID)
  $outPath = Join-Path ([IO.Path]::GetTempPath()) ('dsh-sessionlog-out-{0}-{1}.json' -f $stamp, $PID)
  $spec = [ordered]@{
    backupDir = [string]$BackupDir
    jobs = @($jobs | ForEach-Object {
      [ordered]@{ src = [string]$_.Src; dst = [string]$_.Dst; writeTo = [string]$_.WriteTo }
    })
  }
  [IO.File]::WriteAllText($jobPath, ($spec | ConvertTo-Json -Depth 5 -Compress), (New-Object Text.UTF8Encoding($false)))

  $oldRunAsNode = $env:ELECTRON_RUN_AS_NODE
  try {
    if ($runner.Electron) { $env:ELECTRON_RUN_AS_NODE = '1' }
    else { Remove-Item Env:\ELECTRON_RUN_AS_NODE -ErrorAction SilentlyContinue }
    # 结果落文件而不是抓 stdout：执行器可能是客户端自带的 Electron（GUI 子系统，stdout 抓不到）
    & $runner.Exe $helper 'batch' $jobPath $outPath *> $null
    $code = $LASTEXITCODE
    if (-not (Test-Path -LiteralPath $outPath)) {
      $res.Reason = ('护栏没有产出结果文件（执行器退出码 {0}）' -f $code)
      return $res
    }
    $r = ([IO.File]::ReadAllText($outPath)) | ConvertFrom-Json -ErrorAction Stop
    $res.Total = [int]$r.total
    $res.Take = [int]$r.take
    $res.Merge = [int]$r.merge
    $res.Keep = [int]$r.keep
    $res.Failed = [int]$r.failed
    $res.Ok = [bool]$r.ok
    $res.Results = @($r.results)
    $res.Skipped = $false
    return $res
  } catch {
    $res.Reason = ('护栏执行出错：{0}' -f $_.Exception.Message)
    return $res
  } finally {
    if ($null -eq $oldRunAsNode) { Remove-Item Env:\ELECTRON_RUN_AS_NODE -ErrorAction SilentlyContinue }
    else { $env:ELECTRON_RUN_AS_NODE = $oldRunAsNode }
    Remove-Item -LiteralPath $jobPath -Force -ErrorAction SilentlyContinue
    Remove-Item -LiteralPath $outPath -Force -ErrorAction SilentlyContinue
  }
}

# 把护栏结果变成给用户看的提示。失败项一律记进 notices —— 面板/收尾汇总才看得到。
function Write-SessionLogGuardReport($Guard, [string]$DshHome, [string]$Verb) {
  if (-not $Guard) { return }
  if ($Guard.Skipped) {
    Warn ('会话日志 seq 护栏本次未启用（{0}）：退回整文件覆盖' -f $Guard.Reason)
    return
  }
  Ok ('会话日志 seq 对账（{0}）：核对 {1} 个、覆盖 {2} 个、求并集 {3} 个、保留本机 {4} 个' -f $Verb, $Guard.Total, $Guard.Take, $Guard.Merge, $Guard.Keep)
  if ([int]$Guard.Merge -gt 0) {
    Ok ('  其中 {0} 个会话两边各有独占事件，已按 seq 求并集写入（两边的事件都保住了）' -f $Guard.Merge)
  }
  if ([int]$Guard.Failed -gt 0) {
    foreach ($item in @($Guard.Results)) {
      if ($item -and (-not $item.ok)) {
        Warn ('  会话日志无法自动修复：{0}（{1}）' -f [string]$item.dst, [string]$item.detail)
        if ($DshHome) { Add-SyncNotice -Kind 'failed' -Path ([string]$item.dst) -Reason ('会话日志 seq 断档：' + [string]$item.detail) }
      }
    }
    Warn ('  有 {0} 个会话日志的断档补不回来（事件已丢），已保持原样不覆盖；DSH 里这些会话可能报 corrupt' -f $Guard.Failed)
  }
}

# 0.4.106 阻断式一致性门禁：capture 结束前做全量坏档/清单/bundle 校验，
# push 成功后核验云端 HEAD == 本机 HEAD。门禁失败由调用方 Die，绝不带半截状态继续。
function Get-ConsistencyGatePath([string]$scriptRoot, [string]$repoRoot) {
  foreach ($base in @($scriptRoot, $repoRoot)) {
    if (-not $base) { continue }
    foreach ($rel in @('tools\sync-consistency-gate.mjs', 'runtime\tools\sync-consistency-gate.mjs')) {
      $p = Join-Path $base $rel
      if (Test-Path -LiteralPath $p) { return $p }
    }
  }
  return $null
}

function Invoke-ConsistencyGate {
  param(
    [ValidateSet('capture', 'push')][string]$Mode,
    [string]$RepoRoot,
    [string]$AppRoot,
    [string]$ScriptRoot,
    $Guard = $null,
    [string]$ReportPath = ''
  )
  $res = [ordered]@{ Ok = $false; Mode = $Mode; Reason = ''; ReportPath = ''; Errors = @(); Skipped = $false }
  $helper = Get-ConsistencyGatePath $ScriptRoot $RepoRoot
  if (-not $helper) { $res.Reason = '找不到 tools\sync-consistency-gate.mjs'; $res.Skipped = $true; return $res }
  $runner = Get-HostNodeRunner $AppRoot
  if (-not $runner) { $res.Reason = '这台机器既没有 Node 也找不到客户端本体'; $res.Skipped = $true; return $res }
  if (-not $ReportPath) { $ReportPath = Join-Path (Join-Path $env:USERPROFILE '.dsh') 'config-sync-consistency-gate.json' }
  $res.ReportPath = $ReportPath
  $stamp = Get-Date -Format 'yyyyMMddHHmmssfff'
  $inPath = Join-Path ([IO.Path]::GetTempPath()) ('dsh-consistency-gate-{0}-{1}.json' -f $stamp, $PID)
  try {
    $oldRunAsNode = $env:ELECTRON_RUN_AS_NODE
    $env:ELECTRON_RUN_AS_NODE = if ($runner.Electron) { '1' } else { $null }
    try {
      if ($Mode -eq 'capture') {
        $spec = [ordered]@{ repoDir = [string]$RepoRoot; guard = $Guard; capturedAt = (Get-Date).ToString('o') }
        [IO.File]::WriteAllText($inPath, ($spec | ConvertTo-Json -Depth 8 -Compress), (New-Object Text.UTF8Encoding($false)))
        & $runner.Exe $helper 'capture' $inPath $ReportPath *> $null
      } else {
        & $runner.Exe $helper 'push' $RepoRoot $ReportPath *> $null
      }
      $code = $LASTEXITCODE
      if (-not (Test-Path -LiteralPath $ReportPath)) {
        $res.Reason = ('门禁没有产出报告（退出码 {0}）' -f $code)
        return $res
      }
      $r = ([IO.File]::ReadAllText($ReportPath, [Text.Encoding]::UTF8)) | ConvertFrom-Json -ErrorAction Stop
      $res.Ok = ($code -eq 0) -and [bool]$r.ok
      $res.Errors = @($r.errors)
      if (-not $res.Ok) { $res.Reason = (@($r.errors) | Select-Object -First 3) -join '；' }
      return $res
    } finally {
      if ($null -eq $oldRunAsNode) { Remove-Item Env:\ELECTRON_RUN_AS_NODE -ErrorAction SilentlyContinue }
      else { $env:ELECTRON_RUN_AS_NODE = $oldRunAsNode }
    }
  } catch {
    $res.Reason = ('门禁执行出错：{0}' -f $_.Exception.Message)
    return $res
  } finally {
    Remove-Item -LiteralPath $inPath -Force -ErrorAction SilentlyContinue
  }
}


# ── billion-context 压缩状态跨机搬运 ───────────────────────────────────────
# 为什么需要：DSH 原生 compaction 被 billion-context 接管（compaction gate 把
# dsh-compaction-basic / dsh-command-compact disabled 掉），真正的压缩记录存在
# bili 自己的 SQLite（…\billion-context\sessions\index.db）里，不在 .dsh 下。
# 只同步会话日志、不同步这份状态，另一台机器就会把未压缩的全量 surface 发给
# provider，报 CONTEXT_WINDOW_EXCEEDED。这里按会话导出/导入 blocks+refs+content。

function Get-BiliStateToolPath([string]$scriptRoot, [string]$repoRoot) {
  $bases = @()
  if ($scriptRoot) {
    $bases += (Join-Path $scriptRoot 'tools')
    if ((Split-Path -Leaf $scriptRoot) -ne 'runtime') { $bases += (Join-Path $scriptRoot 'runtime\tools') }
    else { $bases += (Join-Path (Split-Path -Parent $scriptRoot) 'tools') }
  }
  if ($repoRoot) {
    $bases += (Join-Path $repoRoot 'tools')
    $bases += (Join-Path $repoRoot 'runtime\tools')
  }
  if ($MyInvocation.MyCommand.Path) {
    $here = Split-Path -Parent $MyInvocation.MyCommand.Path
    $bases += (Join-Path $here 'tools')
    $bases += (Join-Path (Split-Path -Parent $here) 'tools')
  }
  # 插件自带 tools\bili-state.mjs 必须先于仓库副本：G:\dsh-config\tools 里可能留着旧版
  # （没有 unmanaged 分类，把派生短会话全塞进 missing），选错执行体会刷出几百条假告警。
  foreach ($b in $bases) {
    if (-not $b) { continue }
    $p = Join-Path $b 'bili-state.mjs'
    if (Test-Path -LiteralPath $p) { return $p }
  }
  return $null
}

# 形状仿 Invoke-SessionLogGuard：spec/结果都走临时文件，执行器可能是 Electron GUI 子系统。
function Invoke-BiliStateSync {
  param(
    [ValidateSet('export', 'import')][string]$Mode,
    [string]$RepoDir,
    [object[]]$Sessions,
    [string]$AppRoot,
    [string]$ScriptRoot,
    [string]$RepoRoot,
    [string]$BiliDir
  )
  $res = [ordered]@{ Ok = $true; Mode = $Mode; Exported = @(); Imported = @(); Missing = @(); Unmanaged = @(); UnmanagedTotal = 0; Failed = @(); Skipped = $true; Reason = ''; NoBili = $false; BiliDir = ''; Bytes = 0 }
  if (-not $RepoDir) { $res.Reason = '没有指定压缩状态目录'; return $res }
  $tool = Get-BiliStateToolPath $ScriptRoot $RepoRoot
  if (-not $tool) { $res.Reason = '找不到 tools\bili-state.mjs'; return $res }
  $runner = Get-HostNodeRunner $AppRoot
  if (-not $runner) { $res.Reason = '这台机器既没有 Node 也找不到客户端本体'; return $res }

  $stamp = Get-Date -Format 'yyyyMMddHHmmssfff'
  $specPath = Join-Path ([IO.Path]::GetTempPath()) ('dsh-bilistate-spec-{0}-{1}.json' -f $stamp, $PID)
  $outPath = Join-Path ([IO.Path]::GetTempPath()) ('dsh-bilistate-out-{0}-{1}.json' -f $stamp, $PID)
  $spec = [ordered]@{
    mode = $Mode
    repoDir = [string]$RepoDir
  }
  if ($BiliDir) { $spec.biliDir = [string]$BiliDir }
  if ($Sessions -and @($Sessions).Count -gt 0) { $spec.sessions = @($Sessions | ForEach-Object { [string]$_ }) }
  [IO.File]::WriteAllText($specPath, ($spec | ConvertTo-Json -Depth 5 -Compress), (New-Object Text.UTF8Encoding($false)))

  $oldRunAsNode = $env:ELECTRON_RUN_AS_NODE
  try {
    if ($runner.Electron) { $env:ELECTRON_RUN_AS_NODE = '1' }
    else { Remove-Item Env:\ELECTRON_RUN_AS_NODE -ErrorAction SilentlyContinue }
    & $runner.Exe $tool 'sync' $specPath $outPath *> $null
    $code = $LASTEXITCODE
    if (-not (Test-Path -LiteralPath $outPath)) {
      $res.Reason = ('压缩状态工具没有产出结果文件（执行器退出码 {0}）' -f $code)
      return $res
    }
    $r = ([IO.File]::ReadAllText($outPath, [Text.Encoding]::UTF8)) | ConvertFrom-Json -ErrorAction Stop
    $res.Ok = [bool]$r.ok
    $res.NoBili = [bool]$r.noBili
    if ($r.biliDir) { $res.BiliDir = [string]$r.biliDir }
    $res.Exported = @($r.exported)
    $res.Imported = @($r.imported)
    $res.Missing = @($r.missing)
    $res.Unmanaged = @($r.unmanaged)
    if ($null -ne $r.unmanagedTotal) { $res.UnmanagedTotal = [int]$r.unmanagedTotal }
    $res.Failed = @($r.failed)
    foreach ($e in @($r.exported)) { if ($e -and $e.bytes) { $res.Bytes += [long]$e.bytes } }
    $res.Skipped = $false
    return $res
  } catch {
    $res.Reason = ('压缩状态工具执行出错：{0}' -f $_.Exception.Message)
    return $res
  } finally {
    if ($null -eq $oldRunAsNode) { Remove-Item Env:\ELECTRON_RUN_AS_NODE -ErrorAction SilentlyContinue }
    else { $env:ELECTRON_RUN_AS_NODE = $oldRunAsNode }
    Remove-Item -LiteralPath $specPath -Force -ErrorAction SilentlyContinue
    Remove-Item -LiteralPath $outPath -Force -ErrorAction SilentlyContinue
  }
}

# 派生短会话（mnemon-task / mnemon-review / mnemon-review-owner / mnemon-run 等）从来没进过
# bili 压缩管线，无压缩记录是正常态；与 bili-state.mjs 的 mnemon-* 分组口径保持一致。
function Test-BiliDerivedSessionId([string]$SessionId) {
  return ([string]$SessionId).StartsWith('mnemon-')
}

# 把压缩状态搬运结果变成用户能看懂的提示；导入失败一律进 context-state 通知。
function Write-BiliStateSyncReport($State, [string]$DshHome) {
  if (-not $State) { return }
  if ($State.Skipped) {
    Warn ('billion-context 压缩状态本次未搬运（{0}）' -f $State.Reason)
    return
  }
  if ($State.NoBili) {
    if ($State.Mode -eq 'import') {
      Ok ('本机没有 billion-context，跳过压缩状态导入（DSH 自带压缩会接管）')
      if ($DshHome) {
        Add-SyncNotice -Kind 'context-state' -Path 'billion-context' -Reason '本机没有 billion-context：会话压缩记录无处导入，DSH 自带压缩会接管；若长会话报上下文超长，在主力机重推一次或在配置里关掉 billion-context。'
      }
    } else {
      Ok ('本机没有 billion-context，跳过压缩状态导出')
    }
    return
  }
  if ($State.Mode -eq 'export') {
    $n = @($State.Exported).Count
    Ok ('billion-context 压缩状态（抓取）：导出 {0} 个会话、{1:N1} MB' -f $n, ($State.Bytes / 1MB))
    foreach ($e in @($State.Exported)) {
      Ok ('  {0}：blocks {1}、refs {2}、summary {3}' -f [string]$e.sessionId, $e.blocks, $e.refs, $e.content)
    }
  } else {
    $n = @($State.Imported).Count
    Ok ('billion-context 压缩状态（还原）：导入 {0} 个会话' -f $n)
    foreach ($e in @($State.Imported)) {
      Ok ('  {0}：blocks +{1}、refs +{2}、summary +{3}' -f [string]$e.sessionId, $e.blocks, $e.refs, $e.content)
    }
  }
  # 本机 bili 从未接管的会话（mnemon-task/-review/-run 这类派生短会话）不算异常：
  # 它们从来没进过压缩管线，两机表现一致，聚合一行说明即可，不逐条告警、不写通知。
  $unmanagedTotal = 0
  if ($null -ne $State.UnmanagedTotal) { $unmanagedTotal = [int]$State.UnmanagedTotal }
  if ($unmanagedTotal -gt 0) {
    $detail = (@($State.Unmanaged) | Where-Object { $_ } | ForEach-Object {
      '{0} {1} 个（如 {2}）' -f [string]$_.group, [int]$_.count, ((@($_.samples) | ForEach-Object { [string]$_ }) -join '、')
    }) -join '；'
    Say ('  {0} 个会话本机 billion-context 从未接管（派生短会话，无压缩记录属正常，无需同步）：{1}' -f $unmanagedTotal, $detail)
  }
  # 老版 bili-state.mjs（仓库副本）会把派生短会话也塞进 Missing；报告侧按同一判据再兜一道，
  # 它们归到上面这类聚合说明，只有 session-* 主会话才逐条告警、写 context-state 通知。
  $rawMissing = @($State.Missing)
  $derivedMissing = @($rawMissing | Where-Object { $_ -and (Test-BiliDerivedSessionId ([string]$_)) })
  $realMissing = @($rawMissing | Where-Object { $_ -and -not (Test-BiliDerivedSessionId ([string]$_)) })
  if ($derivedMissing.Count -gt 0) {
    $groups = @{}
    foreach ($sid in $derivedMissing) {
      $key = if ([string]$sid -match '^mnemon-([a-z0-9]+)') { $matches[1] } else { 'other' }
      if (-not $groups.ContainsKey($key)) { $groups[$key] = [ordered]@{ count = 0; samples = @() } }
      $groups[$key].count++
      if (@($groups[$key].samples).Count -lt 3) { $groups[$key].samples += [string]$sid }
    }
    $detail = ((@($groups.Keys) | Sort-Object | ForEach-Object {
      '{0} {1} 个（如 {2}）' -f $_, [int]$groups[$_].count, ((@($groups[$_].samples) | ForEach-Object { [string]$_ }) -join '、')
    }) -join '；')
    Say ('  {0} 个派生短会话无压缩记录（本机 billion-context 从未接管，属正常，无需同步）：{1}' -f $derivedMissing.Count, $detail)
  }
  foreach ($m in $realMissing) {
    Warn ('  仓库里没有这个会话的压缩记录：{0}（B 机继续该会话可能报上下文超长）' -f [string]$m)
    if ($DshHome -and $State.Mode -eq 'import') {
      Add-SyncNotice -Kind 'context-state' -Path ([string]$m) -Reason '会话压缩状态没同步过来：本机继续该会话可能报上下文超长。在主力机重推一次（抓取会带上压缩状态），或在本机设置 BILLION_CONTEXT_PLUGIN=0 让 DSH 原生压缩兜底。'
    }
  }
  foreach ($f in @($State.Failed)) {
    $sid = if ($f.sessionId) { [string]$f.sessionId } elseif ($f.file) { [string]$f.file } else { '(未知)' }
    Warn ('  压缩状态处理失败：{0}（{1}）' -f $sid, [string]$f.error)
    if ($DshHome) { Add-SyncNotice -Kind 'context-state' -Path $sid -Reason ('billion-context 压缩状态搬运失败：' + [string]$f.error) }
  }
}

# ---------- 0.4.100/0.4.102：配额满自动建新仓续推的可注入路径（跨机 / 本地 mock 实测） ----------
# 可注入点（smoke-e2e 用环境变量指向私有文件与 mock 端口，绝不污染真实配置）：
#   CONFIG_SYNC_SETTINGS_PATH  设置文件绝对路径，回退 <DshHome>\dsh-config-sync.json
#   CONFIG_SYNC_API_ORIGIN     插件本地 HTTP API origin，回退 http://127.0.0.1:9074（0.4.102 起仅降级用）
#   GITEE_API_BASE             Gitee REST base，回退 settings.giteeApiBase，再回退官方 v5（0.4.102 新增）
#   指针文件按仓库根相对定位 <RepoRoot>\config-sync-pointer.json
# 0.4.102：建仓/清仓由「调宿主 HTTP 路由」改为执行体侧直连 Gitee REST——
# post-exit 是独立进程，宿主可能已退出、端口也会漂移，依赖宿主会让整条续推链路失效。

function Get-ConfigSyncSettingsPath([string]$DshHome) {
  $p = $env:CONFIG_SYNC_SETTINGS_PATH
  if ($p -and $p.Trim()) { return $p.Trim() }
  return (Join-Path $DshHome 'dsh-config-sync.json')
}

function Get-SyncSettingsObject([string]$DshHome) {
  $f = Get-ConfigSyncSettingsPath $DshHome
  if (-not (Test-Path -LiteralPath $f)) { return $null }
  try { return (Get-Content -LiteralPath $f -Raw -Encoding utf8 | ConvertFrom-Json) } catch { return $null }
}

function Get-ConfigSyncApiOrigin {
  $p = $env:CONFIG_SYNC_API_ORIGIN
  if ($p -and $p.Trim()) { return $p.Trim().TrimEnd('/') }
  return 'http://127.0.0.1:9074'
}

function Get-SyncPointerPath([string]$RepoRoot) {
  $name = $env:CONFIG_SYNC_POINTER_NAME
  if (-not $name -or -not $name.Trim()) { $name = 'config-sync-pointer.json' }
  return (Join-Path $RepoRoot $name.Trim())
}

function Read-SyncPointer([string]$RepoRoot) {
  $f = Get-SyncPointerPath $RepoRoot
  if (-not (Test-Path -LiteralPath $f)) { return $null }
  try {
    $o = Get-Content -LiteralPath $f -Raw -Encoding utf8 | ConvertFrom-Json
    $url = if ($null -ne $o.PSObject.Properties['activeRemoteUrl']) { [string]$o.activeRemoteUrl } else { '' }
    $seq = if ($null -ne $o.PSObject.Properties['sequence']) { [int]$o.sequence } else { 0 }
    $at  = if ($null -ne $o.PSObject.Properties['updatedAt']) { [string]$o.updatedAt } else { '' }
    return [pscustomobject]@{ ActiveRemoteUrl = $url; Sequence = $seq; UpdatedAt = $at; Path = $f }
  } catch { return $null }
}

function Write-SyncPointer([string]$RepoRoot, [string]$ActiveRemoteUrl, [int]$Sequence) {
  $f = Get-SyncPointerPath $RepoRoot
  $o = [ordered]@{
    activeRemoteUrl = $ActiveRemoteUrl
    sequence = $Sequence
    updatedAt = (Get-Date).ToUniversalTime().ToString('yyyy-MM-ddTHH:mm:ssZ')
  }
  [IO.File]::WriteAllText($f, (($o | ConvertTo-Json -Depth 4) + "`n"), (New-Object Text.UTF8Encoding($false)))
  return $f
}

function Get-SyncQuotaMarkerPath([string]$DshHome) { return (Join-Path $DshHome 'config-sync-quota.json') }

function Write-SyncQuotaMarker([string]$DshHome, [string]$Reason) {
  $f = Get-SyncQuotaMarkerPath $DshHome
  $o = [ordered]@{ quotaHit = $true; at = (Get-Date).ToUniversalTime().ToString('yyyy-MM-ddTHH:mm:ssZ'); reason = [string]$Reason }
  [IO.File]::WriteAllText($f, (($o | ConvertTo-Json -Depth 3) + "`n"), (New-Object Text.UTF8Encoding($false)))
  return $f
}

function Clear-SyncQuotaMarker([string]$DshHome) {
  $f = Get-SyncQuotaMarkerPath $DshHome
  try { if (Test-Path -LiteralPath $f) { Remove-Item -LiteralPath $f -Force } } catch { }
}

# 0.4.102 起降级为兜底路径：执行体不再调用它，建仓走本文件末尾的 Invoke-GiteeCreateRepo（直连 Gitee REST）。
# 保留函数是因为宿主侧 POST /config-sync/create-repo 路由仍在，面板与其它调用方可能还在用。
function Invoke-ConfigSyncCreateRepo([string]$Reason) {
  $origin = Get-ConfigSyncApiOrigin
  $url = $origin + '/config-sync/create-repo'
  $body = (@{ reason = [string]$Reason } | ConvertTo-Json -Compress)
  $eap = $ErrorActionPreference
  $ErrorActionPreference = 'Continue'
  try {
    $resp = Invoke-RestMethod -Method Post -Uri $url -Body $body -ContentType 'application/json' -TimeoutSec 90
    return [pscustomobject]@{ Ok = [bool]$resp.ok; Data = $resp; Error = '' }
  } catch {
    $msg = $_.Exception.Message
    $r = $_.Exception.Response
    if ($null -ne $r) {
      try {
        $sr = New-Object IO.StreamReader($r.GetResponseStream())
        $txt = $sr.ReadToEnd(); $sr.Dispose()
        if ($txt) { $msg = $msg + ' ' + $txt }
      } catch { }
    }
    return [pscustomobject]@{ Ok = $false; Data = $null; Error = $msg }
  } finally {
    $ErrorActionPreference = $eap
  }
}

# ---------- 0.4.102：执行体直连 Gitee REST（建仓 / 清仓不再依赖宿主进程） ----------
# 为什么不再走宿主：post-exit.ps1 是 DSH 退出之后才起来的独立进程，宿主多半已经没了，
# 本地 API 端口（CONFIG_SYNC_API_ORIGIN，默认 9074）也会随每次启动漂移 —— 请求方和被请求方
# 永远不会同时存在。所以建仓/清仓必须由执行体自己打 Gitee REST。
# 语义与 index.js 的 createGiteeRepo / cleanupOldRepos / planCleanup 严格对齐：
#   命名：<prefix>-N，N = 已有最大序号 + 1（一个都没有时从 config-2 起，config 留给首仓）
#   排序：序号升序（无序号=0 排最前），序号相同按 created_at 升序
#   保留：序号最大的 keepRepoCount 个（默认 2，最小 1），当前活跃仓永不删

function Get-SyncSettingValue([string]$DshHome, [string]$Name) {
  $s = Get-SyncSettingsObject $DshHome
  if ($null -eq $s) { return $null }
  $p = $s.PSObject.Properties[$Name]
  if ($null -eq $p) { return $null }
  return $p.Value
}

# Gitee REST base：环境变量 GITEE_API_BASE → settings.giteeApiBase → 官方 v5。
# 环境变量优先是为了离线实测能指向本地 mock，不污染真实配置。
function Get-GiteeApiBase([string]$DshHome) {
  $envBase = $env:GITEE_API_BASE
  if ($envBase -and $envBase.Trim()) { return $envBase.Trim().TrimEnd('/') }
  $s = Get-SyncSettingValue $DshHome 'giteeApiBase'
  if ($null -ne $s) {
    $v = [string]$s
    if ($v -and $v.Trim()) { return $v.Trim().TrimEnd('/') }
  }
  return 'https://gitee.com/api/v5'
}

# 只改 settings 里的 remoteUrl 一个键，其余字节原样保留。
# 宿主已退出，没人替执行体回写 settings —— 不回写的话面板下次显示的还是老仓地址。
# 用正则定点替换而不是 JSON 反序列化重写：settings 里还有中文和自定义字段，
# 整体 ConvertTo-Json 一遍会把键序、缩进、未识别的字段全洗掉。
function Set-SyncSettingsRemoteUrl([string]$DshHome, [string]$RemoteUrl) {
  $f = Get-ConfigSyncSettingsPath $DshHome
  if (-not (Test-Path -LiteralPath $f)) { return $false }
  try {
    $text = Read-TextPreserveBom $f
    $esc = $RemoteUrl.Replace('\', '\\').Replace('"', '\"')
    $rx = New-Object Text.RegularExpressions.Regex('"remoteUrl"\s*:\s*"(?:[^"\\]|\\.)*"')
    if ($rx.IsMatch($text)) {
      $eval = [Text.RegularExpressions.MatchEvaluator] { param($m) return ('"remoteUrl": "' + $esc + '"') }
      $new = $rx.Replace($text, $eval, 1)
    } else {
      $o = $text | ConvertFrom-Json
      $o | Add-Member -NotePropertyName remoteUrl -NotePropertyValue $RemoteUrl -Force
      $new = (($o | ConvertTo-Json -Depth 8) + "`n")
    }
    if ($new -ne $text) { Write-TextPreserveBom $f $new }
    return $true
  } catch { return $false }
}

# 统一的 Gitee REST 调用：access_token 走 query（与宿主侧一致），429 按 800*2^n 退避重试。
# PS 5.1 的 .NET 默认可能只开 TLS1.0，Gitee 会直接断连 —— 这里补上 TLS1.2 再发请求。
# 注意：PS 5.1 不允许用 -Headers 设 User-Agent（会抛「必须用相应属性」），只能走 -UserAgent。
function Invoke-GiteeRest {
  param(
    [Parameter(Mandatory = $true)][string]$Base,
    [Parameter(Mandatory = $true)][string]$Token,
    [Parameter(Mandatory = $true)][string]$Method,
    [Parameter(Mandatory = $true)][string]$PathAndQuery,
    [string]$FormBody = '',
    [int]$MaxAttempts = 4
  )
  $sep = '?'
  if ($PathAndQuery.Contains('?')) { $sep = '&' }
  $url = $Base + $PathAndQuery + $sep + 'access_token=' + [Uri]::EscapeDataString($Token)
  try {
    $proto = [Net.ServicePointManager]::SecurityProtocol
    if (-not ($proto -band [Net.SecurityProtocolType]::Tls12)) {
      [Net.ServicePointManager]::SecurityProtocol = $proto -bor [Net.SecurityProtocolType]::Tls12
    }
  } catch { }
  $eap = $ErrorActionPreference
  $ErrorActionPreference = 'Continue'
  try {
    for ($attempt = 1; $attempt -le $MaxAttempts; $attempt++) {
      $req = @{
        Uri         = $url
        Method      = $Method
        Headers     = @{ Accept = 'application/json' }
        UserAgent   = 'dsh-config-sync-plugin'
        TimeoutSec  = 60
        UseBasicParsing = $true
      }
      if ($FormBody) {
        $req['Body'] = $FormBody
        $req['ContentType'] = 'application/x-www-form-urlencoded; charset=utf-8'
      }
      try {
        $resp = Invoke-WebRequest @req
        $txt = [string]$resp.Content
        $json = $null
        try { if ($txt) { $json = $txt | ConvertFrom-Json } } catch { }
        return [pscustomobject]@{ Ok = $true; Status = [int]$resp.StatusCode; Json = $json; Text = $txt; Error = '' }
      } catch {
        $msg = $_.Exception.Message
        $status = 0
        $body = ''
        $r = $_.Exception.Response
        if ($null -ne $r) {
          try { $status = [int]$r.StatusCode } catch { }
          try {
            $sr = New-Object IO.StreamReader($r.GetResponseStream())
            $body = $sr.ReadToEnd(); $sr.Dispose()
          } catch { }
        }
        if ($body) { $msg = $msg + ' ' + $body }
        if ($status -eq 429 -and $attempt -lt $MaxAttempts) {
          Start-Sleep -Milliseconds ([int](800 * [Math]::Pow(2, $attempt - 1)))
          continue
        }
        $json = $null
        try { if ($body) { $json = $body | ConvertFrom-Json } } catch { }
        return [pscustomobject]@{ Ok = $false; Status = $status; Json = $json; Text = $body; Error = $msg }
      }
    }
    return [pscustomobject]@{ Ok = $false; Status = 0; Json = $null; Text = ''; Error = 'Gitee 请求重试次数用尽' }
  } finally {
    $ErrorActionPreference = $eap
  }
}

function Get-GiteeRepoList([string]$Base, [string]$Token) {
  $r = Invoke-GiteeRest -Base $Base -Token $Token -Method 'GET' -PathAndQuery '/user/repos?per_page=100&page=1'
  if (-not $r.Ok) {
    return [pscustomobject]@{
      Ok    = $false
      Repos = @()
      Error = ('列 Gitee 仓库失败（{0}）：{1}' -f $r.Status, ([string]$r.Error).Trim())
    }
  }
  $repos = @()
  if ($null -ne $r.Json) { $repos = @($r.Json) }
  return [pscustomobject]@{ Ok = $true; Repos = $repos; Error = '' }
}

# 仓库名 → 序号。不匹配前缀返回 -1（表示「不是我们的仓，忽略」）；
# 无后缀（如 config）返回 0，与宿主侧 repoSequenceOf 一致。
function Get-GiteeRepoSequence([string]$Name, [string]$Prefix) {
  if (-not $Name -or -not $Prefix) { return -1 }
  $rx = '^' + [regex]::Escape($Prefix) + '(?:-(\d+))?$'
  $m = [regex]::Match($Name, $rx, 'IgnoreCase')
  if (-not $m.Success) { return -1 }
  if ($m.Groups[1].Success) { return [int]$m.Groups[1].Value }
  return 0
}

function Get-GiteeNextRepoName($Repos, [string]$Prefix) {
  $max = 1
  foreach ($r in @($Repos)) {
    $n = [string]$r.name
    if (-not $n) { continue }
    $rx = '^' + [regex]::Escape($Prefix) + '-(\d+)$'
    $m = [regex]::Match($n, $rx, 'IgnoreCase')
    if ($m.Success) {
      $v = [int]$m.Groups[1].Value
      if ($v -gt $max) { $max = $v }
    }
  }
  return ($Prefix + '-' + ($max + 1))
}

function Test-GiteeRepoActive($Repo, [string]$ActiveRemoteUrl) {
  if (-not $ActiveRemoteUrl) { return $false }
  $name = [string]$Repo.name
  if (-not $name) { return $false }
  if ($ActiveRemoteUrl -like ('*/' + $name + '.git')) { return $true }
  if ($ActiveRemoteUrl -like (':' + $name + '.git')) { return $true }
  if ($ActiveRemoteUrl -like ('*/' + $name)) { return $true }
  return $false
}

# 新仓的 origin 用 https 还是 ssh，跟本机现有 origin 保持一致：
# 老仓是 https（凭据走 credential manager）就继续 https，别突然换成 ssh 把推送打断。
function Get-GiteeRepoRemoteUrl($Repo, [string]$CurrentOrigin) {
  $ssh = [string]$Repo.ssh_url
  $https = ''
  $full = [string]$Repo.full_name
  if ($full) {
    $https = 'https://gitee.com/' + $full + '.git'
  } elseif ($Repo.html_url) {
    $https = [string]$Repo.html_url
    if (-not $https.EndsWith('.git')) { $https = $https + '.git' }
  }
  if ($CurrentOrigin -and $CurrentOrigin.Trim() -match '^git@') {
    if ($ssh) { return $ssh }
  }
  if ($https) { return $https }
  if ($ssh) { return $ssh }
  return [string]$Repo.url
}

# 建仓：列仓 → 算下一个名字 → POST /user/repos → 写指针 → 回写 settings.remoteUrl → 清 quota marker。
# 切 origin 与推快照留给 sync.ps1（它手上有 $git 和 $branch），这里只保证「云端有仓、本地指向它」。
# 返回结构与 Invoke-ConfigSyncCreateRepo 同形（Ok/Data.activeRemoteUrl/Data.sequence/Error），
# 两个调用点因此可以原地替换，不用改判断逻辑。
function Invoke-GiteeCreateRepo {
  param(
    [string]$DshHome,
    [string]$Reason = 'quota',
    [string]$RepoRoot = '',
    [string]$CurrentOrigin = ''
  )
  $settings = Get-SyncSettingsObject $DshHome
  if ($null -eq $settings) {
    return [pscustomobject]@{ Ok = $false; Data = $null; Error = ('读不到设置文件：' + (Get-ConfigSyncSettingsPath $DshHome)) }
  }
  $token = ''
  $p = $settings.PSObject.Properties['giteeCreateToken']
  if ($null -ne $p) { $token = ([string]$p.Value).Trim() }
  if (-not $token) {
    return [pscustomobject]@{ Ok = $false; Data = $null; Error = '没有配置 Gitee 建仓令牌（giteeCreateToken）' }
  }
  $prefix = 'config'
  $p = $settings.PSObject.Properties['repoNamePrefix']
  if ($null -ne $p) {
    $v = ([string]$p.Value).Trim()
    if ($v) { $prefix = $v }
  }
  $base = Get-GiteeApiBase $DshHome
  $list = Get-GiteeRepoList $base $token
  if (-not $list.Ok) {
    return [pscustomobject]@{ Ok = $false; Data = $null; Error = $list.Error }
  }
  $name = Get-GiteeNextRepoName $list.Repos $prefix
  $form = 'name=' + [Uri]::EscapeDataString($name) + '&private=true&auto_init=false'
  $cr = Invoke-GiteeRest -Base $base -Token $token -Method 'POST' -PathAndQuery '/user/repos' -FormBody $form
  if (-not $cr.Ok) {
    return [pscustomobject]@{
      Ok    = $false
      Data  = $null
      Error = ('Gitee 建仓失败（{0}）：{1}' -f $cr.Status, ([string]$cr.Error).Trim())
    }
  }
  $created = $cr.Json
  $remoteUrl = Get-GiteeRepoRemoteUrl $created $CurrentOrigin
  $seq = Get-GiteeRepoSequence $name $prefix
  if ($seq -lt 0) { $seq = 2 }
  # 指针 + settings 必须在这里落，因为宿主已经退出、没人会替我们补这一步。
  if ($RepoRoot) {
    try { Write-SyncPointer $RepoRoot $remoteUrl $seq | Out-Null } catch { }
  }
  try { Set-SyncSettingsRemoteUrl $DshHome $remoteUrl | Out-Null } catch { }
  Clear-SyncQuotaMarker $DshHome
  # 建仓后顺带清旧仓（用户规格：超过保留数就删最早的那个）。
  # 清理失败只记录，不能让已经建好的新仓白建。
  $cleanup = $null
  $autoCleanup = $false
  $p = $settings.PSObject.Properties['autoCleanupOldRepos']
  if ($null -ne $p) { $autoCleanup = [bool]$p.Value }
  if ($autoCleanup) {
    try {
      # 注意：$list.Repos 是**建仓前**的快照，里面没有刚建的这个仓。
      # 直接拿它算「保留最新 N 个」会把新仓漏掉，导致一个都删不掉（实测 config/config-2 都被留）。
      # 把刚建好的仓并进去再算，顺序仍按 序号,created_at 排。
      $reposForCleanup = @(@($list.Repos) + @($created))
      $cleanup = Invoke-GiteeCleanupOldRepos -DshHome $DshHome -ActiveRemoteUrl $remoteUrl -Repos $reposForCleanup
    } catch {
      $cleanup = [pscustomobject]@{ Ok = $false; KeptNames = @(); RemovedNames = @(); Errors = @($_.Exception.Message) }
    }
  }
  $data = [pscustomobject]@{
    name            = $name
    sequence        = $seq
    activeRemoteUrl = $remoteUrl
    apiBase         = $base
    reason          = $Reason
    cleanup         = $cleanup
  }
  return [pscustomobject]@{ Ok = $true; Data = $data; Error = '' }
}

# 清旧仓：列仓 → 按序号排序 → 保留最大 N 个（活跃仓强制保留）→ DELETE 其余。
# -Repos 可复用调用方刚列过的结果，省一次 GET；-DryRun 只算不删（排查用）。
function Invoke-GiteeCleanupOldRepos {
  param(
    [string]$DshHome,
    [string]$ActiveRemoteUrl = '',
    $Repos = $null,
    [switch]$DryRun
  )
  $settings = Get-SyncSettingsObject $DshHome
  if ($null -eq $settings) {
    return [pscustomobject]@{ Ok = $false; KeptNames = @(); RemovedNames = @(); Errors = @('读不到设置文件，无法清理旧仓库') }
  }
  $token = ''
  $p = $settings.PSObject.Properties['giteeCreateToken']
  if ($null -ne $p) { $token = ([string]$p.Value).Trim() }
  if (-not $token) {
    return [pscustomobject]@{ Ok = $false; KeptNames = @(); RemovedNames = @(); Errors = @('没有配置 Gitee 建仓令牌（giteeCreateToken）') }
  }
  $prefix = 'config'
  $p = $settings.PSObject.Properties['repoNamePrefix']
  if ($null -ne $p) {
    $v = ([string]$p.Value).Trim()
    if ($v) { $prefix = $v }
  }
  $keepCount = 2
  $p = $settings.PSObject.Properties['keepRepoCount']
  if ($null -ne $p) {
    $n = 0
    if ([int]::TryParse(([string]$p.Value).Trim(), [ref]$n)) { $keepCount = $n }
  }
  if ($keepCount -lt 1) { $keepCount = 1 }
  if (-not $ActiveRemoteUrl) { $ActiveRemoteUrl = [string]$settings.remoteUrl }
  $base = Get-GiteeApiBase $DshHome
  if ($null -eq $Repos) {
    $list = Get-GiteeRepoList $base $token
    if (-not $list.Ok) {
      return [pscustomobject]@{ Ok = $false; KeptNames = @(); RemovedNames = @(); Errors = @($list.Error) }
    }
    $Repos = $list.Repos
  }
  $matched = @()
  foreach ($r in @($Repos)) {
    $seq = Get-GiteeRepoSequence ([string]$r.name) $prefix
    if ($seq -lt 0) { continue }
    $matched += [pscustomobject]@{ Repo = $r; Seq = $seq; CreatedAt = [string]$r.created_at }
  }
  $sorted = @($matched | Sort-Object -Property Seq, CreatedAt)
  $cut = $sorted.Count - $keepCount
  if ($cut -lt 0) { $cut = 0 }
  $kept = @()
  if ($sorted.Count -gt 0 -and $cut -lt $sorted.Count) { $kept = @($sorted[$cut..($sorted.Count - 1)]) }
  $cand = @()
  if ($cut -gt 0) { $cand = @($sorted[0..($cut - 1)]) }
  $remove = @($cand | Where-Object { -not (Test-GiteeRepoActive $_.Repo $ActiveRemoteUrl) })
  $keptNames = @($kept | ForEach-Object { [string]$_.Repo.name })
  $removedNames = @()
  $errors = @()
  if ($DryRun) {
    return [pscustomobject]@{
      Ok           = $true
      DryRun       = $true
      KeptNames    = $keptNames
      RemovedNames = @($remove | ForEach-Object { [string]$_.Repo.name })
      Errors       = @()
    }
  }
  foreach ($x in $remove) {
    $repoObj = $x.Repo
    $name = [string]$repoObj.name
    $full = [string]$repoObj.full_name
    $owner = ''
    if ($full -and $full.Contains('/')) { $owner = $full.Split('/')[0] }
    if (-not $owner) {
      $errors += ('仓库 {0} 缺 full_name，无法删除' -f $name)
      continue
    }
    $path = '/repos/' + [Uri]::EscapeDataString($owner) + '/' + [Uri]::EscapeDataString($name)
    $del = Invoke-GiteeRest -Base $base -Token $token -Method 'DELETE' -PathAndQuery $path
    if ($del.Ok) {
      $removedNames += $name
    } else {
      $errors += ('删除仓库 {0} 失败（{1}）：{2}' -f $name, $del.Status, ([string]$del.Error).Trim())
    }
  }
  return [pscustomobject]@{
    Ok           = ($errors.Count -eq 0)
    DryRun       = $false
    KeptNames    = $keptNames
    RemovedNames = $removedNames
    Errors       = $errors
  }
}

# ============================================================
# 0.5.02：工作区存储结构适配（v2 / v3）、数据根、记忆目录、原子写、链接与迁移
# 设计原则（与 dsh-plugin-backward-compatible-conditional-fix 经验一致）：
#   1) 只读结构不猜版本号：有 environments 就按 v3，有 path 就按 v2；
#   2) 写的时候各写本机结构原生字段，绝不跨结构塞未知字段；
#   3) 数据根优先用「本机真实工作区位置」反推，派生只是最后手段；
#   4) 每个开关都能退回 0.5.01 行为（roots.json 的 compat 段）。
# ============================================================

function Get-WorkspaceRegistryFilePath([string]$DshHome) { return (Join-Path $DshHome 'storages/workspace.json') }

# 读登记表文本：默认 ConvertFrom-Json 会把 ISO 时间串转成 [datetime]，
# 再 [string] 化就变成 "12/20/2026 10:00:00"（本地化、非 ISO），仓库里这份再被对端读走，
# 跨区域设置的机器解析会漂或直接失败。PS 7.5+ 的 -DateKind String 可以原样保留时间字符串，
# 低版本退回默认行为（保持旧输出，不引入新的失败路径）。
function Read-WorkspaceRegistryText([string]$Path) {
  if (-not (Test-Path -LiteralPath $Path)) { return $null }
  return (Get-Content -LiteralPath $Path -Raw -Encoding UTF8)
}

function ConvertFrom-JsonKeepDates([string]$Text) {
  if (-not $Text) { return $null }
  try { return ($Text | ConvertFrom-Json -DateKind String) } catch { return ($Text | ConvertFrom-Json) }
}

function Read-WorkspaceRegistryFile([string]$Path) {
  $t = Read-WorkspaceRegistryText $Path
  if (-not $t) { return $null }
  return (ConvertFrom-JsonKeepDates $t)
}

# 客户端登记表结构：DSH 4.x 起 workspace.json 是 v3（路径在 tables.environments），3.x 及更早是 v2。
# 全新机器（本机还没有 workspace.json）时用它决定「该建 v2 还是 v3」，不要一律写 v2 再赌客户端会迁移。
# 判据顺序：<AppRoot>\version 里的产品版本号 → resources\app.asar 存在（打包版 4.x 形态）→ 保守取 2。
function Get-DshClientRegistrySchema([string]$AppRoot) {
  if (-not $AppRoot) { return 2 }
  $verFile = Join-Path $AppRoot 'version'
  if (Test-Path -LiteralPath $verFile) {
    try {
      $raw = (Get-Content -LiteralPath $verFile -Raw -ErrorAction Stop).Trim()
      if ($raw -match '^(?<maj>\d+)\.') {
        $maj = [int]$Matches['maj']
        if ($maj -ge 4) { return 3 }
        if ($maj -ge 1) { return 2 }
      }
    } catch { }
  }
  if (Test-Path -LiteralPath (Join-Path $AppRoot 'resources\app.asar')) { return 3 }
  return 2
}

# 返回 { Ok, Broken, Path, Schema(0 无文件/2/3), UnitVersion, HasPath, HasEnvironments, EnvCount, Gaps }
function Get-WorkspaceStorageProfile([string]$DshHome) {
  $res = [ordered]@{
    Ok = $true; Broken = $false; Path = (Get-WorkspaceRegistryFilePath $DshHome); Schema = 0
    UnitVersion = 0; HasPath = $false; HasEnvironments = $false; EnvCount = 0; Gaps = @()
  }
  if (-not (Test-Path -LiteralPath $res.Path)) { return [pscustomobject]$res }
  $obj = $null
  try { $obj = Get-Content -LiteralPath $res.Path -Raw -Encoding UTF8 | ConvertFrom-Json }
  catch {
    $res.Broken = $true; $res.Ok = $false
    $res.Gaps = @('workspace.json 不是合法 JSON：' + $_.Exception.Message)
    return [pscustomobject]$res
  }
  if ($obj.unit -and ($null -ne $obj.unit.PSObject.Properties['version'])) {
    try { $res.UnitVersion = [int]$obj.unit.version } catch { $res.UnitVersion = 0 }
  }
  $envCount = 0
  if ($obj.tables -and $obj.tables.environments) { $envCount = @($obj.tables.environments.PSObject.Properties).Count }
  $res.EnvCount = $envCount
  $res.HasEnvironments = ($envCount -gt 0)
  $hasPath = $false
  if ($obj.tables -and $obj.tables.workspaces) {
    foreach ($w in $obj.tables.workspaces.PSObject.Properties) {
      if (($null -ne $w.Value.PSObject.Properties['path']) -and [string]$w.Value.path) { $hasPath = $true; break }
    }
  }
  $res.HasPath = $hasPath
  if ($envCount -gt 0) { $res.Schema = 3 }
  elseif ($hasPath) { $res.Schema = 2 }
  elseif ($res.UnitVersion -ge 3) { $res.Schema = 3 }
  else { $res.Schema = 2 }
  # 半残缺口：v3 但某工作区 defaultEnvironmentId 为空 / 指向不存在的 env / env 里没有 dir 资源
  if ($res.Schema -eq 3 -and $obj.tables -and $obj.tables.workspaces) {
    $gaps = New-Object System.Collections.ArrayList
    foreach ($w in $obj.tables.workspaces.PSObject.Properties) {
      $envId = ''
      if ($null -ne $w.Value.PSObject.Properties['defaultEnvironmentId']) { $envId = [string]$w.Value.defaultEnvironmentId }
      if (-not $envId) { [void]$gaps.Add(('{0}: 缺 defaultEnvironmentId' -f $w.Name)); continue }
      $env = $null
      if ($obj.tables.environments) { $env = $obj.tables.environments.PSObject.Properties[$envId] }
      if (-not $env) { [void]$gaps.Add(('{0}: 环境 {1} 不存在' -f $w.Name, $envId)); continue }
      $hasDir = $false
      foreach ($r in @($env.Value.resources)) { if ([string]$r.kind -eq 'dir' -and [string]$r.path) { $hasDir = $true; break } }
      if (-not $hasDir) { [void]$gaps.Add(('{0}: 环境里没有 dir 资源' -f $w.Name)) }
    }
    $res.Gaps = @($gaps)
  }
  return [pscustomobject]$res
}

# 读一个工作区的本机路径：v3 走 defaultEnvironmentId → resources[dir]，再退回 path（原逻辑）
function Get-WorkspacePathFromRegistry($reg, [string]$wsId) {
  if (-not $reg -or -not $reg.tables -or -not $reg.tables.workspaces) { return '' }
  $w = $reg.tables.workspaces.PSObject.Properties[$wsId]
  if (-not $w) { return '' }
  $p = ''
  $envId = ''
  if ($null -ne $w.Value.PSObject.Properties['defaultEnvironmentId']) { $envId = [string]$w.Value.defaultEnvironmentId }
  if ($envId -and $reg.tables.environments) {
    $env = $reg.tables.environments.PSObject.Properties[$envId]
    if ($env -and $env.Value.resources) {
      foreach ($r in @($env.Value.resources)) {
        if (([string]$r.kind -eq 'dir') -and [string]$r.path) { $p = [string]$r.path; break }
      }
    }
  }
  if (-not $p -and ($null -ne $w.Value.PSObject.Properties['path'])) { $p = [string]$w.Value.path }
  return $p
}

function Get-WorkspacePathMap($reg) {
  $map = @{}
  if (-not $reg -or -not $reg.tables -or -not $reg.tables.workspaces) { return $map }
  foreach ($w in $reg.tables.workspaces.PSObject.Properties) { $map[[string]$w.Name] = (Get-WorkspacePathFromRegistry $reg ([string]$w.Name)) }
  return $map
}

# 工作区在数据根下的子目录名（slot）。迁移与体检必须用同一套规则，
# 否则面板预览的落点（用路径末段）和实际迁移的落点（用 title/id）会不一致。
function Get-WorkspaceSlotName($reg, [string]$wsId) {
  $slot = ''
  if ($reg -and $reg.tables -and $reg.tables.workspaces) {
    $wp = $reg.tables.workspaces.PSObject.Properties[[string]$wsId]
    if ($wp -and $wp.Value.title) { $slot = [string]$wp.Value.title }
    if (-not $slot -and $wp -and $wp.Value.name) { $slot = [string]$wp.Value.name }
  }
  if (-not $slot) { $slot = [string]$wsId }
  $slot = ($slot -replace '[\\/:*?<>|]', '_').Trim().TrimEnd('.')
  if (-not $slot) { $slot = [string]$wsId }
  return $slot
}

function New-DeterministicGuid([string]$seed) {
  $md5 = [Security.Cryptography.MD5]::Create()
  try { $b = $md5.ComputeHash([Text.Encoding]::UTF8.GetBytes([string]$seed)) } finally { $md5.Dispose() }
  $s = [BitConverter]::ToString($b).Replace('-', '').ToLowerInvariant()
  return ('{0}-{1}-{2}-{3}-{4}' -f $s.Substring(0, 8), $s.Substring(8, 4), $s.Substring(12, 4), $s.Substring(16, 4), $s.Substring(20, 12))
}

# ---------- 原子写 ----------
function Write-TextAtomic([string]$Path, [string]$Text) {
  $dir = Split-Path -Parent $Path
  if ($dir -and -not (Test-Path -LiteralPath $dir)) { New-Item -ItemType Directory -Path $dir -Force | Out-Null }
  $tmp = $Path + '.tmp-sync'
  [IO.File]::WriteAllText($tmp, $Text, (New-Object Text.UTF8Encoding($false)))
  if (Test-Path -LiteralPath $Path) {
    try { Move-Item -LiteralPath $tmp -Destination $Path -Force -ErrorAction Stop }
    catch {
      Copy-Item -LiteralPath $tmp -Destination $Path -Force
      Remove-Item -LiteralPath $tmp -Force -ErrorAction SilentlyContinue
    }
  } else {
    Move-Item -LiteralPath $tmp -Destination $Path -Force
  }
  return $Path
}

# ---------- 数据根 ----------
function Test-DataRootPath([string]$Path, [string]$AppRoot, [string]$DshHome) {
  $r = [ordered]@{ Ok = $false; Reason = '' }
  if (-not $Path) { $r.Reason = '空路径'; return [pscustomobject]$r }
  $p = ([string]$Path).TrimEnd('\', '/')
  if ($p -match '^[A-Za-z]:$') { $r.Reason = '不能是盘符根'; return [pscustomobject]$r }
  $fwd = $p.Replace('\', '/')
  $cmp = [System.StringComparison]::OrdinalIgnoreCase
  if ($AppRoot) {
    $ar = $AppRoot.Replace('\', '/').TrimEnd('/')
    if (($fwd -ieq $ar) -or $fwd.StartsWith($ar + '/', $cmp)) {
      $r.Reason = '不能位于客户端安装目录内（覆盖安装会整目录替换）'
      return [pscustomobject]$r
    }
  }
  if ($DshHome) {
    $dh = $DshHome.Replace('\', '/').TrimEnd('/')
    if (($fwd -ieq $dh) -or $fwd.StartsWith($dh + '/', $cmp)) {
      $r.Reason = '不能位于 .dsh 目录内（会和同步内容互相嵌套）'
      return [pscustomobject]$r
    }
  }
  $r.Ok = $true
  return [pscustomobject]$r
}

# 本机已有工作区路径的父目录众数（默认工作区不参与，避免把数据根定到 Documents）
function Get-WorkspaceParentMode([string]$DshHome) {
  $p = Get-WorkspaceRegistryFilePath $DshHome
  if (-not (Test-Path -LiteralPath $p)) { return [pscustomobject]@{ Path = ''; Count = 0 } }
  $reg = $null
  try { $reg = Read-WorkspaceRegistryFile $p } catch { return [pscustomobject]@{ Path = ''; Count = 0 } }
  if (-not $reg) { return [pscustomobject]@{ Path = ''; Count = 0 } }
  $map = Get-WorkspacePathMap $reg
  $counts = @{}
  foreach ($k in @($map.Keys)) {
    $v = [string]$map[$k]
    if (-not $v) { continue }
    $v = $v.TrimEnd('\', '/')
    if ((Split-Path -Leaf $v) -ieq 'default-workspace') { continue }
    if ($v -match '^[A-Za-z]:$') { continue }
    $parent = Split-Path -Parent $v
    if (-not $parent) { continue }
    if (-not $counts.ContainsKey($parent)) { $counts[$parent] = 0 }
    $counts[$parent] = [int]$counts[$parent] + 1
  }
  $best = ''; $bestN = 0; $tied = $false
  foreach ($k in @($counts.Keys)) {
    $n = [int]$counts[$k]
    if ($n -gt $bestN) { $best = [string]$k; $bestN = $n; $tied = $false }
    elseif ($n -eq $bestN -and $best) { $tied = $true }
  }
  # 0.5.03：平局不算数。原先平局时按哈希顺序任取一个，本机工作区分散在 2~3 个父目录
  # 就会把数据根定到其中**某一个工作区的父目录**（如 G:\WS\proj），于是
  # {{WORKSPACE_HOME}}/proj/app 再拼一次 slot 变成 …\proj\proj\app（多套一层）。
  if ($tied) { return [pscustomobject]@{ Path = ''; Count = 0 } }
  return [pscustomobject]@{ Path = $best; Count = $bestN }
}

# 数据根解析：① 面板 dataRoot ② 显式 -WorkspaceHome ③ roots.json workspaceHome
#            ④ 本机工作区父目录众数（要求唯一且 ≥2 个工作区一致） ⑤ parent(APP_ROOT)\DSH-Workspaces ⑥ %LOCALAPPDATA%
# 语义要点：
#  - detected 只用来「在没有人为指定时兜底」，绝不能盖掉面板/显式参数（否则会把用户的选择冲掉）；
#  - 只有 1 个工作区时它的「父目录众数」恒等于它自己的父目录，等于没信息量，所以要求 Count ≥ 2。
function Resolve-DataRoot([string]$DshHome, [string]$AppRoot, [string]$ParamWorkspaceHome = '') {
  $out = [ordered]@{ Path = ''; Source = ''; Rejected = @(); PanelRejected = $false }
  $panelRoot = ''
  $f = Get-SyncRootsPath $DshHome
  if (Test-Path -LiteralPath $f) {
    try {
      $j = Get-Content -LiteralPath $f -Raw -Encoding utf8 | ConvertFrom-Json
      if ($null -ne $j.PSObject.Properties['dataRoot']) { $panelRoot = [string]$j.dataRoot }
    } catch { }
  }
  $roots = Get-SyncRoots $DshHome $AppRoot $ParamWorkspaceHome
  $cands = New-Object System.Collections.ArrayList
  if ($panelRoot) { [void]$cands.Add([pscustomobject]@{ P = $panelRoot; S = 'panel' }) }
  if ($ParamWorkspaceHome) { [void]$cands.Add([pscustomobject]@{ P = $ParamWorkspaceHome; S = 'param' }) }
  # roots.json 的 workspaceHome 在老版本里默认是 DSH 自带的「文档\deepseek-harness」，工作区搬走之后
  # 它就变成了陈旧值。只在本机真的有工作区落在它下面时才当成用户选择，否则让位给 detected/派生默认，
  # 免得把数据根重新指回一个已经不再放工作区的老目录。
  if ($roots.workspaceHome -and ([string]$roots.workspaceHome -ne $ParamWorkspaceHome)) {
    $rwh = ([string]$roots.workspaceHome).TrimEnd('\', '/')
    $holdsWs = $false
    try {
      $rp = Get-WorkspaceRegistryFilePath $DshHome
      if (Test-Path -LiteralPath $rp) {
        $rreg = Read-WorkspaceRegistryFile $rp
        $rmap = Get-WorkspacePathMap $rreg
        foreach ($k in @($rmap.Keys)) {
          $v = [string]$rmap[$k]
          if (-not $v) { continue }
          # 默认工作区天然住在「文档\deepseek-harness」下，不能拿它证明这个老目录还在放工作区
          if ((Split-Path -Leaf ($v.TrimEnd('\', '/'))) -ieq 'default-workspace') { continue }
          $vf = $v.Replace('\', '/').TrimEnd('/'); $rf = $rwh.Replace('\', '/')
          if (($vf -ieq $rf) -or $vf.StartsWith($rf + '/', [System.StringComparison]::OrdinalIgnoreCase)) { $holdsWs = $true; break }
        }
      }
    } catch { }
    if ($holdsWs -or -not (Test-Path -LiteralPath (Get-WorkspaceRegistryFilePath $DshHome))) {
      [void]$cands.Add([pscustomobject]@{ P = $rwh; S = 'roots' })
    }
  }
  $mode = Get-WorkspaceParentMode $DshHome
  if ($mode.Path -and [int]$mode.Count -ge 2) {
    [void]$cands.Add([pscustomobject]@{ P = [string]$mode.Path; S = 'detected' })
  }
  if ($AppRoot) {
    $parent = Split-Path -Parent ($AppRoot.TrimEnd('\', '/'))
    if ($parent) { [void]$cands.Add([pscustomobject]@{ P = (Join-Path $parent 'DSH-Workspaces'); S = 'derived' }) }
  }
  if ($env:LOCALAPPDATA) { [void]$cands.Add([pscustomobject]@{ P = (Join-Path $env:LOCALAPPDATA 'DSH-Workspaces'); S = 'localappdata' }) }
  foreach ($c in $cands) {
    $chk = Test-DataRootPath ([string]$c.P) $AppRoot $DshHome
    if ($chk.Ok) { $out.Path = ([string]$c.P).TrimEnd('\', '/'); $out.Source = [string]$c.S; break }
    $out.Rejected += ('{0}（{1}）：{2}' -f $c.P, $c.S, $chk.Reason)
    if ([string]$c.S -eq 'panel') { $out.PanelRejected = $true }
  }
  return [pscustomobject]$out
}

# 把数据根写进 roots.json：dataRoot 与 workspaceHome 双键同值（老版本 pick() 丢未知键时靠 workspaceHome 兜住）
# 0.5.03：只有在「来源是面板/显式参数」或「原面板值已被判定非法」时才覆盖磁盘上的 dataRoot。
# 之前 detected（众数猜测）也会被写回，等于用猜测结果把用户在面板里选的值冲掉。
function Save-DataRoot([string]$DshHome, [string]$DataRoot, [string]$Source = 'panel', [switch]$Force) {
  $f = Get-SyncRootsPath $DshHome
  $j = [ordered]@{ version = 2; appRoot = ''; dshHome = $DshHome; workspaceHome = ''; dataRoot = ''; dataRootSource = ''; custom = [ordered]@{}; confirmed = @(); updatedAt = '' }
  $priorDataRoot = ''
  $priorSource = ''
  if (Test-Path -LiteralPath $f) {
    try {
      $e = Get-Content -LiteralPath $f -Raw -Encoding utf8 | ConvertFrom-Json
      if ($e.appRoot) { $j.appRoot = [string]$e.appRoot }
      if ($e.dshHome) { $j.dshHome = [string]$e.dshHome }
      if ($e.custom) { foreach ($k in @($e.custom.PSObject.Properties.Name)) { $j.custom[$k] = [string]$e.custom.$k } }
      if ($e.confirmed) { $j.confirmed = @($e.confirmed) }
      if ($null -ne $e.PSObject.Properties['migrateDefaultWorkspace']) { $j['migrateDefaultWorkspace'] = [bool]$e.migrateDefaultWorkspace }
      if ($null -ne $e.PSObject.Properties['compat']) { $j['compat'] = $e.compat }
      if ($null -ne $e.PSObject.Properties['dataRoot']) { $priorDataRoot = [string]$e.dataRoot }
      if ($null -ne $e.PSObject.Properties['dataRootSource']) { $priorSource = [string]$e.dataRootSource }
    } catch { }
  }
  $keepPrior = $false
  if ($priorDataRoot -and -not $Force) {
    $sameAsNew = ((($priorDataRoot.TrimEnd('\', '/')).ToLowerInvariant()) -eq (($DataRoot.TrimEnd('\', '/')).ToLowerInvariant()))
    $newIsGuess = @('detected', 'derived', 'localappdata') -contains $Source
    # 旧值是人为设置的（panel/param/roots），新值只是猜的 → 不覆盖
    if ($newIsGuess -and -not $sameAsNew -and @('panel', 'param', 'roots') -contains $priorSource) { $keepPrior = $true }
    if ($newIsGuess -and -not $sameAsNew -and -not $priorSource) { $keepPrior = $true }
  }
  if ($keepPrior) {
    $j.dataRoot = $priorDataRoot
    $j.workspaceHome = $priorDataRoot
    $j.dataRootSource = $priorSource
  } else {
    $j.workspaceHome = $DataRoot
    $j.dataRoot = $DataRoot
    $j.dataRootSource = $Source
  }
  $j.updatedAt = (Get-Date).ToString('s')
  Write-TextAtomic $f (($j | ConvertTo-Json -Depth 6) + "`n")
  return $f
}

# ---------- 记忆目录 ----------
# 优先环境变量，其次本机 cordis.patch.yml 里 mnemon 的 dataDir，最后退回 <APP_ROOT>\mnemon（0.5.01 行为）
function Get-MnemonDataDirInfo([string]$AppRoot, [string]$DshHome, [string]$ProfileName = 'desktop') {
  $out = [ordered]@{ Path = ''; Source = 'default' }
  if ($env:MNEMON_DATA_DIR) { $out.Path = ([string]$env:MNEMON_DATA_DIR).TrimEnd('\', '/'); $out.Source = 'env'; return [pscustomobject]$out }
  $patch = Join-Path $DshHome ('profiles\' + $ProfileName + '\cordis.patch.yml')
  if (Test-Path -LiteralPath $patch) {
    foreach ($d in @(Get-CordisDataDirs $patch)) {
      if ([string]$d.id -ine 'mnemon') { continue }
      $v = [string]$d.dataDir
      $roots = Get-SyncRoots $DshHome $AppRoot ''
      $v = $v.Replace('{{APP_ROOT}}', (ConvertTo-FwdPath $AppRoot)).Replace('{{DSH_HOME}}', (ConvertTo-FwdPath $DshHome)).Replace('{{WORKSPACE_HOME}}', (ConvertTo-FwdPath ([string]$roots.workspaceHome)))
      if ($v -and ($v -notmatch '\{\{')) { $out.Path = $v.TrimEnd('\', '/').Replace('/', '\'); $out.Source = 'config'; return [pscustomobject]$out }
    }
  }
  $out.Path = (Join-Path $AppRoot 'mnemon')
  $out.Source = 'default'
  return [pscustomobject]$out
}

# 改写 cordis.patch.yml 里 mnemon 的 dataDir 行（保持其它内容与 BOM 原样）
function Set-CordisDataDir([string]$PatchPath, [string]$Id, [string]$NewDir) {
  if (-not (Test-Path -LiteralPath $PatchPath)) { return $false }
  $bytes = [IO.File]::ReadAllBytes($PatchPath)
  $bom = ($bytes.Length -ge 3 -and $bytes[0] -eq 0xEF -and $bytes[1] -eq 0xBB -and $bytes[2] -eq 0xBF)
  $enc = New-Object Text.UTF8Encoding($false)
  $text = $enc.GetString($bytes)
  if ($bom -and $text.Length -gt 0 -and $text[0] -eq [char]0xFEFF) { $text = $text.Substring(1) }
  $lines = $text -split "`r?`n"
  $curId = ''
  $hit = $false
  for ($i = 0; $i -lt $lines.Count; $i++) {
    if ($lines[$i] -match '^\s*-\s*id:\s*(.+?)\s*$') { $curId = $matches[1].Trim().Trim('"', "'"); continue }
    if ($curId -ieq $Id -and $lines[$i] -match '^(\s*dataDir:\s*)(.+?)(\s*)$') {
      $lines[$i] = $matches[1] + $NewDir.Replace('\', '/') + $matches[3]
      $hit = $true
      $curId = ''
    }
  }
  if (-not $hit) { return $false }
  $newText = ($lines -join "`r`n")
  [IO.File]::WriteAllText($PatchPath, $newText, (New-Object Text.UTF8Encoding($bom)))
  return $true
}

# ---------- 兼容开关（roots.json 的 compat 段，默认全开） ----------
$script:CompatDefaults = [ordered]@{
  'roots.v3Adapter'        = $true
  'roots.dataRootFromPanel' = $true
  'roots.mnemonFromConfig' = $true
  'roots.autoHealLinks'    = $true
  'roots.preferLocalPath'  = $true
  'roots.atomicWrite'      = $true
}
function Get-CompatFlags([string]$DshHome) {
  $o = [ordered]@{}
  foreach ($k in $script:CompatDefaults.Keys) { $o[$k] = [bool]$script:CompatDefaults[$k] }
  $f = Get-SyncRootsPath $DshHome
  if (Test-Path -LiteralPath $f) {
    try {
      $j = Get-Content -LiteralPath $f -Raw -Encoding utf8 | ConvertFrom-Json
      if ($j.compat) {
        foreach ($p in $j.compat.PSObject.Properties) {
          if ($o.Contains($p.Name)) { $o[$p.Name] = [bool]$p.Value }
        }
      }
    } catch { }
  }
  return $o
}
function Test-CompatFlag([string]$DshHome, [string]$Id) {
  $f = Get-CompatFlags $DshHome
  if ($f.Contains($Id)) { return [bool]$f[$Id] }
  return $true
}

# ---------- 目录链接（兼容层） ----------
function Get-DirectoryLinkState([string]$Path) {
  if (-not (Test-Path -LiteralPath $Path)) { return 'missing' }
  try {
    $it = Get-Item -LiteralPath $Path -Force
    if ($it.LinkType) { return 'link' }
    $child = @(Get-ChildItem -LiteralPath $Path -Force -ErrorAction SilentlyContinue)
    if ($child.Count -eq 0) { return 'emptydir' }
    return 'realdir'
  } catch { return 'unknown' }
}

function Ensure-DirectoryJunction([string]$LinkPath, [string]$Target) {
  $r = [ordered]@{ Ok = $false; Action = 'none'; Reason = '' }
  if (-not $Target) { $r.Reason = '目标为空'; return [pscustomobject]$r }
  if ($Target -match '^\\\\') { $r.Reason = 'UNC 目标不支持目录链接'; return [pscustomobject]$r }
  if (-not (Test-Path -LiteralPath $Target)) { $r.Reason = '目标不存在'; return [pscustomobject]$r }
  $state = Get-DirectoryLinkState $LinkPath
  if ($state -eq 'link') {
    try {
      $it = Get-Item -LiteralPath $LinkPath -Force
      $tgt = @($it.Target)[0]
      if ($tgt -and ([string]$tgt).TrimEnd('\', '/') -ieq $Target.TrimEnd('\', '/')) { $r.Ok = $true; $r.Action = 'already'; return [pscustomobject]$r }
      $r.Ok = $true; $r.Action = 'other-link'; $r.Reason = ('已是指向 {0} 的链接，未改动' -f $tgt)
      return [pscustomobject]$r
    } catch { $r.Ok = $true; $r.Action = 'link-unknown'; return [pscustomobject]$r }
  }
  if ($state -eq 'realdir') { $r.Reason = '本机是非空真实目录，绝不覆盖'; return [pscustomobject]$r }
  if ($state -eq 'emptydir') {
    try { Remove-Item -LiteralPath $LinkPath -Force -Recurse -ErrorAction Stop } catch { $r.Reason = '无法移除空目录：' + $_.Exception.Message; return [pscustomobject]$r }
  }
  $parent = Split-Path -Parent $LinkPath
  if ($parent -and -not (Test-Path -LiteralPath $parent)) { New-Item -ItemType Directory -Path $parent -Force | Out-Null }
  try {
    New-Item -ItemType Junction -Path $LinkPath -Target $Target -ErrorAction Stop | Out-Null
    $r.Ok = $true; $r.Action = 'created'
  } catch {
    $r.Reason = '建链接失败（可能需要管理员）：' + $_.Exception.Message
  }
  return [pscustomobject]$r
}

# ---------- 登记表写路径（按结构写原生字段） ----------
# $tables 是 [ordered] 字典：tables['workspaces'] / tables['environments'] 都是 [ordered] 字典
function Set-WorkspacePathInTables($tables, [string]$wsId, [string]$NewPath, [int]$Schema) {
  if (-not $tables -or -not $tables.Contains('workspaces')) { return $false }
  $ws = $tables['workspaces']
  if (-not $ws.Contains($wsId)) { return $false }
  $rec = $ws[$wsId]
  $stamp = (Get-Date).ToString('o')
  if ($Schema -eq 3) {
    if (-not $tables.Contains('environments') -or $null -eq $tables['environments']) { $tables['environments'] = [ordered]@{} }
    $envs = $tables['environments']
    $envId = ''
    if ($rec.Contains('defaultEnvironmentId')) { $envId = [string]$rec['defaultEnvironmentId'] }
    if (-not $envId -or -not $envs.Contains($envId)) {
      $envId = New-DeterministicGuid ('dsh-workspace-env:' + $wsId)
      $rec['defaultEnvironmentId'] = $envId
      $envs[$envId] = [ordered]@{ resources = @(); createdAt = $stamp; updatedAt = $stamp }
    }
    $env = $envs[$envId]
    $res = @()
    if ($env.Contains('resources') -and $env['resources']) {
      foreach ($r in @($env['resources'])) {
        $rr = [ordered]@{}
        if ($r -is [System.Collections.IDictionary]) { foreach ($k in @($r.Keys)) { $rr[$k] = $r[$k] } }
        else { foreach ($q in $r.PSObject.Properties) { $rr[$q.Name] = $q.Value } }
        if ([string]$rr['kind'] -eq 'dir') { $rr['path'] = $NewPath }
        $res += $rr
      }
    }
    if ($res.Count -eq 0) { $res = @([ordered]@{ kind = 'dir'; path = $NewPath }) }
    $env['resources'] = $res
    $env['updatedAt'] = $stamp
    return $true
  }
  $rec['path'] = $NewPath
  return $true
}

# 把 workspace.json 读成「保持顺序的字典树」，供读-改-写使用（未知字段/未知表原样保留）
function ConvertTo-OrderedRegistry($obj) {
  $tables = [ordered]@{}
  if ($obj.tables) {
    foreach ($p in $obj.tables.PSObject.Properties) {
      if ($p.Name -eq 'workspaces') { continue }
      if ($p.Name -eq 'environments') {
        $envs = [ordered]@{}
        foreach ($q in $p.Value.PSObject.Properties) {
          $rec = [ordered]@{}
          foreach ($z in $q.Value.PSObject.Properties) {
            if ($z.Name -eq 'resources') {
              $arr = @()
              foreach ($r in @($z.Value)) {
                $rr = [ordered]@{}
                foreach ($y in $r.PSObject.Properties) { $rr[$y.Name] = $y.Value }
                $arr += $rr
              }
              $rec['resources'] = $arr
            } else { $rec[$z.Name] = $z.Value }
          }
          $envs[$q.Name] = $rec
        }
        $tables['environments'] = $envs
        continue
      }
      $tables[$p.Name] = $p.Value
    }
  }
  $wsOut = [ordered]@{}
  if ($obj.tables -and $obj.tables.workspaces) {
    foreach ($p in $obj.tables.workspaces.PSObject.Properties) {
      $rec = [ordered]@{}
      foreach ($q in $p.Value.PSObject.Properties) { $rec[$q.Name] = $q.Value }
      $wsOut[$p.Name] = $rec
    }
  }
  $tables['workspaces'] = $wsOut
  return $tables
}

# ---------- 工作区迁移（把安装目录内的工作区搬到数据根） ----------
# 只做「复制 → 校验 → 改登记 → 旧位置留链接」，绝不删源目录；失败保持原状可重试。
function Move-WorkspaceToDataRoot([string]$DshHome, [string]$DataRoot, [string]$WsId, [string]$Slot, [switch]$KeepLink) {
  $r = [ordered]@{ Ok = $false; Id = $WsId; Slot = $Slot; From = ''; To = ''; Files = 0; Bytes = 0; Link = 'none'; Reason = '' }
  $regPath = Get-WorkspaceRegistryFilePath $DshHome
  if (-not (Test-Path -LiteralPath $regPath)) { $r.Reason = '本机没有 workspace.json'; return [pscustomobject]$r }
  $profile = Get-WorkspaceStorageProfile $DshHome
  if ($profile.Broken) { $r.Reason = 'workspace.json 已损坏，先修复再迁移'; return [pscustomobject]$r }
  $reg = $null
  try { $reg = Read-WorkspaceRegistryFile $regPath } catch { $r.Reason = ('读登记表失败：' + $_.Exception.Message); return [pscustomobject]$r }
  $src = Get-WorkspacePathFromRegistry $reg $WsId
  $r.From = $src
  if (-not $src) { $r.Reason = '登记表里读不到这个工作区的路径'; return [pscustomobject]$r }
  $leaf = if ($Slot) { $Slot } else { Split-Path -Leaf ($src.TrimEnd('\', '/')) }
  $dst = Join-Path $DataRoot $leaf
  $r.To = $dst
  $chk = Test-DataRootPath $dst '' $DshHome
  if (-not $chk.Ok) { $r.Reason = ('目标不合法：' + $chk.Reason); return [pscustomobject]$r }
  if ($src.TrimEnd('\', '/') -ieq $dst.TrimEnd('\', '/')) { $r.Ok = $true; $r.Reason = '已在数据根内'; return [pscustomobject]$r }
  if (Test-Path -LiteralPath $dst) {
    $child = @(Get-ChildItem -LiteralPath $dst -Force -ErrorAction SilentlyContinue)
    if ($child.Count -gt 0) { $r.Reason = ('目标已存在且非空：{0}' -f $dst); return [pscustomobject]$r }
  }
  $srcExists = Test-Path -LiteralPath $src
  if ($srcExists) {
    $files = @(Get-TreeFiles -Root $src -Quiet -SkipReparse)
    $r.Files = $files.Count
    foreach ($f in $files) { $r.Bytes += [long]$f.Length }
    $free = 0
    try { $free = [long](Get-PSDrive -Name ([IO.Path]::GetPathRoot($dst).TrimEnd(':', '\'))).Free } catch { $free = 0 }
    if ($free -gt 0 -and $free -lt [long]($r.Bytes * 1.2)) { $r.Reason = ('目标盘空间不足：需约 {0:N0} MB，剩余 {1:N0} MB' -f ($r.Bytes * 1.2 / 1MB), ($free / 1MB)); return [pscustomobject]$r }
    if (-not (Test-Path -LiteralPath $dst)) { New-Item -ItemType Directory -Path $dst -Force | Out-Null }
    $rc = Start-Process -FilePath 'robocopy.exe' -ArgumentList @(('"' + $src + '"'), ('"' + $dst + '"'), '/E', '/COPY:DAT', '/R:1', '/W:1', '/NFL', '/NDL', '/NJH', '/NJS', '/NP') -Wait -PassThru -WindowStyle Hidden
    if ($rc.ExitCode -ge 8) { $r.Reason = ('robocopy 失败，退出码 {0}' -f $rc.ExitCode); return [pscustomobject]$r }
    $dstFiles = @(Get-TreeFiles -Root $dst -Quiet -SkipReparse)
    $dstBytes = [long]0
    foreach ($f in $dstFiles) { $dstBytes += [long]$f.Length }
    if ($dstFiles.Count -ne $r.Files -or $dstBytes -ne $r.Bytes) {
      $r.Reason = ('复制校验不一致：源 {0} 文件/{1} 字节，目标 {2} 文件/{3} 字节（源目录未动，可重试）' -f $r.Files, $r.Bytes, $dstFiles.Count, $dstBytes)
      return [pscustomobject]$r
    }
  } else {
    if (-not (Test-Path -LiteralPath $dst)) { New-Item -ItemType Directory -Path $dst -Force | Out-Null }
  }
  # 改登记表（读-改-写 + 原子写）
  $backup = Join-Path $DshHome ('backups\config-' + (Get-Date -Format 'yyyyMMdd-HHmmss'))
  New-Item -ItemType Directory -Path $backup -Force | Out-Null
  Copy-Item -LiteralPath $regPath -Destination (Join-Path $backup 'workspace-registry-before.json') -Force
  $tables = ConvertTo-OrderedRegistry $reg
  $schema = $profile.Schema
  [void](Set-WorkspacePathInTables $tables $WsId $dst $schema)
  $newReg = [ordered]@{}
  if ($reg.unit) { $newReg['unit'] = $reg.unit }
  if ($reg.global) { $newReg['global'] = $reg.global }
  $newReg['tables'] = $tables
  Write-TextAtomic $regPath (((($newReg | ConvertTo-Json -Depth 20) -replace "`r`n", "`n")) + "`n")
  if ($srcExists -and $KeepLink) {
    # 0.5.03：旧位置现在是「真实非空目录」，直接建 junction 必然被拒（Ensure-DirectoryJunction 明令
    # 「本机是非空真实目录，绝不覆盖」）→ 旧目录残留、两边同时被写、数据分叉。
    # 正确顺序：复制已校验通过 → 把旧目录改名让位（保留为 *.moved-<ts>，不删）→ 在原位置建 junction。
    $state = Get-DirectoryLinkState $src
    if ($state -eq 'realdir') {
      $aside = $src.TrimEnd('\', '/') + '.moved-' + (Get-Date -Format 'yyyyMMdd-HHmmss')
      $renamed = $false
      try { Move-Item -LiteralPath $src -Destination $aside -Force -ErrorAction Stop; $renamed = $true }
      catch { $r.Link = 'failed: 旧目录无法改名让位（' + $_.Exception.Message + '）'; }
      if ($renamed) {
        $lk = Ensure-DirectoryJunction $src $dst
        if ($lk.Ok) {
          $r.Link = ('moved-aside:' + $aside)
        } else {
          # 建链接失败 → 把旧目录搬回原位，保持可继续用（登记表已指向新位置，数据在新位置也在）
          try { Move-Item -LiteralPath $aside -Destination $src -Force -ErrorAction Stop } catch { }
          $r.Link = 'failed: ' + [string]$lk.Reason
        }
      }
    } else {
      $lk = Ensure-DirectoryJunction $src $dst
      $r.Link = $(if ($lk.Ok) { [string]$lk.Action } else { 'failed: ' + [string]$lk.Reason })
    }
  }
  $r.Ok = $true
  return [pscustomobject]$r
}