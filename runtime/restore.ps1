<#
DSH 配置同步 —— 快速还原（把本机 profile 退回到某个备份快照，或直接取 git 某个提交里的配置）

为什么需要它：
  apply.ps1 每次跑之前都会在 ~\.dsh\backups\config-<时间戳>\ 打一份快照，但没有回退入口；
  真出问题（起不来、插件全挂、依赖半装）时只能手工拷文件，容易漏、且容易把当前状态也弄丢。
  本脚本把「先自保、再回退、再重装、再核对」收成一步。

用法
  powershell -File restore.ps1                        # 取 ~\.dsh\backups 下最新一份快照回退
  powershell -File restore.ps1 -BackupDir "$env:USERPROFILE\.dsh\backups\config-20261109-191310"
  powershell -File restore.ps1 -FromCommit 9acc303    # 没有快照（新机器第一次就崩）时，从仓库某个提交取配置
  powershell -File restore.ps1 -DryRun                # 只打印将要做什么，不写任何文件
  powershell -File restore.ps1 -SkipInstall           # 只还原文件，不跑 pnpm install
  powershell -File restore.ps1 -WithMnemon            # 连 <AppRoot>\mnemon 一起回（快照里有 mnemon-old 才有效）

要点
  - 回退前先把当前状态另存一份 manual-<时间戳>，回退错了还能再回退回来。
  - 只覆盖、不删除：本机多出来的文件不会被清掉（避免误删你后来新增的插件配置）。
  - 还原完按 profile\package.json 的 bundles 逐项检查能否在本机解析，缺就提示/重装依赖。
#>
param(
  [string]$RepoRoot = (Split-Path -Parent $PSCommandPath),
  [string]$DshHome = $(Join-Path $env:USERPROFILE '.dsh'),
  [string]$ProfileName = 'desktop',
  [string]$AppRoot = '',
  # 0.4.111：显式 -AppRoot / $env:DSH_APP_ROOT 无效时默认终止，避免静默回落到生产机客户端根；
  # 只有显式带本开关才允许 Warn 并回落到自动定位结果。
  [switch]$AllowAppRootFallback,
  [string]$BackupDir = '',
  [string]$FromCommit = '',
  [switch]$SkipInstall,
  [switch]$WithMnemon,
  # 时点还原：把快照之后新增的文件 / 插件一并撤走（不是真删，移进 manual-<时间戳>\rollback，可再还原）
  [switch]$RollbackToPoint,
  # 备份类型：profile=配置快照（时点回退，默认）；plugin=插件本体备份（回滚插件）；session=会话目录备份
  [ValidateSet('profile', 'plugin', 'session')]
  [string]$SnapshotKind = 'profile',
  # plugin 还原的目标：当前插件安装目录（面板会传 <插件根>，不传就按 AppRoot 下最新的 dsh-config-sync* 探测）
  [string]$PluginDir = '',
  [switch]$DryRun,
  [switch]$Force
)

$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'dsh-sync-common.ps1')

# ---------- 高级开关（0.4.28） ----------
$T = Get-SyncToggles $DshHome

# 这次还原「刚写回」的、落在 profile 目录内的相对路径（相对 $ProfileDir）。
# 用途：-RollbackToPoint 必须放过这些文件，否则刚写回就被当成「快照之后新增」搬走。
$script:RestoredRels = @{}

$ProfileDir = Join-Path $DshHome ('profiles\' + $ProfileName)
$ProfileFiles = @('package.json', 'pnpm-lock.yaml', 'pnpm-workspace.yaml', 'cordis.yml', 'cordis.patch.yml')
$HomeFiles = @('AGENTS.md', 'prompt-inject.md')

# ---------- 快照类型判定（0.4.28） ----------
# 0.4.27 只判「顶层有没有 package.json」就当成配置快照 —— plugin 快照顶层同样有 package.json，
# 于是「不指定 -BackupDir」时会选中 plugin-0.4.27-* 那份，把 profile\package.json 写成
# dsh-config-sync-plugin 的包描述（deps 23 → 1）、cordis.patch.yml 写成 862 B 的插件补丁，
# 再配 -RollbackToPoint 就从 profile 搬走 34 个文件 / 4055 KB。实测过。
# 判据与 index.js 的 classifySnapshot 对齐（那边分类是对的，只是 restore 不复用）：
#   profile：包名 dsh-profile-* 或带 dsh.profile；plugin：包名 dsh-config-sync-plugin 或带 dsh.bundle；
#   有 dependencies 也算 profile；都没有则按目录结构/名字兜底。
function Get-SnapshotKind([string]$dir) {
  if (-not $dir -or -not (Test-Path -LiteralPath $dir)) { return 'other' }
  $pkgPath = Join-Path $dir 'package.json'
  $pkg = $null
  if (Test-Path -LiteralPath $pkgPath) {
    try { $pkg = Get-Content -LiteralPath $pkgPath -Raw -Encoding utf8 | ConvertFrom-Json } catch { $pkg = $null }
  }
  $name = if ($pkg -and $pkg.name) { [string]$pkg.name } else { '' }
  if ($name -match '^dsh-profile-') { return 'profile' }
  if ($pkg -and $pkg.dsh -and $pkg.dsh.profile) { return 'profile' }
  if ($name -eq 'dsh-config-sync-plugin') { return 'plugin' }
  if ($pkg -and $pkg.dependencies -and @($pkg.dependencies.PSObject.Properties).Count -gt 0) { return 'profile' }
  if ($pkg -and $pkg.dsh -and $pkg.dsh.bundle) { return 'plugin' }
  if ($pkg) { return 'profile' }
  $leaf = Split-Path -Leaf $dir
  if ($leaf -match '^plugin-') { return 'plugin' }
  if ($leaf -match '^(session|manual|config)-') { return 'profile' }
  return 'other'
}

function Get-SnapshotProfileFileCount([string]$dir) {
  if (-not $dir) { return 0 }
  $n = 0
  foreach ($f in $ProfileFiles) { if (Test-Path -LiteralPath (Join-Path $dir $f)) { $n++ } }
  return $n
}

# 客户端根：优先复用主链路 Resolve-DshAppRoot（显式参数 → $env:DSH_APP_ROOT → 注册表 → 多盘候选）；
# 实在找不到时保留 restore 原有的 D:\DeepSeekHarness 默认路径兜底，避免旧行为报错。
function Resolve-AppRoot([string]$explicit) {
  $resolved = Resolve-DshAppRoot $explicit
  if ($resolved) { return $resolved }
  if ($explicit) { return $explicit }
  return 'D:\DeepSeekHarness'
}

# 0.4.111：按字节导出 git commit 中的单个 blob，避开 PS5.1 控制台编码对中文/UTF-8 的破坏。
# 成功返回 $true；git 退出码非 0 或异常返回 $false，由调用方给出明确 Die 文案。
function Export-GitBlobToPath([string]$commit, [string]$blobPath, [string]$dst) {
  $psi = New-Object System.Diagnostics.ProcessStartInfo
  $psi.FileName = $gitExe
  $psi.Arguments = '-C "' + $RepoRoot + '" show "' + ($commit + ':' + $blobPath) + '"'
  $psi.UseShellExecute = $false
  $psi.RedirectStandardOutput = $true
  $psi.RedirectStandardError = $true
  $psi.CreateNoWindow = $true
  $p = New-Object System.Diagnostics.Process
  $p.StartInfo = $psi
  try {
    [void]$p.Start()
    $errTask = $p.StandardError.ReadToEndAsync()
    $ms = New-Object IO.MemoryStream
    $buf = New-Object byte[] 65536
    while (($n = $p.StandardOutput.BaseStream.Read($buf, 0, $buf.Length)) -gt 0) { $ms.Write($buf, 0, $n) }
    [void]$errTask.GetAwaiter().GetResult()
    $p.WaitForExit()
    if ($p.ExitCode -ne 0) { $ms.Dispose(); return $false }
    $bytes = $ms.ToArray(); $ms.Dispose()
    $dstDir = Split-Path -Parent $dst
    if ($dstDir -and -not (Test-Path -LiteralPath $dstDir)) { New-Item -ItemType Directory -Path $dstDir -Force | Out-Null }
    [IO.File]::WriteAllBytes($dst, $bytes)
    return $true
  } catch {
    try { if ($p -and -not $p.HasExited) { $p.Kill() } } catch { }
    return $false
  }
}

# git 位置探测统一在 dsh-sync-common.ps1 里（Get-GitExe），restore 允许找不到（只影响 pnpm 安装步骤）

# 按 profile\package.json 的 bundles 逐项查能否解析（profile\node_modules 优先，再宿主磁盘/asar）
# 宿主侧统一交给 Test-HostBundle：它同时查 resources\app\dsh\node_modules 与 resources\app.asar，
# 打包版宿主不再因为 asar 里的 bundle 被误报为缺失。
function Get-UnresolvedBundles {
  $missing = New-Object System.Collections.ArrayList
  $pkgPath = Join-Path $ProfileDir 'package.json'
  if (-not (Test-Path -LiteralPath $pkgPath)) { return $missing }
  try { $pkg = Get-Content -LiteralPath $pkgPath -Raw -Encoding utf8 | ConvertFrom-Json } catch { return $missing }
  $bundles = @($pkg.dsh.profile.bundles)
  $profileModules = Join-Path $ProfileDir 'node_modules'
  foreach ($b in $bundles) {
    if ([string]::IsNullOrWhiteSpace($b)) { continue }
    $rel = [string]($b -replace '/', '\')
    $found = $false
    if (Test-Path -LiteralPath (Join-Path $profileModules (Join-Path $rel 'package.json'))) { $found = $true }
    if (-not $found -and (Test-HostBundle $AppRoot $b)) { $found = $true }
    if (-not $found) { [void]$missing.Add($b) }
  }
  return $missing
}

# 0.4.111：显式 -AppRoot / $env:DSH_APP_ROOT 无效或与解析结果不一致时默认 Die，
# 避免静默回落到生产机客户端根；带 -AllowAppRootFallback 才 Warn 回落；隐式自动定位打印采用路径。
$appRootPolicy = Resolve-DshAppRootPolicy $AppRoot
if ($appRootPolicy.explicitFallback -and -not $AllowAppRootFallback) {
  Die ("显式指定的 AppRoot 无效，为避免误改生产机客户端根已终止；确认要用自动定位请加 -AllowAppRootFallback。" +
       " 显式值：$($appRootPolicy.explicit)，自动定位值：$($appRootPolicy.resolved)")
}
if ($appRootPolicy.explicitFallback) {
  Warn ("【高危：AppRoot 已回落】显式指定的 AppRoot（$($appRootPolicy.explicit)）无效，已自动改用：$($appRootPolicy.resolved)" +
        "；本次将按此客户端根执行，请确认它不是生产机客户端根！")
} elseif ($appRootPolicy.implicit) {
  Warn "【客户端根自动定位】未显式指定 -AppRoot / DSH_APP_ROOT，已自动定位客户端根：$($appRootPolicy.resolved)（如非目标请显式传 -AppRoot）"
}
$AppRoot = Resolve-AppRoot $AppRoot
if (-not $appRootPolicy.resolved -and -not $appRootPolicy.explicit) {
  Warn "【客户端根兜底】自动定位未命中，沿用 restore 默认路径：$AppRoot"
}

Say "== DSH 配置同步 / restore =="
Say "仓库：$RepoRoot"
Say "DSH home：$DshHome"
Say "客户端：$AppRoot"
Say "profile：$ProfileDir"
if ($DryRun) { Say "模式：DryRun（只看不动）" }
Say ""

# ---------- 0. 前置检查 ----------
$proc = Get-Process -Name 'DeepSeek Harness' -ErrorAction SilentlyContinue
if ($proc -and -not $Force) {
  Die "DeepSeek Harness 仍在运行（PID: $(($proc.Id) -join ',')）。请完全退出（含托盘）后重试，或加 -Force 强制继续。"
}
if (-not (Test-Path -LiteralPath $RepoRoot)) { Warn "仓库目录不存在：$RepoRoot（仅 -FromCommit 需要它）" }
if ($SnapshotKind -eq 'profile' -and -not (Test-Path -LiteralPath $ProfileDir)) {
  if ($DryRun) { Say "  profile 目录不存在（还原时会新建）：$ProfileDir" }
  else {
    New-Item -ItemType Directory -Path $ProfileDir -Force | Out-Null
    Warn "profile 目录原本不存在，已新建：$ProfileDir"
  }
}

# ---------- 0. 插件备份 / 会话备份：不走 profile 那套时点回退，各自单独一条分支 ----------
<#
  备份根 ~\.dsh\backups 里混着三类东西（配置快照 / 插件本体备份 / 会话目录备份）。
  0.3.49 起后两类也有还原入口：先整份备份当前状态，再写回，绝不物理删除。
  为什么必须在 DSH 退出后跑：插件目录与 sessions 在客户端运行时被持有，边跑边写会被回写覆盖。
#>
function Get-PluginTarget([string]$explicit) {
  if ($explicit -and (Test-Path -LiteralPath $explicit)) { return $explicit }
  if ($AppRoot) {
    $cands = @(Get-ChildItem -LiteralPath $AppRoot -Directory -Filter 'dsh-config-sync*' -ErrorAction SilentlyContinue |
      Where-Object { -not $_.Name.EndsWith('.old') } | Sort-Object LastWriteTime -Descending)
    if ($cands.Count -gt 0) { return $cands[0].FullName }
  }
  return ''
}

<#
  目录合并复制：Copy-Item -Recurse 碰到"目标已有同名目录"时，会把整个源目录塞进去（得到 runtime\runtime），
  实测插件回滚后 runtime\sync.ps1 根本没被覆盖。这里逐层走：同名目录递归合并，文件逐份覆盖。
#>
function Copy-Tree([string]$src, [string]$dst) {
  if (-not (Test-Path -LiteralPath $dst)) { New-Item -ItemType Directory -Path $dst -Force | Out-Null }
  foreach ($item in @(Get-ChildItem -LiteralPath $src -Force)) {
    $to = Join-Path $dst $item.Name
    if ($item.PSIsContainer) { Copy-Tree $item.FullName $to }
    else { Copy-Item -LiteralPath $item.FullName -Destination $to -Force }
  }
}

if ($SnapshotKind -eq 'plugin' -or $SnapshotKind -eq 'session') {
  if (-not $BackupDir) { Die "-SnapshotKind $SnapshotKind 必须同时给 -BackupDir（哪一份备份）。面板上点该行还原时会自动带上。" }
  if (-not (Test-Path -LiteralPath $BackupDir)) { Die "备份目录不存在：$BackupDir" }
  $stamp = Get-Date -Format 'yyyyMMdd-HHmmss'

  if ($SnapshotKind -eq 'plugin') {
    $target = Get-PluginTarget $PluginDir
    if (-not $target) { Die "找不到要回滚的插件目录：请传 -PluginDir（例如 <客户端根>\dsh-config-sync-0.1.0）" }
    Say "来源：插件备份 $BackupDir"
    Say "目标：插件目录 $target"

    # 插件安装失败的半截备份会多一层 dsh-config-sync-<ver>\：真正要写回的是里面的内容
    $srcRoot = $BackupDir
    $kids = @(Get-ChildItem -LiteralPath $srcRoot -Force -ErrorAction SilentlyContinue)
    if ($kids.Count -eq 1 -and $kids[0].PSIsContainer -and $kids[0].Name -match '^dsh-config-sync') {
      $srcRoot = $kids[0].FullName
      $kids = @(Get-ChildItem -LiteralPath $srcRoot -Force -ErrorAction SilentlyContinue)
      Say "备份里只有一层安装目录，取其内容：$srcRoot"
    }
    if ($kids.Count -eq 0) { Die "这份备份里没有任何文件：$BackupDir" }

    $ver = 'unknown'
    $pkgPath = Join-Path $target 'package.json'
    if (Test-Path -LiteralPath $pkgPath) {
      try { $ver = (Get-Content -LiteralPath $pkgPath -Raw -Encoding utf8 | ConvertFrom-Json).version } catch { }
    }
    $bk = Join-Path $DshHome ('backups\plugin-' + $ver + '-' + $stamp)
    Say "先把当前插件备份到 $bk（回滚错了还能再回滚回来）"
    if ($DryRun) {
      foreach ($item in $kids) { Say ("  将写回 " + $item.Name) }
      Ok "预览完成（未写任何文件）"
      exit 0
    }
    New-Item -ItemType Directory -Path $bk -Force | Out-Null
    # 当前插件整份留底（不删、只拷；用 Copy-Tree 才不会因为同名目录出现 runtime\runtime）
    foreach ($item in @(Get-ChildItem -LiteralPath $target -Force)) {
      $to = Join-Path $bk $item.Name
      if ($item.PSIsContainer) { Copy-Tree $item.FullName $to }
      else { Copy-Item -LiteralPath $item.FullName -Destination $to -Force }
    }
    $n = 0
    foreach ($item in $kids) {
      $to = Join-Path $target $item.Name
      if ($item.PSIsContainer) { Copy-Tree $item.FullName $to }
      else { Copy-Item -LiteralPath $item.FullName -Destination $to -Force }
      $n++
    }
    Ok ("已把插件回滚到 {0} 的内容（{1} 个顶层条目）；当前插件已备份到 {2}" -f $BackupDir, $n, $bk)
    Warn '重启客户端后生效（面板上的「退出后还原」会自动重启）'
    exit 0
  }

  # session：把 --<路径编码>-- 会话目录写回 ~\.dsh\sessions
  $sessions = Join-Path $DshHome 'sessions'
  $dirs = @(Get-ChildItem -LiteralPath $BackupDir -Directory -Force -ErrorAction SilentlyContinue)
  if ($dirs.Count -eq 0) { Die "这份备份里没有会话目录（顶层应为 --xxx-- 目录）：$BackupDir" }
  Say "来源：会话备份 $BackupDir"
  Say ("目标：会话目录 {0}（共 {1} 个会话目录）" -f $sessions, $dirs.Count)
  $bk = Join-Path $DshHome ('backups\session-' + $stamp)
  if ($DryRun) {
    foreach ($d in $dirs) { Say ("  将写回 " + $d.Name) }
    Ok "预览完成（未写任何文件）"
    exit 0
  }
  if (-not (Test-Path -LiteralPath $sessions)) { New-Item -ItemType Directory -Path $sessions -Force | Out-Null }
  New-Item -ItemType Directory -Path $bk -Force | Out-Null
  $n = 0
  foreach ($d in $dirs) {
    $existing = Join-Path $sessions $d.Name
    # 目标已存在：先整份留底（不删除，只多一份拷贝）
    if (Test-Path -LiteralPath $existing) { Copy-Tree $existing (Join-Path $bk $d.Name) }
    Copy-Tree $d.FullName $existing
    $n++
  }
  Ok ("已把 {0} 个会话目录写回 {1}；同名目录先前的状态已备份到 {2}" -f $n, $sessions, $bk)
  Warn '重启客户端后可在这台机器的会话列表里看到还原后的会话'
  exit 0
}

# 0.4.111：try/finally 覆盖整条还原链路（含所有 Die / exit），确保 -FromCommit 临时快照目录必被清理。
$script:CommitTempDir = ''
try {
# ---------- 1. 确定还原来源 ----------
$mode = ''
if ($FromCommit) {
  $gitExe = Get-GitExe
  if (-not $gitExe) { Die "找不到 git，无法按提交还原。请安装 Git 或改用 -BackupDir。" }
  # 注意：不能用 "{0}^{commit}" -f ，`{commit}` 会被当成格式占位符 → "Error formatting a string"
  & $gitExe -C $RepoRoot rev-parse --verify ($FromCommit + '^{commit}') 2>&1 | Out-Null
  if ($LASTEXITCODE -ne 0) { Die "git 里找不到提交：$FromCommit" }
  $mode = 'git'
  Say "来源：git 提交 $FromCommit 的 profile\"
  if ($DryRun) {
    # DryRun 不创建临时目录；给 $BackupDir 一个安全的非空占位，保证下游 Join-Path 不因空参数崩溃
    $BackupDir = Join-Path ([IO.Path]::GetTempPath()) ('dsh-restore-commit-dryrun-' + ($FromCommit -replace '[^A-Za-z0-9_.-]', '_'))
  } else {
    # 0.4.111：把 commit 里的 profile 文件（及仓库根 HomeFiles）按字节导出到临时快照目录，
    # 令 $BackupDir 指向它，使下游 606/644/676/704/734 写后校验与备份点还原走同一条链路。
    $script:CommitTempDir = Join-Path ([IO.Path]::GetTempPath()) ('dsh-restore-commit-' + [guid]::NewGuid().ToString('N'))
    New-Item -ItemType Directory -Path $script:CommitTempDir -Force | Out-Null
    $treeOut = & $gitExe -C $RepoRoot ls-tree -r --name-only $FromCommit 2>$null
    if ($LASTEXITCODE -ne 0) { Die ("从提交 $FromCommit 导出文件列表失败（git ls-tree 退出码 $LASTEXITCODE），请检查仓库与提交是否可用。") }
    $commitPaths = @{}
    foreach ($line in @($treeOut)) { $p = ([string]$line).Trim().Replace('\', '/'); if ($p) { $commitPaths[$p] = $true } }
    $exported = 0
    foreach ($f in $ProfileFiles) {
      $blob = 'profile/' + $f
      if (-not $commitPaths.ContainsKey($blob)) { Warn "提交 $FromCommit 里没有 profile\$f，跳过"; continue }
      if (-not (Export-GitBlobToPath $FromCommit $blob (Join-Path $script:CommitTempDir $f))) {
        Die ("从提交 $FromCommit 导出 profile\$f 失败（git show 退出码非 0），已终止还原。")
      }
      $exported++
    }
    foreach ($f in $HomeFiles) {
      if (-not $commitPaths.ContainsKey($f)) { continue }
      if (-not (Export-GitBlobToPath $FromCommit $f (Join-Path $script:CommitTempDir $f))) {
        Die ("从提交 $FromCommit 导出 $f 失败（git show 退出码非 0），已终止还原。")
      }
    }
    if ($exported -eq 0) { Die ("提交 $FromCommit 里没有可导出的 profile 文件，无法按提交还原。") }
    $BackupDir = $script:CommitTempDir
    $mode = 'backup'
    Say "  已导出 commit 临时快照：$BackupDir（profile 文件 $exported 个；skills/presets/mnemon-old 不在提交中，按原语义跳过）"
  }
} else {
  if (-not $BackupDir) {
    $bkRoot = Join-Path $DshHome 'backups'
    if (-not (Test-Path -LiteralPath $bkRoot)) {
      Die "没有备份目录 $bkRoot，也没有指定 -FromCommit。若这是全新机器，本来就没有旧配置可还原：请跑 sync.ps1 pull，或 apply.ps1 -WorkspaceOnly 先落地资料。"
    }
    $cands = @(Get-ChildItem -LiteralPath $bkRoot -Directory -ErrorAction SilentlyContinue | Sort-Object LastWriteTime -Descending)
    if ($cands.Count -eq 0) {
      Die "$bkRoot 下没有任何快照。若这是全新机器，请跑 sync.ps1 pull，或用 -FromCommit 取仓库历史配置。"
    }
    # 新机器首次拉取时本机还没有 profile 文件，apply 会留下一个空快照；这类快照不能用来还原
    # （否则还原会"一个 profile 文件都没有"直接失败），所以按时间倒序找第一份带 profile 的快照。
    # 0.4.28：判据从「有 package.json」升级为「快照类型是 profile 且至少有一个 profile 文件」——
    # plugin 快照（plugin-<ver>-<stamp>）顶层也有 package.json，0.4.27 会把它当成配置快照选中。
    $guard = Test-SyncToggle $T 'restore.snapshotTypeGuard'
    if ($guard) {
      $usable = @($cands | Where-Object { (Get-SnapshotKind $_.FullName) -eq 'profile' -and (Get-SnapshotProfileFileCount $_.FullName) -gt 0 })
      $rejected = @($cands | Where-Object { (Get-SnapshotKind $_.FullName) -ne 'profile' })
    } else {
      $usable = @($cands | Where-Object { Test-Path -LiteralPath (Join-Path $_.FullName 'package.json') })
      $rejected = @()
    }
    if ($usable.Count -eq 0) {
      Die ("$bkRoot 下 {0} 份快照里都没有可用的配置快照（profile 类型且含 package.json 等文件），无法还原配置。全新机器本来就没有旧配置可退：如需回到某个提交的配置，用 -FromCommit。" -f $cands.Count)
    }
    $BackupDir = $usable[0].FullName
    if ($rejected.Count -gt 0) {
      Warn ("已按快照类型跳过 {0} 份非配置快照（插件/会话备份，不能当配置还原）：{1}" -f $rejected.Count, (($rejected | Select-Object -First 3 | ForEach-Object { $_.Name }) -join '、'))
    }
    if ($usable[0].Name -ne $cands[0].Name) {
      Warn ("最新一份 {0} 不是可用的配置快照（新机器首次拉取时本机无配置可备份），已改用 {1}" -f $cands[0].Name, $usable[0].Name)
    } else {
      Warn "未指定备份点，取最新一份：$BackupDir"
    }
  }
  if (-not (Test-Path -LiteralPath $BackupDir)) { Die "备份目录不存在：$BackupDir" }
  $mode = 'backup'
  Say "来源：备份快照 $BackupDir"
}
Say ""

# ---------- 2. 自保：先把当前状态另存一份 ----------
$stamp = Get-Date -Format 'yyyyMMdd-HHmmss'
$safety = Join-Path $DshHome ('backups\manual-' + $stamp)
$selfBkSettings = Test-SyncToggle $T 'restore.settingsSelfBackup'
if (-not $DryRun) {
  New-Item -ItemType Directory -Path $safety -Force | Out-Null
  $n = 0
  foreach ($f in $ProfileFiles) {
    $src = Join-Path $ProfileDir $f
    if (Test-Path -LiteralPath $src) { Copy-Item -LiteralPath $src -Destination (Join-Path $safety $f) -Force; $n++ }
  }
  foreach ($f in $HomeFiles) {
    $src = Join-Path $DshHome $f
    if (Test-Path -LiteralPath $src) { Copy-Item -LiteralPath $src -Destination (Join-Path $safety $f) -Force; $n++ }
  }
  # 0.4.27 只备份上面这 7 个文件，settings 下 14-15 个插件设置文件写回前完全没有自保；
  # 还原写错版本（或写回后 DSH 重建了它们）就再也回不到"还原前"那一版。
  # 0.4.28：restore.settingsSelfBackup（默认开）把 settings 命中的当前文件一并存进 manual 快照。
  if ($selfBkSettings) {
    $curSettings = @(
      'settings\dsh-windows-mcp.versions.json', 'settings\dsh-market.json', 'settings\dsh-session-manager.json',
      'settings\dsh-pet.json', 'settings\dsh-purge.json', 'settings\our-free-model.json', 'settings\redteam.json',
      'settings\task-board.json', 'settings\integrations.json', 'settings\channel-pack.json', 'settings\cache.json',
      'settings\data.json', 'settings\doubao-browser-profile.json', 'settings\dsh-browser.json'
    )
    foreach ($rel in $curSettings) {
      $src = Join-Path $DshHome $rel
      if (-not (Test-Path -LiteralPath $src)) { continue }
      $dst = Join-Path $safety $rel
      $dstDir = Split-Path -Parent $dst
      try {
        if (-not (Test-Path -LiteralPath $dstDir)) { New-Item -ItemType Directory -Path $dstDir -Force | Out-Null }
        Copy-Item -LiteralPath $src -Destination $dst -Force
        $n++
      } catch { Warn ('自保备份失败（继续）：' + $rel + ' → ' + $_.Exception.Message) }
    }
  }
  if ($n -gt 0) { Ok "已把当前状态另存到 $safety（$n 个文件），回退错了还能再回退" }
  else { Warn "当前没有可备份的配置（全新机器？），继续" }
}

# ---------- 3. 还原 profile 配置 ----------
if ($mode -eq 'git') {
  foreach ($f in $ProfileFiles) {
    if ($DryRun) { Say "  将写入 profile\$f（取自 $FromCommit）"; continue }
    $raw = (& $gitExe -C $RepoRoot show ($FromCommit + ':profile/' + $f)) -join "`n"
    if ($LASTEXITCODE -ne 0 -or [string]::IsNullOrWhiteSpace($raw)) { Warn "提交 $FromCommit 里没有 profile\$f，跳过"; continue }
    Write-TextPreserveBom (Join-Path $ProfileDir $f) ($raw + "`n")
    Ok "已写回 profile\$f"
  }
} else {
  $restored = 0
  foreach ($f in $ProfileFiles) {
    $src = Join-Path $BackupDir $f
    if (-not (Test-Path -LiteralPath $src)) { Warn "快照里没有 $f，跳过（该文件保持现状）"; continue }
    if ($DryRun) { Say "  将写回 profile\$f"; continue }
    Copy-Item -LiteralPath $src -Destination (Join-Path $ProfileDir $f) -Force
    $restored++
  }
  if (-not $DryRun -and $restored -eq 0) { Die "快照里一个 profile 文件都没有，$BackupDir 可能不是 apply 生成的备份点。" }
  if (-not $DryRun) { Ok "已写回 profile 配置 $restored 个文件" }

  foreach ($f in $HomeFiles) {
    $src = Join-Path $BackupDir $f
    if (-not (Test-Path -LiteralPath $src)) { continue }
    if ($DryRun) { Say "  将写回 $f"; continue }
    Copy-Item -LiteralPath $src -Destination (Join-Path $DshHome $f) -Force
    Ok "已写回 $f"
  }

  $bkSettings = Join-Path $BackupDir 'settings'
  if (Test-Path -LiteralPath $bkSettings) {
    # 0.3.64 修复：apply 备份时把「备份文件名 → 相对 DshHome 的原路径」写进了清单。
    # 旧版只留文件名、还原全堆到 DshHome 根（storages\workspace.json 变根 workspace.json），
    # 现按清单写回原目录；没有清单的老快照退化为写回根（至少文件还在），并明确告警。
    $bkManifest = $null
    $mfPath = Join-Path $bkSettings '__backup_manifest.json'
    if (Test-Path -LiteralPath $mfPath) {
      try { $bkManifest = Get-Content -LiteralPath $mfPath -Raw -Encoding utf8 | ConvertFrom-Json } catch { $bkManifest = $null }
    } else {
      Warn "这份快照没有 settings 备份清单（老版本备份）：设置文件只能写回 $DshHome 根目录，可能要手动挪回原位"
    }
    if ($DryRun) { Say "  将写回 settings\ 下的插件设置文件到各自原位" }
    else {
      $cnt = 0
      Get-ChildItem -LiteralPath $bkSettings -File -Force | Where-Object { $_.Name -ne '__backup_manifest.json' } | ForEach-Object {
        $prop = if ($bkManifest) { $bkManifest.PSObject.Properties[$_.Name] } else { $null }
        $rel = if ($prop) { [string]$prop.Value } else { $_.Name }
        $dest = Join-Path $DshHome $rel
        $destDir = Split-Path -Parent $dest
        if ($destDir -and -not (Test-Path -LiteralPath $destDir)) { New-Item -ItemType Directory -Path $destDir -Force | Out-Null }
        Copy-Item -LiteralPath $_.FullName -Destination $dest -Force
        # 0.4.28：记下"这次刚写回去"的相对路径。有的设置文件落在 profile 目录里
        # （settings 清单里 state.json → profiles\desktop\.dsh-market\state.json），
        # 0.4.27 写回后又被 -RollbackToPoint 当成「快照之后新增」搬到 rollback\files，
        # 等于还原完立刻失效 —— 顺序 bug，实测过。
        if ($destDir) {
          $profPrefix = $ProfileDir.TrimEnd([char]92, [char]47) + [char]92
          if ($dest.StartsWith($profPrefix, [StringComparison]::OrdinalIgnoreCase)) {
            $script:RestoredRels[$dest.Substring($profPrefix.Length)] = $true
          }
        }
        $cnt++
      }
      Ok "已写回 settings 下 $cnt 个插件设置文件到各自原位"
    }
  }
}
Say ""

# ---------- 3.5 时点回退：快照之后新增的文件与插件 ----------
<#
  「还原」不只是把快照里的文件盖回去，还要把快照之后新增的东西撤掉，否则退回去的只是一层皮：
  profile 里多出来的文件（例如新插件的 cordis 补丁、新版本的 lock）和 node_modules 里多出来的插件，
  会跟着还原后的 package.json 一起被加载，看起来就像"没还原"。
  这里把它们移进 manual 备份的 rollback 子目录并写 rollback-manifest.json —— 全部可再还原，绝不物理删除。

  0.4.28：这一段整体由开关 restore.rollbackToPoint 控制，**默认关闭**。
  0.4.27 面板走"退出后还原"时 post-exit.ps1 硬编码 RollbackToPoint=$true，于是每次还原都会
  从 profile 里搬走东西（对一份正确 config 快照实测搬走 31 个：.dsh-market 状态 5 个 +
  .plugin-manager 日志 24 个 + 2 个 cordis.patch.yml.bak-*），用户只是想还原配置却被顺带清状态。
#>
$doRollback = [bool]$RollbackToPoint -and (Test-SyncToggle $T 'restore.rollbackToPoint')
if ($RollbackToPoint -and -not $doRollback) {
  Warn '已跳过时点回退（restore.rollbackToPoint 关闭）：只写回快照内容，不动快照之后新增的文件与插件'
}
if ($doRollback) {
  $rbRoot = Join-Path $safety 'rollback'
  $rbFiles = Join-Path $rbRoot 'files'
  $rbPlugins = Join-Path $rbRoot 'plugins'
  $manifest = [ordered]@{
    at = (Get-Date).ToString('o')
    snapshot = $BackupDir
    profile = $ProfileDir
    files = @()
    plugins = @()
    errors = @()
  }

  # 快照里出现过的相对路径（restore.ps1 的快照根就是 profile 的内容，结构相同）
  # 基准路径必须先归一成**长名**：$DshHome 常是 8.3 短名（ADMINI~1），而 Get-ChildItem 返回的是长名，
  # 直接拿源字符串长度做 Substring 会把相对路径切错，于是"快照里的文件"一个都匹配不上、
  # 整个 profile 被当成新增文件搬走（隔离测试实测把 package.json 也搬走了）。
  $snapFull = if ($BackupDir -and (Test-Path -LiteralPath $BackupDir)) { (Get-Item -LiteralPath $BackupDir -Force).FullName } else { '' }
  $profFull = (Get-Item -LiteralPath $ProfileDir -Force).FullName
  $snapSet = @{}
  if ($snapFull -and $mode -eq 'backup') {
    foreach ($sf in @(Get-TreeFiles -Root $snapFull -Quiet)) {
      $rel = Get-RelPath $snapFull $sf.FullName
      if ($rel) { $snapSet[$rel] = $true }
    }
  }
  # -FromCommit 模式虽已导出临时快照，但原语义仍不做时点回退，明确跳过而不是瞎猜
  if ($FromCommit) {
    Warn '来自 git 提交的还原不做时点回退（没有可比对的快照目录）'
  } else {
    $nmPrefix = (Join-Path $profFull 'node_modules') + '\'
    $extra = @()
    $keptRestored = 0
    foreach ($f in @(Get-TreeFiles -Root $profFull -Quiet)) {
      $rel = Get-RelPath $profFull $f.FullName
      if (-not $rel) { continue }
      if ($f.FullName.StartsWith($nmPrefix, [StringComparison]::OrdinalIgnoreCase)) { continue }
      if ($snapSet.ContainsKey($rel)) { continue }
      # 0.4.28：本次还原刚写回 profile 内的文件不算「快照之后新增」
      if ($script:RestoredRels.ContainsKey($rel)) { $keptRestored++; continue }
      $extra += ,@($f.FullName, $rel)
    }
    if ($keptRestored -gt 0) { Say ("  跳过 {0} 个本次刚写回的文件（不算快照之后新增）" -f $keptRestored) }

    if ($extra.Count -gt 0) {
      if ($DryRun) {
        Say ("  将移走 {0} 个快照之后新增的文件：" -f $extra.Count)
        $extra | ForEach-Object { Say ("    - {0}" -f $_[1]) }
      } else {
        foreach ($pair in $extra) {
          $full = $pair[0]; $rel = $pair[1]
          try {
            $dest = Join-Path $rbFiles $rel
            $destDir = Split-Path -Parent $dest
            if ($destDir -and -not (Test-Path -LiteralPath $destDir)) { New-Item -ItemType Directory -Path $destDir -Force | Out-Null }
            Move-Item -LiteralPath $full -Destination $dest -Force
            $manifest.files += $rel
          } catch {
            $manifest.errors += ("$rel : " + $_.Exception.Message)
          }
        }
        if ($manifest.files.Count -gt 0) { Ok ("已移走 {0} 个快照之后新增的文件（在 rollback\files 下）" -f $manifest.files.Count) }
      }
    } else {
      Say '  没有快照之后新增的文件'
    }

    # 插件收敛：还原后的 package.json 里没有的，就是快照之后装上的
    $pkgPath = Join-Path $ProfileDir 'package.json'
    $wantDeps = @{}
    if (Test-Path -LiteralPath $pkgPath) {
      try {
        $pkg = Get-Content -LiteralPath $pkgPath -Raw -Encoding utf8 | ConvertFrom-Json
        foreach ($p in @($pkg.dependencies.PSObject.Properties)) { $wantDeps[[string]$p.Name] = $true }
      } catch { Warn '还原后的 package.json 读不出来，跳过插件收敛' }
    }

    $nm = Join-Path $profFull 'node_modules'
    $dropList = @()
    if ($wantDeps.Count -gt 0 -and (Test-Path -LiteralPath $nm)) {
      foreach ($d in @(Get-ChildItem -LiteralPath $nm -Directory -Force -ErrorAction SilentlyContinue)) {
        if ($d.Name.StartsWith('.')) { continue }
        if ($d.Name.StartsWith('@')) {
          foreach ($s in @(Get-ChildItem -LiteralPath $d.FullName -Directory -Force -ErrorAction SilentlyContinue)) {
            # 0.4.20：string+string 安全；但若左侧是 int 会触发 int 优先转换崩溃，统一 -f
            $key = '{0}/{1}' -f $d.Name, $s.Name
            if (-not $wantDeps.ContainsKey($key)) { $dropList += ,@($s.FullName, ('{0}--{1}' -f $d.Name, $s.Name), $key) }
          }
          continue
        }
        if ($d.Name -eq '.bin') { continue }
        if (-not $wantDeps.ContainsKey($d.Name)) { $dropList += ,@($d.FullName, $d.Name, $d.Name) }
      }
    }

    if ($dropList.Count -gt 0) {
      if ($DryRun) {
        Say ("  将撤走 {0} 个快照之后装上的插件：" -f $dropList.Count)
        $dropList | ForEach-Object { Say ("    - {0}" -f $_[2]) }
      } else {
        foreach ($pair in $dropList) {
          $full = $pair[0]; $safeName = $pair[1]; $depName = $pair[2]
          try {
            $item = Get-Item -LiteralPath $full -Force
            if ($item.LinkType) {
              # 链接只删链接本身：穿进链接会把别的插件的安装目录一起删掉（实测过）
              [IO.Directory]::Delete($full)
              $manifest.plugins += ('{0}（链接已删，目标目录保留）' -f $depName)
            } else {
              $dest = Join-Path $rbPlugins $safeName
              New-Item -ItemType Directory -Path $rbPlugins -Force | Out-Null
              Move-Item -LiteralPath $full -Destination $dest -Force
              $manifest.plugins += ('{0}（实体目录已移入 rollback\plugins）' -f $depName)
            }
          } catch {
            $manifest.errors += ("$depName : " + $_.Exception.Message)
          }
        }
        if ($manifest.plugins.Count -gt 0) { Ok ("已撤走 {0} 个快照之后装上的插件" -f $manifest.plugins.Count) }
      }
    } else {
      Say '  没有快照之后装上的插件'
    }

    if (-not $DryRun) {
      try {
        New-Item -ItemType Directory -Path $rbRoot -Force | Out-Null
        $json = $manifest | ConvertTo-Json -Depth 5
        [IO.File]::WriteAllText((Join-Path $rbRoot 'rollback-manifest.json'), $json, (New-Object Text.UTF8Encoding $false))
        Ok ("回退清单已写入 " + (Join-Path $rbRoot 'rollback-manifest.json'))
      } catch {
        Warn ('写回退清单失败：' + $_.Exception.Message)
      }
    }
  }
  Say ""
}

# ---------- 3.2 补齐还原：Skills / 预设 / 插件数据 / 额外路径（0.4.28 新增） ----------
<#
  0.4.27 的还原只覆盖 profile 5 个 + home 2 个 + settings 14 个 = 21 个文件。
  而 apply 生成的快照里实际有 680 个文件（config-20261126-093814 实测），
  skills 184 个、plugin-data-doubao-browser-profile 308 个、plugin-data-our-free-model 103 个……
  全都被备份了却没有任何还原入口 —— 备份覆盖率 100%，还原覆盖率 3.1%。
  这里按开关逐类补齐，落点规则与 apply.ps1 的铺开逻辑保持一致（skills→<DshHome>\skills、
  预设→<DshHome>\.agent-presets、插件数据/额外路径→按仓库 manifest 里的 src 展开）。
  全部先备份当前状态再写回，绝不物理删除。
#>
function Expand-RestoreTokens([string]$text) {
  $roots = Get-SyncRoots $DshHome $AppRoot ''
  return (Expand-TokenText $text $roots)
}

function Expand-RestoreTree([string]$dir) {
  if (-not (Test-Path -LiteralPath $dir)) { return }
  $roots = Get-SyncRoots $DshHome $AppRoot ''
  $binExt = @('.tgz', '.zip', '.png', '.jpg', '.jpeg', '.gif', '.ico', '.bmp', '.webp', '.exe', '.dll', '.wasm', '.pdf', '.dat', '.woff', '.woff2', '.ttf', '.otf', '.zst', '.zstd')
  foreach ($fi in @(Get-TreeFiles -Root $dir -Quiet)) {
    if ($binExt -contains ([IO.Path]::GetExtension($fi.Name).ToLower())) { continue }
    $safe = Get-LongPathSafe $fi.FullName
    try {
      $raw = Read-TextPreserveBom $safe
      if ($raw -match '\{\{(APP_ROOT|DSH_HOME|WORKSPACE_HOME|ROOT:[A-Za-z0-9_.\-]+)\}\}') {
        Write-TextPreserveBom $safe (Expand-TokenText $raw $roots)
      }
    } catch { }
  }
}

$restoredExtra = 0
foreach ($pair in @(
    @{ On = 'restore.skills'; Src = 'skills'; Dst = (Join-Path $DshHome 'skills'); Name = 'Skills' },
    @{ On = 'restore.presets'; Src = 'presets'; Dst = (Join-Path $DshHome '.agent-presets'); Name = 'Agent 预设' })) {
  if (-not (Test-SyncToggle $T $pair.On)) { continue }
  $srcDir = Join-Path $BackupDir $pair.Src
  if (-not (Test-Path -LiteralPath $srcDir)) { continue }
  $dirs = @(Get-ChildItem -LiteralPath $srcDir -Directory -Force -ErrorAction SilentlyContinue)
  if ($dirs.Count -eq 0) { continue }
  if ($DryRun) {
    Say ("  将写回 {0}：{1} 个目录 → {2}" -f $pair.Name, $dirs.Count, $pair.Dst)
    continue
  }
  if (-not (Test-Path -LiteralPath $pair.Dst)) { New-Item -ItemType Directory -Path $pair.Dst -Force | Out-Null }
  $bkRoot = Join-Path $safety $pair.Src
  $n = 0
  foreach ($d in $dirs) {
    $dstDir = Join-Path $pair.Dst $d.Name
    if (Test-Path -LiteralPath $dstDir) {
      $bkDst = Join-Path $bkRoot $d.Name
      if (-not (Test-Path -LiteralPath $bkRoot)) { New-Item -ItemType Directory -Path $bkRoot -Force | Out-Null }
      try { Copy-Item -LiteralPath $dstDir -Destination $bkDst -Recurse -Force } catch { Warn ('备份现有目录失败（继续）：' + $d.Name) }
    }
    Copy-Item -LiteralPath $d.FullName -Destination $dstDir -Recurse -Force
    $n++
  }
  Expand-RestoreTree $pair.Dst
  Ok ("已写回 {0} {1} 个目录 → {2}（原状态在 {3}）" -f $pair.Name, $n, $pair.Dst, $bkRoot)
  $restoredExtra += $n
}

# 插件数据：备份名 plugin-data-<slotId>，落点从仓库 plugin-data\manifest.json 的 src 展开
if (Test-SyncToggle $T 'restore.pluginData') {
  $pdMf = Join-Path $RepoRoot 'plugin-data\manifest.json'
  $slots = @()
  if (Test-Path -LiteralPath $pdMf) {
    try { $slots = @((Get-Content -LiteralPath $pdMf -Raw -Encoding utf8 | ConvertFrom-Json).slots) } catch { $slots = @() }
  } else {
    Warn '仓库里没有 plugin-data\manifest.json：只能按备份目录名猜落点，已跳过插件数据还原'
  }
  $pdN = 0
  foreach ($slot in $slots) {
    if (-not $slot.id -or -not $slot.src) { continue }
    $srcDir = Join-Path $BackupDir ('plugin-data-' + $slot.id)
    if (-not (Test-Path -LiteralPath $srcDir)) { continue }
    $expanded = Expand-RestoreTokens ([string]$slot.src)
    $miss = @(Get-MissingTokens $expanded)
    if ($miss.Count -gt 0) { Warn ('插件数据 ' + $slot.id + ' 的落点展开后仍有未配置占位符：' + ($miss -join ',')); continue }
    $dst = $expanded.Replace('/', $BS)
    if (-not $dst) { continue }
    if ($DryRun) { Say ("  将写回插件数据 {0} → {1}" -f $slot.id, $dst); continue }
    if (-not (Test-Path -LiteralPath $dst)) { New-Item -ItemType Directory -Path $dst -Force | Out-Null }
    $bk = Join-Path $safety ('plugin-data-' + $slot.id)
    CopyMerge $srcDir $dst
    if (Test-Path -LiteralPath $dst) {
      try { CopyMerge $dst $bk } catch { }
    }
    Expand-RestoreTree $dst
    Ok ('已写回插件数据 ' + $slot.id + ' → ' + $dst)
    $pdN++
  }
  if ($pdN -eq 0) { Say '  插件数据：快照里没有可还原的槽' }
  $restoredExtra += $pdN
}

# 额外路径：备份名 extra-<id>，落点从仓库 extra\manifest.json 的 src 展开
if (Test-SyncToggle $T 'restore.extra') {
  $exMf = Join-Path $RepoRoot 'extra\manifest.json'
  $items = @()
  if (Test-Path -LiteralPath $exMf) {
    try { $items = @((Get-Content -LiteralPath $exMf -Raw -Encoding utf8 | ConvertFrom-Json).items) } catch { $items = @() }
  }
  $exN = 0
  foreach ($it in $items) {
    if (-not $it.id -or -not $it.src) { continue }
    $srcDir = Join-Path $BackupDir ('extra-' + $it.id)
    if (-not (Test-Path -LiteralPath $srcDir)) { continue }
    $expanded = Expand-RestoreTokens ([string]$it.src)
    $miss = @(Get-MissingTokens $expanded)
    if ($miss.Count -gt 0) { Warn ('额外路径 ' + $it.id + ' 的落点展开后仍有未配置占位符：' + ($miss -join ',')); continue }
    $dst = $expanded.Replace('/', $BS)
    if (-not $dst) { continue }
    if ($DryRun) { Say ("  将写回额外路径 {0} → {1}" -f $it.id, $dst); continue }
    $dstParent = Split-Path -Parent $dst
    if ($dstParent -and -not (Test-Path -LiteralPath $dstParent)) { New-Item -ItemType Directory -Path $dstParent -Force | Out-Null }
    CopyMerge $srcDir $dst
    $bk = Join-Path $safety ('extra-' + $it.id)
    if (Test-Path -LiteralPath $dst) { try { CopyMerge $dst $bk } catch { } }
    Expand-RestoreTree $dst
    Ok ('已写回额外路径 ' + $it.id + ' → ' + $dst)
    $exN++
  }
  if ($exN -eq 0) { Say '  额外路径：快照里没有可还原的项' }
  $restoredExtra += $exN
}
if ($restoredExtra -gt 0) { Say ("  补齐还原合计 {0} 项（0.4.27 这些全都没有还原入口）" -f $restoredExtra) }
Say ""

# ---------- 4. 可选：记忆数据 mnemon ----------
# 0.4.27 面板与 post-exit 都不传 -WithMnemon，mnemon-old 永远还原不了。
# 0.4.28：restore.mnemon 开时即使没传 -WithMnemon 也走这一步（有快照才动手）。
$wantMnemon = [bool]$WithMnemon -or (Test-SyncToggle $T 'restore.mnemon')
if ($wantMnemon) {
  $mnSrc = Join-Path $BackupDir 'mnemon-old'
  $mnDst = Join-Path $AppRoot 'mnemon'
  if (-not (Test-Path -LiteralPath $mnSrc)) {
    if ($WithMnemon) { Warn "快照里没有 mnemon-old，跳过记忆数据（-FromCommit 模式下也不支持）" }
  } elseif ($DryRun) {
    Say "  将用 $mnSrc 覆盖 $mnDst"
  } else {
    if (Test-Path -LiteralPath $mnDst) {
      $mnBk = Join-Path $safety 'mnemon-old'
      Copy-Item -LiteralPath $mnDst -Destination $mnBk -Recurse -Force
      Warn "现有 mnemon 已另存到 $mnBk"
    }
    CopyMerge $mnSrc $mnDst
    Ok "已还原记忆数据到 $mnDst"
  }
  Say ""
}

# ---------- 4.5 写后校验（0.4.28 新增；0.4.53 加文件数上限） ----------
<#
  0.4.27 的 restore.ps1 里 Get-FileHash / Get-NormalizedHash / sha256 全部 0 命中 —— 完全没有内容校验。
  写回动作本身只要有一个 Copy-Item 被占用/权限挡掉，脚本照样报「已写回」然后 exit 0。
  这里按开关 restore.verifyAfterWrite（默认开）对刚写回的每一类文件做哈希比对，
  不一致就逐条 Warn 并写进 manual 快照的 restore-verify.json，让人知道"哪些没真落地"。
  0.4.53：restore.verifyMaxFiles（默认 5000，0=不限）。skills/presets 是全树哈希，大快照
  （几千个技能文件）会让还原收尾卡在逐文件 SHA256 上很久；超上限就按清单顺序采样核验前
  N 个，其余跳过并在统计里标明 verified/skipped——发现问题的能力保留，时间可控。
#>
if ((Test-SyncToggle $T 'restore.verifyAfterWrite') -and -not $DryRun -and $mode -eq 'backup') {
  $vMax = Get-SyncToggleNum $T 'restore.verifyMaxFiles'
  # 0.4.111：[ordered]@{} 里的普通数组是固定大小，.Add() 必抛 Collection was of a fixed size；
  # 改用 ArrayList，并在 .Add() 处统一 [void] 抑制返回的索引。
  $vStat = [ordered]@{
    at = (Get-Date).ToString('o'); snapshot = $BackupDir; checked = 0; limit = $vMax; skipped = 0
    mismatch = (New-Object System.Collections.ArrayList); missing = (New-Object System.Collections.ArrayList)
  }
  $vRoots = Get-SyncRoots $DshHome $AppRoot ''
  $pairs = New-Object System.Collections.ArrayList
  foreach ($f in $ProfileFiles) { [void]$pairs.Add(@((Join-Path $BackupDir $f), (Join-Path $ProfileDir $f))) }
  foreach ($f in $HomeFiles) { [void]$pairs.Add(@((Join-Path $BackupDir $f), (Join-Path $DshHome $f))) }
  if (Test-SyncToggle $T 'restore.skills') {
    $s = Join-Path $BackupDir 'skills'
    if (Test-Path -LiteralPath $s) {
      $sfx = (Get-Item -LiteralPath $s -Force).FullName
      foreach ($sf in @(Get-TreeFiles -Root $sfx -Quiet -SkipReparse)) {
        $rr = Get-RelPath $sfx $sf.FullName
        if ($rr) { [void]$pairs.Add(@($sf.FullName, (Join-Path (Join-Path $DshHome 'skills') $rr))) }
      }
    }
  }
  if (Test-SyncToggle $T 'restore.presets') {
    $s = Join-Path $BackupDir 'presets'
    if (Test-Path -LiteralPath $s) {
      $sfx = (Get-Item -LiteralPath $s -Force).FullName
      foreach ($sf in @(Get-TreeFiles -Root $sfx -Quiet -SkipReparse)) {
        $rr = Get-RelPath $sfx $sf.FullName
        if ($rr) { [void]$pairs.Add(@($sf.FullName, (Join-Path (Join-Path $DshHome '.agent-presets') $rr))) }
      }
    }
  }
  foreach ($pr in $pairs) {
    $src = [string]$pr[0]; $dst = [string]$pr[1]
    if (-not (Test-Path -LiteralPath $src)) { continue }
    if (-not (Test-Path -LiteralPath $dst)) { [void]$vStat.missing.Add($dst); continue }
    # 0.4.53：上限采样——核到 verifyMaxFiles 个就停（missing 不占额度，问题文件必须全部报出）
    if ($vMax -gt 0 -and $vStat.checked -ge $vMax) { $vStat.skipped++; continue }
    $vStat.checked++
    try {
      $h1 = (Get-FileHash -LiteralPath $src -Algorithm SHA256).Hash
      $h2 = (Get-FileHash -LiteralPath $dst -Algorithm SHA256).Hash
      if ($h1 -ne $h2) {
        # 0.4.111：跨机 {{DSH_HOME}}/{{APP_ROOT}}/{{WS_HOME}} 展开不同属设计内差异，
        # 先用公共库 token 归一比较，归一后仍不同才算真正不一致。
        if (-not (Test-SyncTokenNormalizedEqual $src $dst $vRoots)) { [void]$vStat.mismatch.Add($dst) }
      }
    } catch { [void]$vStat.mismatch.Add($dst) }
  }
  $bad = @($vStat.mismatch).Count + @($vStat.missing).Count
  if ($bad -eq 0) {
    if ($vStat.skipped -gt 0) {
      Ok ("写后校验通过：已核 {0} 个文件（上限 {1}，其余 {2} 个跳过），与快照逐字节一致" -f $vStat.checked, $vMax, $vStat.skipped)
    } else {
      Ok ("写后校验通过：已核 {0} 个文件，与快照逐字节一致" -f $vStat.checked)
    }
  } else {
    Warn ("还原已落地，仅写后校验发现 {0} 处差异，需人工确认（哈希不符 {1}、文件缺失 {2}），详见 restore-verify.json" -f $bad, @($vStat.mismatch).Count, @($vStat.missing).Count)
    $shown = 0
    foreach ($m in @($vStat.mismatch)) { if ($shown -ge 8) { break }; Warn ('  哈希不符：' + $m); $shown++ }
    foreach ($m in @($vStat.missing)) { if ($shown -ge 12) { break }; Warn ('  文件缺失：' + $m); $shown++ }
    try {
      [IO.File]::WriteAllText((Join-Path $safety 'restore-verify.json'), ($vStat | ConvertTo-Json -Depth 5), (New-Object Text.UTF8Encoding $false))
    } catch { }
    # 0.4.111：与落地失败（exit 1）区分，写后校验发现差异但还原已落地时退出码 3
    exit 3
  }
  Say ""
}

if ($DryRun) {
  Say "== DryRun 结束（没有写任何文件）=="
  exit 0
}

# ---------- 5. 核对：版本契约 + bundle 可解析性 ----------
$localVer = Get-HostAppVersion $AppRoot
$contractPath = Join-Path $RepoRoot 'profile\host-contract.json'
$contractVer = $null
if (Test-Path -LiteralPath $contractPath) {
  try { $contractVer = [string](Get-Content -LiteralPath $contractPath -Raw -Encoding utf8 | ConvertFrom-Json).appVersion } catch { }
}
Say "  本机 app 版本：$localVer；仓库契约：$contractVer"
if ($localVer -and $contractVer -and $localVer -ne $contractVer) {
  Warn "两端版本不一致：本机 $localVer，仓库契约 $contractVer。0.4.10 起 pull 会放行版本差异，仅实验 bundle 按契约剔除；如需完全一致请升级本机。"
}

$missing = @(Get-UnresolvedBundles)
if ($missing.Count -gt 0) {
  Warn "有 $($missing.Count) 个 bundle 在本机解析不到：$($missing -join ', ')"
} else {
  Ok "所有 bundle 都能在本机解析"
}

# ---------- 6. 重装依赖 ----------
if ($SkipInstall) {
  Warn "已指定 -SkipInstall，跳过依赖安装（缺的 bundle 若在 profile\node_modules 里，仍需手动 pnpm install）"
} elseif ($missing.Count -eq 0) {
  Ok "依赖已经齐全，跳过 pnpm install"
} else {
  $nodeExe = Join-Path $AppRoot 'resources\runtime\primary-runtime\dependencies\node\bin\node.exe'
  $pnpmCjs = Join-Path $AppRoot 'resources\runtime\primary-runtime\dependencies\pnpm\bin\pnpm.cjs'
  Push-Location $ProfileDir
  try {
    if ((Test-Path -LiteralPath $nodeExe) -and (Test-Path -LiteralPath $pnpmCjs)) {
      Say "  使用客户端内置 pnpm 按 lockfile 安装（可能需要几分钟）..."
      & $nodeExe $pnpmCjs install --frozen-lockfile
      if ($LASTEXITCODE -ne 0) {
        Warn "严格模式失败（lockfile 与 package.json 对不上），改为 --no-frozen-lockfile 重试..."
        & $nodeExe $pnpmCjs install --no-frozen-lockfile
      }
    } elseif (Get-Command pnpm -ErrorAction SilentlyContinue) {
      Say "  使用系统 pnpm 安装..."
      & pnpm install --frozen-lockfile
      if ($LASTEXITCODE -ne 0) { & pnpm install --no-frozen-lockfile }
    } else {
      Warn "找不到 pnpm。请手动在 $ProfileDir 执行：pnpm install --frozen-lockfile"
    }
  } finally {
    Pop-Location
  }

  $missing2 = @(Get-UnresolvedBundles)
  if ($missing2.Count -eq 0) { Ok "重装后所有 bundle 均可解析" }
  else { Warn "重装后仍有 $($missing2.Count) 个解析不到：$($missing2 -join ', ')。检查磁盘空间（scripts 面板会报），或回退到更早的快照。" }
}

Say ""
Say "== 还原完成 =="
Say "  profile：$ProfileDir"
Say "  当前状态另存在：$safety"
Say "  下一步：启动 DSH，确认能进到主界面；如果不正常，用 sync.ps1 status 看版本契约与 bundle 计数。"
exit 0
} finally {
  if ($script:CommitTempDir -and (Test-Path -LiteralPath $script:CommitTempDir)) {
    try { Remove-Item -LiteralPath $script:CommitTempDir -Recurse -Force }
    catch { Warn ('清理 commit 临时快照失败：' + $script:CommitTempDir + ' — ' + $_.Exception.Message) }
  }
}
