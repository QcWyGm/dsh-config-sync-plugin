<#
DSH 配置同步 —— 一条命令入口（把原来的「capture + git add + commit + push」和「git pull + apply」各收成一次调用）

用法
  pwsh -File sync.ps1 status                                  # 看仓库状态、版本契约、bundle 数（不改任何东西）
  pwsh -File sync.ps1 push                                    # 本机 → 仓库 → 远端（改完插件/技能/配置后用这个）
  pwsh -File sync.ps1 pull                                    # 远端 → 本机（换机上工 / 另一台更新后同步用这个）

  pwsh -File sync.ps1 push -AppRoot "D:\DSH"                  # 客户端不在默认目录时必须显式传（两个子脚本都会收到）
  pwsh -File sync.ps1 push -Message "加了 xx 插件"            # 自定义提交信息（默认自动生成带机器名和时间）
  pwsh -File sync.ps1 pull -AllowVersionDrift                 # 兼容旧开关：0.4.10 起版本不一致本就默认放行，0.4.74 起实验性 bundle 也不再剔除
  pwsh -File sync.ps1 push -WorkspaceOnly                     # 只推工作区/会话
  pwsh -File sync.ps1 pull -SkipInstall                       # 只铺配置，不跑 pnpm install
  pwsh -File sync.ps1 push -DeepVerify                        # 文件比较强制全量算哈希（默认大小+mtime 快筛）
  pwsh -File sync.ps1 push -ScanHistory                       # 强制全量重扫历史里的超大文件（默认按提交缓存）

设计要点
  - push 先跑 capture.ps1（本机 → 仓库），再 git add -A / commit / push，任何一步失败就停，不会带着半截状态继续。
  - pull 先 fetch 再 merge --ff-only（等价于 pull --ff-only，但只付一次网络往返；有本地改动或冲突会直接失败，不去猜怎么合并），再跑 apply.ps1（0.4.10 起版本契约只提示、不阻断拉取，0.4.74 起实验性 bundle 不再剔除）。
  - 不动选项语义：所有开关原样透传给 capture.ps1 / apply.ps1，两个脚本仍可单独调用。
#>
param(
  [Parameter(Position = 0)]
  [ValidateSet('status', 'push', 'pull')]
  [string]$Action = 'status',
  [string]$RepoRoot,
  [string]$DshHome = $(Join-Path $env:USERPROFILE '.dsh'),
  [string]$ProfileName = 'desktop',
  [string]$AppRoot = '',
  # 0.4.111：显式 -AppRoot / $env:DSH_APP_ROOT 无效时默认终止，避免静默回落到生产机客户端根；
  # 只有显式带本开关才允许 Warn 并回落到自动定位结果。
  [switch]$AllowAppRootFallback,
  [string]$WorkspaceHome = $(Join-Path $env:USERPROFILE 'Documents\deepseek-harness'),
  [string]$Message,
  [switch]$WorkspaceOnly,
  [switch]$SkipWorkspace,
  [switch]$SkipInstall,
  # 已废弃：0.4.10 起默认放行版本差异，此开关不参与判据，仅为兼容旧调用保留
  [switch]$AllowVersionDrift,
  # 推送前强制全量重扫历史里的超大文件（默认只在首次或推送被拒时才扫，省 20s）
  [switch]$ScanHistory,
  # 文件比较强制全量算哈希（默认大小+mtime 快筛，只在可疑时算），透传给 capture.ps1
  [switch]$DeepVerify,
  [switch]$Force
)

$ErrorActionPreference = 'Stop'
if (-not $RepoRoot) { $RepoRoot = $PSScriptRoot }
# 0.4.59-badge-fix A：本轮动作与 capture 完成时刻（供 Write-SyncState 落 capturedAt）
$script:SyncMode = $Action
$script:CapturedAt = ''
. (Join-Path $PSScriptRoot 'dsh-sync-common.ps1')

# ---------- 高级开关（0.4.28） ----------
$T = Get-SyncToggles $DshHome

# 是否允许越过「云端领先就停」这道闸。
# 0.4.27 面板链路上 post-exit.ps1 把 Force 硬编码成 $true，等于这道闸永远失效：
# 镜像删除可能清掉云端独有文件，而会话/附件是不可再生的。
# 0.4.28 起 post-exit 只在 safety.forceOverride 打开时才传 Force；这里再读一次开关，
# 让「只改开关、不改命令行」也能生效。命令行显式 -Force 仍然最高优先级（运维手动越过）。
$forceOverride = [bool]$Force -or (Test-SyncToggle $T 'safety.forceOverride')
if ($Force -and -not (Test-SyncToggle $T 'safety.forceOverride')) {
  Warn '本次带 -Force（命令行显式指定），已按显式越过处理；safety.forceOverride 只影响面板默认'
}

# 本动作的未同步清单从这里起算（pull 也要清：上一轮 push 的清单不能挂到这次拉取头上）
Reset-SyncNotices $DshHome $Action

# git 位置探测统一在 dsh-sync-common.ps1 里（Get-GitExe），这里只决定找不到时怎么报
$git = Get-GitExe
if (-not $git) { Die "找不到 git.exe。请先安装 Git 并加入 PATH。" }

# 客户端装哪个盘不是固定的（会被卸载重装到别处），所以 -AppRoot 传进来的值先校验；
# 0.4.111：显式 -AppRoot / $env:DSH_APP_ROOT 无效或与解析结果不一致时默认 Die，避免静默
# 回落到生产机客户端根；只有带 -AllowAppRootFallback 才 Warn 回落。隐式自动定位打印采用路径。
$appRootPolicy = Resolve-DshAppRootPolicy $AppRoot
$resolvedRoot = $appRootPolicy.resolved
if (-not $resolvedRoot) {
  Die ("找不到 DSH 客户端目录（传进来的 -AppRoot 对不上，注册表与常见位置也没有）。" +
       "装上客户端后重跑，或显式传 -AppRoot `<客户端根>`（目录里有 resources\app.asar 或 resources\app\package.json）。")
}
if ($appRootPolicy.explicitFallback) {
  if (-not $AllowAppRootFallback) {
    Die ("显式指定的 AppRoot 无效，为避免误改生产机客户端根已终止；确认要用自动定位请加 -AllowAppRootFallback。" +
         " 显式值：$($appRootPolicy.explicit)，自动定位值：$resolvedRoot")
  }
  Warn ("【高危：AppRoot 已回落】显式指定的 AppRoot（$($appRootPolicy.explicit)）无效，已自动改用：$resolvedRoot" +
        "；本次将按此客户端根执行，请确认它不是生产机客户端根！")
} elseif ($appRootPolicy.implicit) {
  Warn "【客户端根自动定位】未显式指定 -AppRoot / DSH_APP_ROOT，已自动定位客户端根：$resolvedRoot（如非目标请显式传 -AppRoot）"
}
$AppRoot = $resolvedRoot
Say ""
Say "== DSH 配置同步 / $Action =="
Say "仓库：$RepoRoot"

function Test-PullPreflight {
  # 0.4.17 拉取前置检查：把"拉完了却落不了地"的前置条件在进入 apply 之前查一遍。
  # 不替用户装插件、不猜根路径，只把会造成空工作区/空会话的条件摆出来并写 notice，
  # 避免"拉完但是空的"这种最难排查的状态。
  $fail = @()
  $scopeNow = Get-SyncScope $DshHome
  # 1) 必需组：ps1 侧 Test-SyncGroupEnabled 已恒 true，这里显式再核对，兼顾老 scope 文件
  foreach ($g in @('workspace', 'conversations')) {
    if (-not (Test-SyncGroupEnabled $scopeNow $g)) {
      Add-SyncNotice -Kind 'landing' -Path ("scope/" + $g) -Reason ("「" + $g + "」同步组未勾选，拉取无法落地工作区/会话。")
      $fail += ($g + ' 未勾选')
    }
  }
  if ($SkipWorkspace) {
    Add-SyncNotice -Kind 'landing' -Path 'switch/SkipWorkspace' -Reason '本次带了 -SkipWorkspace，会整段跳过工作区与会话。'
    $fail += '-SkipWorkspace'
  }
  # 2) 根路径：
  #    appRoot —— DSH 安装目录，开头 Resolve-DshAppRoot 已确认，这里再挡一道（必须存在）。
  #    workspaceHome —— 工作区资料根，全新机器第一次拉取时还不存在是正常的：apply 铺资料时会
  #                     自动建目录。所以"目录不存在"不拦，只有"根本没确认出路径值"才给提示，
  #                     而且也不拦拉取（否则 B 机永远卡在第一次拉取，工作区一个都落不了地）。
  $roots = Get-SyncRoots $DshHome $AppRoot $WorkspaceHome
  $rvApp = [string]$roots.appRoot
  if (-not $rvApp -or -not (Test-Path -LiteralPath $rvApp)) {
    Add-SyncNotice -Kind 'landing' -Path 'roots/appRoot' -Reason ("本机 appRoot 未确认或目录不存在：" + $rvApp + "。")
    $fail += 'appRoot 未确认'
  }
  $rvWs = [string]$roots.workspaceHome
  if (-not $rvWs) {
    # 没有工作区根值时给个可自动落地默认值，并写回 roots 供后续 capture 归一使用
    $rvWs = Join-Path $env:USERPROFILE 'Documents\deepseek-harness'
    $roots.workspaceHome = $rvWs
    Save-SyncRoots $DshHome $roots
    Warn ("workspaceHome 未确认，已用默认值：$rvWs（目录会在拉取落地时自动建）")
  }
  if (-not (Test-Path -LiteralPath $rvWs)) {
    # 目录尚不存在：直接补建，不当成失败条件
    try { New-Item -ItemType Directory -Path $rvWs -Force | Out-Null; Ok "已补建 workspaceHome 目录：$rvWs" }
    catch { Warn "补建 workspaceHome 失败（不拦拉取）：$rvWs — $($_.Exception.Message)" }
  }
  if (@($roots.confirmed).Count -eq 0) {
    Add-SyncNotice -Kind 'landing' -Path 'config-sync-roots.json' -Reason 'confirmed 为空，请在面板确认本机路径。'
  }
  # 3) link 型插件：本地 AppRoot 下缺目录、仓库也无归档 → pnpm install 必失败 → bundle 解析不到
  $pkg = Join-Path $RepoRoot 'profile\package.json'
  if (Test-Path -LiteralPath $pkg) {
    try {
      $deps = (Get-Content -LiteralPath $pkg -Raw -Encoding utf8 | ConvertFrom-Json).dependencies
      foreach ($nm in $deps.PSObject.Properties.Name) {
        $v = [string]$deps.$nm
        if ($v -like 'link:*' -and $nm -ne 'dsh-config-sync-plugin') {
          $leaf = [IO.Path]::GetFileName(($v -replace '^link:', ''))
          if ($leaf -and -not (Test-Path -LiteralPath (Join-Path ([string]$roots.appRoot) $leaf))) {
            # apply.ps1 的 local-plugins 解压同时认 .tgz 与 .zip（见 apply.ps1:1371-1445），
            # 前置检查必须一致：两种归档任一存在就算齐备。旧版只查 .tgz，把仓库里实际存在的
            # dsh-our-free-model-2.8.0.zip / dsh-purge-1.4.0.zip 误报成缺失，直接拦死拉取。
            $archTgz = Join-Path $RepoRoot ("local-plugins\" + $leaf + ".tgz")
            $archZip = Join-Path $RepoRoot ("local-plugins\" + $leaf + ".zip")
            $hasArch = (Test-Path -LiteralPath $archTgz) -or (Test-Path -LiteralPath $archZip)
            if (-not $hasArch) {
              Add-SyncNotice -Kind 'landing' -Path $nm -Reason ("link 目标 " + $leaf + " 不在 AppRoot 下、仓库也无 .tgz/.zip 归档，pnpm install 会失败。")
              $fail += ("link:" + $leaf + " 缺失")
            } else {
              Ok ("link 目标 " + $leaf + " 本地目录缺失，但仓库有归档，apply 会解压部署")
            }
          }
        }
      }
    } catch { }
  }
  if ($fail.Count -gt 0) {
    Die ("拉取前置检查未通过：" + ($fail -join '、') + "；详见 " + $DshHome + "\sync-notices.json。修正后重新拉取。")
  }
  Ok '拉取前置检查通过：scope/root/link 齐备'
}

function Get-RepoState {
  $branch = (& $git -C $RepoRoot rev-parse --abbrev-ref HEAD 2>$null)
  $head = (& $git -C $RepoRoot log -1 --oneline 2>$null)
  $dirty = @(& $git -C $RepoRoot status --porcelain 2>$null)
  return [pscustomobject]@{ Branch = $branch; Head = $head; Dirty = $dirty.Count }
}

<#
  本脚本开着 $ErrorActionPreference='Stop'：native 命令只要往 stderr 写了东西就会变成终止错误。
  git 的很多"探询"命令（如查 upstream 不存在时）正是往 stderr 报 fatal，会直接把整个脚本打断。
  所以这类只想要结果的命令统一交给 cmd 转发，丢掉 stderr，只看退出码和标准输出。
#>
function Get-GitText([string]$ArgLine) {
  $cmdLine = '"' + $git + '" -C "' + $RepoRoot + '" ' + $ArgLine + ' 2>nul'
  $raw = & "$env:ComSpec" /c $cmdLine
  # 注意：命令没有输出时 $raw 是 AutomationNull，[string] 转出来是 $null 而不是 ""，
  # 后面 .Trim() 就崩。用数组 join 兜住。
  $text = (@($raw) -join '').Trim()
  return [pscustomobject]@{ Text = $text; Code = $LASTEXITCODE }
}

# 当前分支与它的上游（新机器上 origin 是插件后补的，upstream 可能不存在，push/pull 都要据此决定带不带 -u）
function Get-BranchUpstream {
  $b = (Get-GitText 'rev-parse --abbrev-ref HEAD').Text
  $u = Get-GitText 'rev-parse --abbrev-ref --symbolic-full-name "@{upstream}"'
  $up = if ($u.Code -eq 0 -and $u.Text) { $u.Text } else { $null }
  return [pscustomobject]@{ Branch = $b; Upstream = $up }
}

# 0.4.62：清史链专用——和 Get-GitText 一样经 cmd 转发避开 EAP=Stop 的 stderr 中断，
# 但保留 2>&1 输出（Gitee 的配额/拒绝文本走 stderr，丢掉就定位不到失败原因）。
function Invoke-GitCapture([string]$ArgLine) {
  $cmdLine = '"' + $git + '" -C "' + $RepoRoot + '" ' + $ArgLine + ' 2>&1'
  $eap = $ErrorActionPreference
  $ErrorActionPreference = 'Continue'
  $raw = & "$env:ComSpec" /c $cmdLine 2>&1
  $code = $LASTEXITCODE
  $ErrorActionPreference = $eap
  return [pscustomobject]@{ Text = (@($raw) -join "`n"); Code = $code }
}

# 0.4.62：推送被远端拒收后，重建 orphan 单根快照并强制推送，把历史压到 HEAD-only 体积。
# 只在开关 safety.cleanupGitHistoryOnPushFailure 打开时由 push 失败分支调用。
# 返回 $true/$false，不在这里 Die——失败时交调用方按原始原因继续报告。
function Invoke-GitHistoryCleanup([string]$BranchName) {
  Say ""
  Say "== 推送被拒：清理 git 历史后重试（仅保留当前快照）=="
  $b = $BranchName
  if (-not $b -or $b -eq 'HEAD') { $b = 'main' }
  $tmpBranch = 'dsh-cleanup-' + (Get-Date -Format 'yyyyMMddHHmmss')
  try {
    $c1 = Invoke-GitCapture ('checkout --orphan ' + $tmpBranch)
    if ($c1.Code -ne 0) { Warn ('建立 orphan 分支失败：' + $c1.Text.Trim()); return $false }
    # 0.4.94：清史重试同样在 add 前按「排除名单」开关重写 .git/info/exclude
    Write-SyncGitExclude $DshHome $RepoRoot
    $c2 = Invoke-GitCapture 'add -A'
    if ($c2.Code -ne 0) { Warn ('暂存快照失败：' + $c2.Text.Trim()); return $false }
    $c3 = Invoke-GitCapture 'commit -m "chore: reset history to current snapshot"'
    if ($c3.Code -ne 0) { Warn ('提交快照失败：' + $c3.Text.Trim()); return $false }
    $c4 = Invoke-GitCapture ('branch -M ' + $b)
    if ($c4.Code -ne 0) { Warn ('重置分支名失败：' + $c4.Text.Trim()); return $false }
    $null = Invoke-GitCapture 'reflog expire --expire=now --all'
    $null = Invoke-GitCapture 'gc --aggressive --prune=now'
    $co = Invoke-GitCapture 'count-objects -vH'
    $sp = @($co.Text -split "`n" | Where-Object { $_ -match 'size-pack' })
    if ($sp.Count -gt 0) { Say ('  本地 ' + $sp[0].Trim()) }
    $c7 = Invoke-GitCapture ('push --force origin ' + $b)
    if ($c7.Code -ne 0) {
      Warn ('清理历史后强制推送仍失败：' + $c7.Text.Trim())
      Warn '  远端可能仍有旧对象占用配额（Gitee pre-receive 死锁），需到仓库设置页触发 GC 或清空重推。'
      return $false
    }
    $newHead = (Get-GitText 'rev-parse --short HEAD').Text
    Ok ("历史已清理并强制推送（新根提交 {0}）" -f $newHead)
    return $true
  } catch {
    Warn ('清理 git 历史时出错：' + $_.Exception.Message + '。本地可能已切到 orphan 分支，请用 git 检查后重试。')
    return $false
  }
}

# 0.4.100：配额满自动建新仓后，把当前 HEAD 树打成单根快照推到新仓。
# 新仓是空的（host 侧 autoInit:false 建仓、且已把 origin 切到新 URL），但旧历史里的大对象会
# 跟着普通 push 一起过去、再次撑爆配额；orphan 只带当前文件树，避免二次超限。
# host 侧已把 config-sync-pointer.json 写进仓库根，add -A 会把它一并纳入，另一台机器 pull 后读到即对齐。
function Invoke-PushHeadToNewRepo([string]$BranchName) {
  $b = $BranchName
  if (-not $b -or $b -eq 'HEAD') { $b = 'main' }
  $tmpBranch = 'dsh-newrepo-' + (Get-Date -Format 'yyyyMMddHHmmss')
  # 0.4.104：这函数在 1GB+ 仓库上曾整段静默 24 分钟（日志 L8311→L8312），运维误以为卡死。
  # 每步补 Say + 阶段耗时；体积只在关键节点量一次（ls-tree 在 5 万文件约 20s，不能每步都量）。
  $stepSw = [Diagnostics.Stopwatch]::StartNew()
  try {
    Say "  [快照 1/7] 建立 orphan 分支 $tmpBranch ..."
    $c1 = Invoke-GitCapture ('checkout --orphan ' + $tmpBranch)
    $stepSw.Stop()
    if ($c1.Code -ne 0) { Warn ('建 orphan 分支失败：' + $c1.Text.Trim()); return $false }
    Say ("  [快照 1/7] 完成（{0:N1}s）" -f $stepSw.Elapsed.TotalSeconds)

    Say "  [快照 2/7] 重写排除名单 + 暂存当前文件树（git add -A）..."
    $stepSw.Restart()
    Write-SyncGitExclude $DshHome $RepoRoot
    $c2 = Invoke-GitCapture 'add -A'
    $stepSw.Stop()
    if ($c2.Code -ne 0) { Warn ('暂存快照失败：' + $c2.Text.Trim()); return $false }
    $stagedCount = @((Read-GitLines 'diff --cached --name-only').Lines).Count
    Say ("  [快照 2/7] 完成：暂存 {0} 个文件（{1:N1}s）" -f $stagedCount, $stepSw.Elapsed.TotalSeconds)

    Say "  [快照 3/7] 生成单根提交..."
    $stepSw.Restart()
    $c3 = Invoke-GitCapture 'commit -m "chore: snapshot to new repo after quota exceeded"'
    $stepSw.Stop()
    if ($c3.Code -ne 0) { Warn ('提交快照失败：' + $c3.Text.Trim()); return $false }
    Say ("  [快照 3/7] 完成（{0:N1}s）" -f $stepSw.Elapsed.TotalSeconds)

    Say "  [快照 4/7] 重置分支名为 $b ..."
    $stepSw.Restart()
    $c4 = Invoke-GitCapture ('branch -M ' + $b)
    $stepSw.Stop()
    if ($c4.Code -ne 0) { Warn ('重置分支名失败：' + $c4.Text.Trim()); return $false }
    Say ("  [快照 4/7] 完成（{0:N1}s）" -f $stepSw.Elapsed.TotalSeconds)

    Say "  [快照 5/7] 清理 reflog..."
    $stepSw.Restart()
    $null = Invoke-GitCapture 'reflog expire --expire=now --all'
    $stepSw.Stop()
    Say ("  [快照 5/7] 完成（{0:N1}s）" -f $stepSw.Elapsed.TotalSeconds)

    # 0.4.104：gc --aggressive 在 1GB+ 仓库实测 24 分钟，且对 orphan 单根快照收益极小
    #（只有 1 个提交、无 delta 链可优化）。无条件降级为普通 gc，打耗时；确实要极致压缩时
    # 由运维手动 git gc --aggressive，不占同步关键路径。
    $gcArg = 'gc --prune=now'
    Say ("  [快照 6/7] 压缩对象（{0}）..." -f $gcArg)
    $stepSw.Restart()
    $null = Invoke-GitCapture $gcArg
    $stepSw.Stop()
    Say ("  [快照 6/7] 完成（{0:N1}s）" -f $stepSw.Elapsed.TotalSeconds)
    $co = Invoke-GitCapture 'count-objects -vH'
    $sp = @($co.Text -split "`n" | Where-Object { $_ -match 'size-pack' })
    if ($sp.Count -gt 0) { Say ('    本地 ' + $sp[0].Trim()) }

    Say "  [快照 7/7] 强制推送 $b 到新仓 ..."
    $stepSw.Restart()
    $c5 = Invoke-GitCapture ('push --force origin ' + $b)
    $stepSw.Stop()
    if ($c5.Code -ne 0) { Warn ('推送快照到新仓失败：' + $c5.Text.Trim()); return $false }
    Say ("  [快照 7/7] 完成（{0:N1}s）" -f $stepSw.Elapsed.TotalSeconds)
  } catch {
    Warn ('快照续推出错：' + $_.Exception.Message + '。本地可能已切到 orphan 分支，请用 git 检查后重试。')
    return $false
  }
  Ok ("快照已推送到新仓（新根提交 {0}）" -f (Get-GitText 'rev-parse --short HEAD').Text)
  return $true
}

# 记下「上次与本仓库同步成功」的时刻，只写本机、不入库。
# 面板的「本机待推送」靠它当分水岭：会话/工作区资料写了新东西、但还没 capture 进仓库时，
# git status 是干净的，只看 git 会显示"一致"，把"本机有新内容没推"这件事藏起来。
function Write-SyncState([string]$Mode) {
  try {
    if (-not (Test-Path -LiteralPath $DshHome)) { New-Item -ItemType Directory -Path $DshHome -Force | Out-Null }
    $head = ''
    try { $head = ((& $git -C $RepoRoot log -1 --format='%h' 2>$null) | Out-String).Trim() } catch {}
    # 0.4.59-badge-fix A（时序对齐）：push 时把本轮 capture 完成时刻一并落盘，作为面板
    # localPending 的分水岭；pull（或旧 state 无此字段）时清空，避免上一轮 push 的旧值污染。
    # $script:CapturedAt 由 capture.ps1 成功后写入，$script:SyncMode 在入口按 $Action 赋值。
    $capturedAt = ''
    if ($script:SyncMode -eq 'push' -and $script:CapturedAt) { $capturedAt = $script:CapturedAt }
    $state = [ordered]@{
      lastSyncAt = (Get-Date).ToString('o')
      capturedAt = $capturedAt
      mode       = $Mode
      repo       = $RepoRoot
      head       = $head
    }
    $text = ((($state | ConvertTo-Json -Depth 4) -replace "`r`n", "`n") + "`n")
    [IO.File]::WriteAllText((Join-Path $DshHome 'config-sync-state.json'), $text, (New-Object Text.UTF8Encoding($false, $false)))
  } catch {
    Warn ('写同步状态失败（不影响同步本身）：{0}' -f $_.Exception.Message)
  }
}

# git 的提交身份是**每台机器**一份：新机器上全局 user.name/email 往往是空的，
# 直接 commit 只会报 "Author identity unknown"，而 commit 的输出被 Out-Null 吞掉，
# 用户只看到「git commit 失败」，完全查不出原因（真实踩过）。
# 所以提交前先补仓库级身份：优先沿用已有配置，缺失才补一个能认出来的默认值。
function Initialize-CommitIdentity {
  $name = (Get-GitText 'config user.name').Text
  $mail = (Get-GitText 'config user.email').Text
  if ($name -and $mail) { return }
  $fallbackName = if ($env:COMPUTERNAME) { $env:COMPUTERNAME } else { 'dsh-config-sync' }
  if (-not $name) {
    & "$env:ComSpec" /c ('"' + $git + '" -C "' + $RepoRoot + '" config user.name "' + $fallbackName + '" 2>&1') | Out-Null
    Warn ("这台机器没设 git user.name，已给本仓库补上：{0}（只影响本仓库，可用 git config user.name 改）" -f $fallbackName)
  }
  if (-not $mail) {
    $fallbackMail = '{0}@localhost' -f ($fallbackName -replace '[^A-Za-z0-9\-_.]', '')
    & "$env:ComSpec" /c ('"' + $git + '" -C "' + $RepoRoot + '" config user.email "' + $fallbackMail + '" 2>&1') | Out-Null
    Warn ("这台机器没设 git user.email，已给本仓库补上：{0}" -f $fallbackMail)
  }
}

# ---------- 冲突协调（pull 专用） ----------
<#
  pull 被本地文件挡住时，git 只甩一句 "would be overwritten by merge" 就 Aborting；
  旧做法是整仓库 reset 回拉取前 —— 但「失败 → 回滚 → 再失败」会原地打转
  （真实案例：B 机落后 8 个提交，每次快进上去又被回滚打回 84f05a0，十几轮都推不上去）。
  现在改成：不猜、不硬回滚，先把「谁跟云端撞了」算清楚 + 把本机那份备份好 + 写成清单，
  面板列出来让用户逐项选「用本机 / 用云端」；选完再跑一次 pull，由本脚本按选择落地。
#>

function Get-ConflictPath { return (Join-Path $DshHome 'sync-conflicts.json') }

function Read-ConflictFile {
  $p = Get-ConflictPath
  if (-not (Test-Path -LiteralPath $p)) { return $null }
  try { return (Get-Content -LiteralPath $p -Raw -Encoding utf8 | ConvertFrom-Json) } catch { return $null }
}

function Write-ConflictFile($obj) {
  $text = ((($obj | ConvertTo-Json -Depth 8) -replace "`r`n", "`n") + "`n")
  [IO.File]::WriteAllText((Get-ConflictPath), $text, (New-Object Text.UTF8Encoding($false, $false)))
}

<#
  git 在中文目录下的路径输出会被八进制转义（"workspace/DSH\347\240\264..."），
  PowerShell 捕获外部程序输出时还会再按 ANSI 转一次码 —— 直接读 $raw 得到的路径没法用来操作文件。
  所以凡是要「按路径干活」的查询，一律 core.quotepath=false + cmd 字节重定向到临时文件 + 按 UTF-8 读。
#>
function Read-GitLines([string]$ArgLine) {
  $tmp = Join-Path ([IO.Path]::GetTempPath()) ('dsh-sync-' + [guid]::NewGuid().ToString('N') + '.txt')
  $cmdLine = '"' + $git + '" -C "' + $RepoRoot + '" -c core.quotepath=false ' + $ArgLine + ' > "' + $tmp + '" 2>nul'
  & "$env:ComSpec" /c $cmdLine | Out-Null
  $code = $LASTEXITCODE
  $lines = @()
  if (Test-Path -LiteralPath $tmp) {
    try {
      $txt = [IO.File]::ReadAllText($tmp, (New-Object Text.UTF8Encoding($false, $false)))
      $lines = @($txt -split "`n" | ForEach-Object { $_.TrimEnd("`r") } | Where-Object { $_ -ne '' })
    } catch { $lines = @() }
    Remove-Item -LiteralPath $tmp -Force -ErrorAction SilentlyContinue
  }
  return [pscustomobject]@{ Lines = $lines; Code = $code }
}

# 0.4.104（delta）：算「本次真正要推给云端的对象体积」，替代旧的全目录字节口径。
# 非首次推送（远端已有该分支历史）：只算 origin/<branch>..HEAD 的已提交增量；本轮已 git add
#   尚未 commit 的改动按工作区体积补上。git push 本就只传这些对象，它才是仓库总量闸门该衡量的量。
# 首次推送（无上游 / 远端无该分支）：退化为 HEAD 全树对象，口径与旧版一致。
# 旧口径量的是本地含 .git 全目录字节（实测 4488MB = .git 1018MB + 工作区副本 3469MB），
# 与 push 真正传输的对象无关，导致每轮必判超限、每轮 orphan 全量重建新仓（序号 2→3→4）。
function Get-PendingPushBytes([string]$Branch) {
  $b = $Branch
  if (-not $b -or $b -eq 'HEAD') { $b = 'main' }
  $remoteRef = 'origin/' + $b
  $rh = Get-GitText ('rev-parse --verify --quiet ' + $remoteRef)
  $range = if ($rh.Code -eq 0 -and $rh.Text.Trim()) { $remoteRef + '..HEAD' } else { 'HEAD' }
  $sum = [long]0
  # 经 cmd 转发避免 EAP=Stop 下 git stderr 被包成 NativeCommandError；rev-list 的对象喂给 cat-file 求和。
  $cmd = '"' + $git + '" -C "' + $RepoRoot + '" rev-list --objects --no-object-names ' + $range +
         ' 2>nul | "' + $git + '" -C "' + $RepoRoot + '" cat-file --batch-check="%(objectsize)" 2>nul'
  try {
    foreach ($r in @(& "$env:ComSpec" /c $cmd)) {
      if ($r -match '^\s*(\d+)\s*$') { $sum += [long]$Matches[1] }
    }
  } catch { }
  # 本轮已暂存、尚未 commit 的改动按工作区体积补上（首推/续推都适用，偏保守不会漏算）
  try {
    foreach ($rel in @((Read-GitLines 'diff --cached --name-only').Lines)) {
      $full = Join-Path $RepoRoot $rel
      if (Test-Path -LiteralPath $full -PathType Leaf) {
        try { $sum += [long]([IO.FileInfo]::new($full)).Length } catch { }
      }
    }
  } catch { }
  return $sum
}

# 取云端某版本文件的内容（文本）；取不到返回 $null
function Get-BlobText([string]$Spec) {
  $tmp = Join-Path ([IO.Path]::GetTempPath()) ('dsh-blob-' + [guid]::NewGuid().ToString('N') + '.txt')
  $cmdLine = '"' + $git + '" -C "' + $RepoRoot + '" show "' + $Spec + '" > "' + $tmp + '" 2>nul'
  & "$env:ComSpec" /c $cmdLine | Out-Null
  $code = $LASTEXITCODE
  $text = $null
  if ($code -eq 0 -and (Test-Path -LiteralPath $tmp)) {
    try { $text = [IO.File]::ReadAllText($tmp, (New-Object Text.UTF8Encoding($false, $false))) } catch { $text = $null }
  }
  if (Test-Path -LiteralPath $tmp) { Remove-Item -LiteralPath $tmp -Force -ErrorAction SilentlyContinue }
  return $text
}

function Test-BinaryPath([string]$Path) {
  $ext = [IO.Path]::GetExtension($Path).ToLowerInvariant()
  return ($ext -in @('.zstd', '.zip', '.tgz', '.gz', '.png', '.jpg', '.jpeg', '.db', '.sqlite', '.bin', '.exe', '.dll', '.node', '.pdf', '.ico', '.wav', '.mp4'))
}

# ---------- 冲突备份目录：命名、本机/云端两份副本 ----------
# 目录名带中英说明，打开 ~\.dsh\backups 一眼能看出这份是什么；
# 本机版与云端版分目录存放，面板对两边都能单独还原。
$ConflictBackupSuffix = '拉取冲突-Pull-conflict'
$ConflictLocalDirName = '本机-Local'
$ConflictCloudDirName = '云端-Cloud'
$ConflictReadmeName = '说明-README.txt'
$ConflictSnapshotName = '清单-Conflicts.json'

function Get-LocalCopyDir([string]$BackupDir) {
  $new = Join-Path $BackupDir $ConflictLocalDirName
  if (Test-Path -LiteralPath $new) { return $new }
  $old = Join-Path $BackupDir 'files'   # 0.3.17 最早那版用的目录名
  if (Test-Path -LiteralPath $old) { return $old }
  return $new
}

function Get-CloudCopyDir([string]$BackupDir) {
  $new = Join-Path $BackupDir $ConflictCloudDirName
  if (Test-Path -LiteralPath $new) { return $new }
  $old = Join-Path $BackupDir 'files-cloud'
  if (Test-Path -LiteralPath $old) { return $old }
  return $new
}

<#
  把 git 里的某个 blob（ref:path）按字节原样落盘。
  不能用 Get-Content/Set-Content 中转 —— .zstd/.tgz 这类二进制会被转码写坏；
  这里走 cmd 的 > 重定向（与 Read-GitLines 同一套），写完核对字节数。
#>
function Save-BlobToFile([string]$Spec, [string]$DstPath, [int64]$ExpectSize = -1) {
  $dir = Split-Path -Parent $DstPath
  if (-not (Test-Path -LiteralPath $dir)) { New-Item -ItemType Directory -Path $dir -Force | Out-Null }
  $cmdLine = '"' + $git + '" -C "' + $RepoRoot + '" cat-file blob "' + $Spec + '" > "' + $DstPath + '" 2>nul'
  & "$env:ComSpec" /c $cmdLine | Out-Null
  if ($LASTEXITCODE -ne 0 -or -not (Test-Path -LiteralPath $DstPath)) { return $false }
  if ($ExpectSize -ge 0) {
    try { if ((Get-Item -LiteralPath $DstPath -Force).Length -ne $ExpectSize) { return $false } } catch { return $false }
  }
  return $true
}

function Write-ConflictReadme([string]$BackupDir, $Report) {
  $lines = @(
    'DSH 配置同步 —— 拉取冲突备份',
    'DSH config sync — pull conflict backup',
    '',
    ('生成时间 / Created at        : ' + $Report.at),
    ('仓库目录 / Repo directory    : ' + $Report.repo),
    ('同步前 HEAD / HEAD before    : ' + $Report.head),
    ('云端引用 / Remote ref        : ' + $Report.remote),
    ('云端 HEAD / Remote head      : ' + $Report.remoteHead),
    ('冲突条目 / Conflicting files : ' + @($Report.items).Count),
    '',
    '目录里有什么 / What is inside',
    ('  ' + $ConflictLocalDirName + '\      每个冲突文件的「本机版本」（冲突发生时工作区的原始内容）'),
    ('  ' + $ConflictCloudDirName + '\      每个冲突文件的「云端版本」（git show ' + $Report.remote + ':<路径>）'),
    ('  ' + $ConflictSnapshotName + '   本次冲突清单快照（JSON，含每项当时的选择）'),
    ('  说明-README.txt             本文件（中英双语）'),
    '',
    '两种副本都在这里，结构与本机仓库一一对应（相对路径相同）。',
    'Both copies are kept here, mirroring the repo layout (same relative paths).',
    '',
    '怎么还原 / How to restore',
    '  面板 / Panel：配置同步 → 同步冲突 → 展开任一项 → 「还原本机副本」或「还原云端副本」。',
    '                Config sync → Sync conflicts → expand a row → "Restore local copy" / "Restore cloud copy".',
    '  命令行 / CLI：把本目录里对应副本复制回仓库的同名路径即可。',
    '                Copy the corresponding file from this folder back to the same path in the repo.',
    '',
    '还原任意一份都不会删除另一份，也不改写 git 历史。',
    'Restoring one never deletes the other and never rewrites git history.',
    '',
    '条目明细 / Files'
  )
  foreach ($it in @($Report.items)) {
    $lines += ('  ' + $it.path + '  [' + $it.kind + ']  本机/Local ' + $it.localSize + 'B（备份 ' + $it.localSaved + '）  云端/Cloud ' + $it.remoteSize + 'B（备份 ' + $it.cloudSaved + '）')
  }
  # 分支分叉处理（同样展示在备份 README 里，面板「同步冲突」卡另有一份）
  if ($Report.divergence) {
    $dv = $Report.divergence
    $lines += ''
    $lines += '⚠ 分支分叉 / Diverged branches'
    $lines += ('  本地领先 ' + $dv.localAhead + ' 个提交，云端领先 ' + $dv.remoteAhead + ' 个；merge --ff-only 无法快进。')
    $lines += '  处理方式（选一条执行，再点「立即拉取」）：'
    @($dv.steps -split "`n") | ForEach-Object { $lines += ('    ' + $_) }
    $lines += ''
  }
  $text = (($lines -join "`r`n") + "`r`n")
  [IO.File]::WriteAllText((Join-Path $BackupDir $ConflictReadmeName), $text, (New-Object Text.UTF8Encoding($false, $false)))
}

function Get-PreviewText([string]$Text, [int]$Max = 1500) {
  if ($null -eq $Text) { return '' }
  if ($Text.Length -eq 0) { return '' }
  # 二进制内容不往 JSON 里塞：含 NUL 就整体放弃预览
  if ($Text.IndexOf([char]0) -ge 0) { return '' }
  if ($Text.Length -gt $Max) { return ($Text.Substring(0, $Max) + "`n…[已截断，原文共 " + $Text.Length + " 字符]") }
  return $Text
}

<#
  算出「本地会被云端覆盖、因而挡住快进」的文件，落一份备份 + 清单 JSON，返回条目数（0 = 没冲突）。
  只认 ff 可行的场景：本地领先远端时不叫冲突，那是另一回事（pull --ff-only 会明确报 not possible to fast-forward）。
#>
# PS 函数：检测本地提交导致分叉（返回 $null 表示无分叉阻碍）
# 返回值字段供 sync-conflicts.json 的 divergence 段与面板展示使用
function Get-DivergenceInfo([string]$RemoteRef, [string]$HeadBefore) {
  # 远端已是 HEAD 祖先 → 能快进，无分叉问题
  $anc = (Get-GitText ('merge-base --is-ancestor HEAD ' + $RemoteRef))
  if ($anc.Code -eq 0) { return $null }
  # HEAD 已是远端祖先 → 本地落后，正常快进场景
  $behind = (Get-GitText ('merge-base --is-ancestor ' + $RemoteRef + ' HEAD'))
  if ($behind.Code -eq 0) { return $null }

  $remoteHead  = (Get-GitText ('rev-parse --short ' + $RemoteRef)).Text
  $localAhead  = (Get-GitText ('rev-list --count ' + $RemoteRef + '..HEAD')).Text
  $remoteAhead = (Get-GitText ('rev-list --count HEAD..' + $RemoteRef)).Text
  $baseFull = (Get-GitText ('merge-base HEAD ' + $RemoteRef)).Text
  $branchNow   = (Get-GitText 'rev-parse --abbrev-ref HEAD').Text
  if ($localAhead -notmatch '^[0-9]+$') { $localAhead = '0' }
  if ($remoteAhead -notmatch '^[0-9]+$') { $remoteAhead = '0' }

  # 处理方式写清楚：可逆、不丢本机提交；双机并发 push 是根因
  $steps = @(
    '① 看分叉：git -C "<repo>" log --oneline --graph --decorate --all -10'
    ('② 保留本机提交：git -C "<repo>" rebase origin/' + $branchNow + ' 把本机提交接到远端最新之后（有冲突解决后 git rebase --continue）')
    ('   推送：git -C "<repo>" push origin ' + $branchNow + '，再点「立即拉取」')
    ('③ 不要本机提交：git -C "<repo>" reset --hard origin/' + $branchNow + '（会丢弃本机提交，先备份），再点「立即拉取」')
    '④ 根因是双机同时 push 同一仓库：固定一台推送、另一台只拉取，避免再次分叉'
  ) -join [Environment]::NewLine

  return [pscustomobject]@{
    kind        = 'diverged'
    remoteHead  = $remoteHead
    localAhead  = [int]$localAhead
    remoteAhead = [int]$remoteAhead
    base        = $(if ($baseFull.Length -ge 7) { $baseFull.Substring(0, 7) } else { $baseFull })
    branch      = $branchNow
    steps       = $steps
    at          = (Get-Date).ToString('o')
  }
}

function New-ConflictReport([string]$RemoteRef, [string]$HeadBefore) {
  $cloud = @((Read-GitLines ('diff --name-only HEAD ' + $RemoteRef)).Lines)
  if ($cloud.Count -eq 0) { return 0 }
  $untracked = @((Read-GitLines 'ls-files --others --exclude-standard').Lines)
  $modified = @((Read-GitLines 'diff --name-only').Lines)
  $remoteHead = (Get-GitText ('rev-parse --short ' + $RemoteRef)).Text

  $stamp = Get-Date -Format 'yyyyMMdd-HHmmss'
  $backupDir = Join-Path (Join-Path $DshHome 'backups') ('conflict-' + $stamp + '-' + $ConflictBackupSuffix)
  $localDir = Join-Path $backupDir $ConflictLocalDirName
  $cloudDir = Join-Path $backupDir $ConflictCloudDirName
  $items = @()
  foreach ($rel in $cloud) {
    $isUntracked = ($untracked -contains $rel)
    $isModified = ($modified -contains $rel)
    if (-not ($isUntracked -or $isModified)) { continue }
    $full = Join-Path $RepoRoot $rel
    $kind = 'modified'
    if ($isUntracked) { $kind = 'untracked' }
    $localSize = 0
    $localSaved = $false
    if (Test-Path -LiteralPath $full) {
      try { $localSize = (Get-Item -LiteralPath $full -Force).Length } catch { $localSize = 0 }
      $dst = Join-Path $localDir $rel
      New-Item -ItemType Directory -Path (Split-Path -Parent $dst) -Force | Out-Null
      Copy-Item -LiteralPath $full -Destination $dst -Force
      # 0.4.27 只比长度：同长度的不同内容照样算「备份成功」，冲突清单里写 localSaved=true，
      # 用户选「用本机」时拿回来的却是坏副本。0.4.28 起 safety.conflictBackupHash（默认开）改比哈希。
      if (Test-SyncToggle $T 'safety.conflictBackupHash') {
        try {
          $h1 = (Get-FileHash -LiteralPath $full -Algorithm SHA256).Hash
          $h2 = (Get-FileHash -LiteralPath $dst -Algorithm SHA256).Hash
          $localSaved = ($h1 -eq $h2)
        } catch { $localSaved = $false }
      } else {
        try { $localSaved = ((Get-Item -LiteralPath $dst -Force).Length -eq $localSize) } catch { $localSaved = $false }
      }
      if (-not $localSaved) { Warn ('本机副本备份校验失败：' + $rel + '（这一项只能用云端副本）') }
    }
    $remoteSize = 0
    $sz = (Get-GitText ('cat-file -s "' + $RemoteRef + ':' + $rel + '"')).Text
    if ($sz -match '^\d+$') { $remoteSize = [int64]$sz }
    # 云端也留一份，且必须字节原样：Save-BlobToFile 走 cmd 重定向，不经 PowerShell 转码
    $cloudSaved = Save-BlobToFile ($RemoteRef + ':' + $rel) (Join-Path $cloudDir $rel) $remoteSize
    if (-not $cloudSaved) { Warn ('云端副本备份失败：' + $rel + '（这一项只能用本机副本）') }
    $binary = Test-BinaryPath $rel
    $localPreview = ''
    $remotePreview = ''
    if (-not $binary) {
      if (Test-Path -LiteralPath $full) {
        try { $localPreview = Get-PreviewText ([IO.File]::ReadAllText($full, (New-Object Text.UTF8Encoding($false, $false))) ) } catch { $localPreview = '' }
      }
      $remotePreview = Get-PreviewText (Get-BlobText ($RemoteRef + ':' + $rel))
    }
    $items += [ordered]@{
      path          = $rel
      kind          = $kind
      localSize     = $localSize
      remoteSize    = $remoteSize
      binary        = $binary
      localPreview  = $localPreview
      remotePreview = $remotePreview
      localSaved    = $localSaved
      cloudSaved    = $cloudSaved
      choice        = ''
    }
  }
  if ($items.Count -eq 0) { return 0 }
  $report = [ordered]@{
    at         = (Get-Date).ToString('o')
    repo       = $RepoRoot
    head       = $HeadBefore
    remote     = $RemoteRef
    remoteHead = $remoteHead
    backupDir  = $backupDir
    items      = $items
  }
  Write-ConflictFile $report
  Write-ConflictReadme $backupDir $report
  # 清单本身留一份在备份目录里，事后能核对「当时给了哪些选项、选了哪边」
  try { [IO.File]::Copy((Get-ConflictPath), (Join-Path $backupDir $ConflictSnapshotName), $true) } catch { }
  return $items.Count
}

<#
  按清单里的 choice 落地：
    cloud —— 删掉工作区那份（备份已在 conflict-<ts>\files），让云端版本能落地
    local —— 同样先删（已备份）；pull 成功后由 Restore-LocalKept 写回，成为本地改动，下次 push 带上
    ''    —— 没选，保持原样（这次 pull 仍会被它挡住）
  只删普通文件：目录/链接不动，避免误删整棵会话树。
#>
function Resolve-ConflictChoices($Report) {
  $cloud = 0; $local = 0; $pending = 0
  foreach ($it in @($Report.items)) {
    $choice = [string]$it.choice
    $full = Join-Path $RepoRoot $it.path
    if ($choice -eq 'cloud' -or $choice -eq 'local') {
      if (Test-Path -LiteralPath $full) {
        try {
          $info = Get-Item -LiteralPath $full -Force
          if (-not $info.PSIsContainer) { Remove-Item -LiteralPath $full -Force }
        } catch { Warn ('清不掉：' + $it.path + ' — ' + $_.Exception.Message) }
      }
      if ($choice -eq 'cloud') { $cloud++ } else { $local++ }
    } else { $pending++ }
  }
  return [pscustomobject]@{ Cloud = $cloud; Local = $local; Pending = $pending }
}

function Restore-LocalKept($Report) {
  $n = 0
  foreach ($it in @($Report.items)) {
    if ([string]$it.choice -ne 'local') { continue }
    $src = Join-Path (Get-LocalCopyDir $Report.backupDir) $it.path
    if (-not (Test-Path -LiteralPath $src)) { continue }
    $dst = Join-Path $RepoRoot $it.path
    New-Item -ItemType Directory -Path (Split-Path -Parent $dst) -Force | Out-Null
    Copy-Item -LiteralPath $src -Destination $dst -Force
    $n++
  }
  return $n
}

# ---------- status ----------
if ($Action -eq 'status') {
  $st = Get-RepoState
  Say "分支：$($st.Branch)"
  Say "HEAD：$($st.Head)"
  if ($st.Dirty -eq 0) { Ok "工作区干净" } else { Warn "工作区有 $($st.Dirty) 项未提交" }
  $app = Get-HostAppVersion $AppRoot
  $contract = $null
  $cp = Join-Path $RepoRoot 'profile\host-contract.json'
  if (Test-Path -LiteralPath $cp) {
    try { $contract = [string](Get-Content -LiteralPath $cp -Raw -Encoding utf8 | ConvertFrom-Json).appVersion } catch { $contract = $null }
  }
  if ($app -and $contract) {
    if ($app -eq $contract) { Ok "版本一致：app = $app" }
    else { Warn "版本不一致（仅提示，不阻断拉取）：本机 app = $app，仓库契约 = $contract —— 0.4.10 起照常同步" }
  } else {
    Warn ("版本信息不全：本机 app = {0}，仓库契约 = {1}" -f $app, $contract)
  }
  $pkg = Join-Path $RepoRoot 'profile\package.json'
  if (Test-Path -LiteralPath $pkg) {
    $b = @((Get-Content -LiteralPath $pkg -Raw -Encoding utf8 | ConvertFrom-Json).dsh.profile.bundles)
    Say "仓库 bundle 清单：$($b.Count) 项（其中实验性 $(@($b | Where-Object { $_ -like '@deepseek-ai/dsh-experimental-*' }).Count) 项）"
  }
  Say ""
  return
}

# ---------- 公共：判断 DSH 是否在跑（push 抓配置前提醒，pull 铺配置前必须退出） ----------
function Test-DshRunning {
  return [bool](Get-Process -Name 'DeepSeek Harness' -ErrorAction SilentlyContinue)
}

# ---------- 公共：仓库还没克隆时自己拉下来（新机器只装了插件的情况） ----------
<#
  插件在「本机仓库」里配的路径可能是新建的空目录、甚至还不存在（新机器还没 clone）。
  这里做首次初始化：建目录 → git init → 补 origin（地址取插件设置里的云端仓库）→ fetch → 切到 main。
  用 init+fetch+checkout 而不是 git clone，是因为目录里已经躺着插件生成的 同步-*.cmd，
  clone 会拒绝非空目录；这些 .cmd 不在版本库里，checkout 不会动它们。
#>
# 云端地址：插件设置里那份（面板保存的就是它）。读不到返回空串，由调用方决定怎么报。
# 0.4.100：读取路径统一走 Get-ConfigSyncSettingsPath（CONFIG_SYNC_SETTINGS_PATH 可覆盖，
# 供 smoke-e2e 用私有 settings，绝不污染真实配置），回退 <DshHome>\dsh-config-sync.json。
function Get-SettingsRemoteUrl {
  $settingsFile = Get-ConfigSyncSettingsPath $DshHome
  if (-not (Test-Path -LiteralPath $settingsFile)) { return '' }
  try {
    $obj = Get-Content -LiteralPath $settingsFile -Raw -Encoding utf8 | ConvertFrom-Json
    if ($obj.remoteUrl) { return [string]$obj.remoteUrl }
  } catch { }
  return ''
}

<#
  云端仓库有几个分支：0 = 空仓库（还没推过任何东西），-1 = 连不上/没配地址（判不了）。
  只服务一处判断：本机还是空目录时，云端到底有没有东西可拉 —— 没有就允许「初始化推送」。
  用 ls-remote 而不是 fetch：纯查询，不写本地 refs，失败也不留半截状态。
#>
function Get-RemoteHeads([string]$RemoteUrl) {
  if (-not $RemoteUrl) { return -1 }
  $line = '"' + $git + '" ls-remote --heads "' + $RemoteUrl + '" 2>&1'
  $out = (@(& "$env:ComSpec" /c $line) -join "`n")
  if ($LASTEXITCODE -ne 0) { return -1 }
  return @($out -split "`n" | Where-Object { $_ -match 'refs/heads/' }).Count
}

function Get-OversizedHistory([long]$Limit) {
  # 全量扫 HEAD 的树，返回超过 Limit 的 blob。5 万文件的仓库约 20s，只在首次/被拒/手动 -ScanHistory 时跑。
  # ls-tree 的路径同样会因 quotepath 被八进制转义，走 Read-GitLines 拿真实路径（-l 不会破坏 tab 分隔）
  $res = @()
  $out = @((Read-GitLines 'ls-tree -r -l HEAD').Lines)
  foreach ($line in $out) {
    if ($line -match '^\d+\s+blob\s+[0-9a-f]+\s+(\d+)\t(.+)$') {
      $sz = [long]$Matches[1]
      if ($sz -ge $Limit) { $res += [pscustomobject]@{ Rel = [string]$Matches[2]; Bytes = $sz } }
    }
  }
  # 注意：不能写 `return ,$res` —— 空结果会被包成「含 1 个空元素」的数组，
  # 调用方 @(...) 之后 Count 变成 1，于是空仓库会误报「历史里有 1 个超限文件（0.0 MB）」。
  return $res
}

function Get-RemoteFileCount([string]$RemoteUrl, [int]$Heads = -2) {
  # 「云端有没有可拉的内容」不能看分支数：远端 main 还在、树被删空了，照样是个空仓库。
  # 真判据是分支树里的文件数。做法：临时 bare 仓库浅取一次再 ls-tree，探完删掉，不碰用户仓库。
  # 返回 -1 = 判不了（连不上/认证失败/没配地址）。
  if (-not $RemoteUrl) { return -1 }
  $h = if ($Heads -eq -2) { Get-RemoteHeads $RemoteUrl } else { $Heads }
  if ($h -lt 0) { return -1 }
  if ($h -eq 0) { return 0 }
  $tmp = Join-Path ([IO.Path]::GetTempPath()) ('dcs-probe-' + [Guid]::NewGuid().ToString('N').Substring(0, 10))
  try {
    & "$env:ComSpec" /c ('"' + $git + '" init --bare --quiet "' + $tmp + '" 2>&1') | Out-Null
    if ($LASTEXITCODE -ne 0) { return -1 }
    # 优先只取树对象（partial clone）；远端不认就退回普通浅取
    $line = '"' + $git + '" -C "' + $tmp + '" fetch --depth 1 --no-tags --filter=blob:none "' + $RemoteUrl + '" HEAD 2>&1'
    & "$env:ComSpec" /c $line | Out-Null
    if ($LASTEXITCODE -ne 0) {
      $line = '"' + $git + '" -C "' + $tmp + '" fetch --depth 1 --no-tags "' + $RemoteUrl + '" HEAD 2>&1'
      & "$env:ComSpec" /c $line | Out-Null
      if ($LASTEXITCODE -ne 0) { return -1 }
    }
    $treeLine = '"' + $git + '" -C "' + $tmp + '" ls-tree -r --name-only FETCH_HEAD 2>nul'
    $out = (@(& "$env:ComSpec" /c $treeLine) -join "`n")
    return @($out -split "`n" | Where-Object { $_ -and ([string]$_).Trim() }).Count
  } finally {
    if (Test-Path -LiteralPath $tmp) { try { Remove-Item -LiteralPath $tmp -Recurse -Force } catch { } }
  }
}

<#
  初始化推送：本机空目录 + 云端空仓库，把本机配置当作仓库的初始内容推上去。
  骨架要一起带进仓库 —— 历史仓库本来就有 apply.ps1 / capture.ps1 / dsh-sync-common.ps1 这几份副本，
  少拷了它们，远端就变成「只有 settings 没有执行体」的半截仓库，另一台 pull 下来跑不起来。
  profile\host-contract.json 用本机客户端版本生成（apply 仅用于实验 bundle 门控；版本差异不再阻断，只提示）。
#>
function Initialize-EmptyRepo([string]$RemoteUrl) {
  if (-not $RemoteUrl) {
    Die ("本机仓库还是空的（$RepoRoot），也没读到云端仓库地址：" +
      "请先在面板「云端仓库」里填好地址并保存，再重跑本脚本。")
  }
  if (-not (Test-Path -LiteralPath $RepoRoot)) { New-Item -ItemType Directory -Path $RepoRoot -Force | Out-Null }
  Say ""
  Say "== 初始化仓库（首次推送） =="
  Say "  目录：$RepoRoot"
  Say "  云端：$RemoteUrl（空仓库）"
  if (-not (Test-Path -LiteralPath (Join-Path $RepoRoot '.git'))) {
    $initLine = '"' + $git + '" -C "' + $RepoRoot + '" init --initial-branch=main 2>&1'
    & "$env:ComSpec" /c $initLine | Out-Null
    if ($LASTEXITCODE -ne 0) {
      & "$env:ComSpec" /c ('"' + $git + '" -C "' + $RepoRoot + '" init 2>&1') | Out-Null
      if ($LASTEXITCODE -ne 0) { Die "git init 失败：$RepoRoot" }
    }
  }
  $originUrl = (@(& "$env:ComSpec" /c ('"' + $git + '" -C "' + $RepoRoot + '" remote get-url origin 2>nul')) -join '').Trim()
  if ($originUrl) {
    & "$env:ComSpec" /c ('"' + $git + '" -C "' + $RepoRoot + '" remote set-url origin "' + $RemoteUrl + '" 2>&1') | Out-Null
  } else {
    & "$env:ComSpec" /c ('"' + $git + '" -C "' + $RepoRoot + '" remote add origin "' + $RemoteUrl + '" 2>&1') | Out-Null
  }
  if ($LASTEXITCODE -ne 0) { Die "给仓库加 origin 失败：$RemoteUrl" }

  $copied = 0
  foreach ($n in @('apply.ps1', 'capture.ps1', 'sync.ps1', 'restore.ps1', 'post-exit.ps1', 'dsh-sync-common.ps1', 'dsh-bundle.ps1')) {
    $src = Join-Path $PSScriptRoot $n
    if (Test-Path -LiteralPath $src) {
      Copy-Item -LiteralPath $src -Destination (Join-Path $RepoRoot $n) -Force
      $copied++
    }
  }
  if ($copied -gt 0) { Ok "已写入仓库骨架：$copied 个执行体（apply / capture / sync / restore / post-exit / common）" }
  # tools 下的 mjs 辅助脚本也随仓库同步（apply 在无插件副本时需要它们），
  # 初始化骨架漏掉它们，配置仓库就永远缺这几份，自检的逐字节一致性断言也会一直红。
  $toolSrcDir = Join-Path $PSScriptRoot 'tools'
  $toolDst = Join-Path $RepoRoot 'tools'
  foreach ($tn in @('fix-session-cwd.mjs', 'session-log-lib.mjs', 'session-log-guard.mjs', 'sync-consistency-gate.mjs')) {
    $toolSrc = Join-Path $toolSrcDir $tn
    if (Test-Path -LiteralPath $toolSrc) {
      if (-not (Test-Path -LiteralPath $toolDst)) { New-Item -ItemType Directory -Path $toolDst -Force | Out-Null }
      Copy-Item -LiteralPath $toolSrc -Destination (Join-Path $toolDst $tn) -Force
      Ok ("已写入仓库骨架：tools\{0}" -f $tn)
    }
  }

  $contractPath = Join-Path $RepoRoot 'profile\host-contract.json'
  if (-not (Test-Path -LiteralPath $contractPath)) {
    # 0.4.19：复用 Get-HostAppVersion（dsh-sync-common.ps1），它的读取链是
    #   resources\app\package.json → app.asar 内 dsh/package.json（asar 手工解析）。
    # 旧回退链在打包版下读不到 resources\app\，兜底去读 <AppRoot>\version——那是 electron-builder
    #   写的 Electron 框架版本（如 44.7.0），被当 appVersion 写进契约后，capture 的防降级
    #   策略会把它永久冻住，另一台 apply 的实验 bundle 门控就对着一个假版本判断。
    $ver = Get-HostAppVersion $AppRoot
    if ($ver) {
      $dir = Join-Path $RepoRoot 'profile'
      if (-not (Test-Path -LiteralPath $dir)) { New-Item -ItemType Directory -Path $dir -Force | Out-Null }
      $obj = [ordered]@{
        appVersion      = $ver
        electronVersion = Get-HostElectronVersion $AppRoot
        generatedAt     = (Get-Date -Format 'yyyy-MM-dd HH:mm:ss')
        note            = '由 dsh-config-sync 首次推送生成（客户端版本契约）'
      }
      [IO.File]::WriteAllText($contractPath, ($obj | ConvertTo-Json -Depth 4), (New-Object Text.UTF8Encoding $false))
      Ok "已写入版本契约：$ver"
    } else {
      Warn "读不到本机客户端版本，跳过 profile\host-contract.json（另一台 pull 时会跳过版本校验）"
    }
  }
  Ok "已初始化空仓库并指向 origin"
}

function Initialize-RepoIfNeeded {
  $gitDir = Join-Path $RepoRoot '.git'
  if ((Test-Path -LiteralPath $gitDir) -and (Test-Path -LiteralPath (Join-Path $RepoRoot 'sync.ps1'))) { return }
  $remote = Get-SettingsRemoteUrl
  if (-not (Test-Path -LiteralPath $RepoRoot)) { New-Item -ItemType Directory -Path $RepoRoot -Force | Out-Null }
  if (-not (Test-Path -LiteralPath $gitDir)) {
    if (-not $remote) { Die ("本机还没有仓库（$RepoRoot），也没读到云端仓库地址：" +
      "请先在插件面板「云端仓库」里填好地址并保存，再重跑本脚本。") }
    Say ""
    Say "== 首次初始化仓库 =="
    Say "  目录：$RepoRoot"
    Say "  云端：$remote"
    # 注意：本脚本 ErrorActionPreference=Stop，git 往 stderr 写的正常提示会被包成终止错误，
    # 所以每一步都交给 cmd 转发，只看退出码（和 Get-GitText 同一套做法）。
    $initLine = '"' + $git + '" -C "' + $RepoRoot + '" init --initial-branch=main 2>&1'
    & "$env:ComSpec" /c $initLine | Out-Null
    if ($LASTEXITCODE -ne 0) {
      & "$env:ComSpec" /c ('"' + $git + '" -C "' + $RepoRoot + '" init 2>&1') | Out-Null
      if ($LASTEXITCODE -ne 0) { Die "git init 失败：$RepoRoot" }
    }
    $originUrl = (@(& "$env:ComSpec" /c ('"' + $git + '" -C "' + $RepoRoot + '" remote get-url origin 2>nul')) -join '').Trim()
    if ($originUrl) {
      & "$env:ComSpec" /c ('"' + $git + '" -C "' + $RepoRoot + '" remote set-url origin "' + $remote + '" 2>&1') | Out-Null
    } else {
      & "$env:ComSpec" /c ('"' + $git + '" -C "' + $RepoRoot + '" remote add origin "' + $remote + '" 2>&1') | Out-Null
    }
    if ($LASTEXITCODE -ne 0) { Die "给仓库加 origin 失败：$remote" }
    Ok "已初始化空仓库并指向 origin"
  }
  Say ""
  Say "== 从云端拉取仓库内容 =="
  & "$env:ComSpec" /c ('"' + $git + '" -C "' + $RepoRoot + '" fetch origin 2>&1') | Write-Host
  if ($LASTEXITCODE -ne 0) { Die ("git fetch 失败：连不上远端或认证有问题（" + (Get-RemoteAuthHint $remote) + "，再重跑）。") }
  $branchName = 'main'
  $heads = (@(& "$env:ComSpec" /c ('"' + $git + '" -C "' + $RepoRoot + '" ls-remote --heads origin 2>nul')) -join "`n")
  if ($heads -notmatch 'refs/heads/main') {
    $first = ($heads -split "`n" | Where-Object { $_ -match 'refs/heads/' } | Select-Object -First 1)
    if ($first -and $first -match 'refs/heads/(.+)$') { $branchName = $Matches[1].Trim() }
  }
  & "$env:ComSpec" /c ('"' + $git + '" -C "' + $RepoRoot + '" checkout -B ' + $branchName + ' origin/' + $branchName + ' 2>&1') | Write-Host
  if ($LASTEXITCODE -ne 0) { Die "从 origin/$branchName 检出失败（原因见上面的 git 输出）。" }
  Ok "仓库已就位：$RepoRoot（分支 $branchName）"
}

# ---------- push ----------
if ($Action -eq 'push') {
  # 推送的三种起点，判据统一成「本机有没有历史 + 云端有没有内容」：
  #   有仓库有历史            → 正常推送（老逻辑照旧）
  #   本机没内容、云端有内容   → 只能先拉取（硬推会把本机状态写进一份已经在用的历史）
  #   本机没内容、云端也空     → 初始化推送：本机配置就是仓库的初始内容（新需求）
  $hasGit = Test-Path -LiteralPath (Join-Path $RepoRoot '.git')
  # 远端地址：仓库里已有 origin 就以它为准（用户/历史可能已经 remote set-url 过），没有才回落设置文件
  $remoteUrlForPush = ''
  if ($hasGit) {
    $remoteUrlForPush = (@(& "$env:ComSpec" /c ('"' + $git + '" -C "' + $RepoRoot + '" remote get-url origin 2>nul')) -join '').Trim()
  }
  if (-not $remoteUrlForPush) { $remoteUrlForPush = Get-SettingsRemoteUrl }
  $hasCommit = $false
  $remoteHadEmptyBranch = $false
  if ($hasGit) {
    $probe = @(& "$env:ComSpec" /c ('"' + $git + '" -C "' + $RepoRoot + '" rev-parse --verify HEAD 2>nul'))
    $hasCommit = (($probe -join '').Trim().Length -gt 0)
  }
  if (-not $hasCommit) {
    # 目录里已经有别的东西（非空、也不是本插件生成的 同步-*.cmd）→ 多半填错路径，别往里写
    if (Test-Path -LiteralPath $RepoRoot) {
      $stray = @(Get-ChildItem -LiteralPath $RepoRoot -Force |
        Where-Object { -not $_.Name.StartsWith('.') -and $_.Name -notmatch '^同步-[\s\S]*\.cmd$' })
      if ($stray.Count -gt 0) {
        # 例外：配置仓库本身就带本插件的脚本（clone 下来的仓库里一直有 sync.ps1 / capture.ps1 /
        # dsh-sync-common.ps1）。初始化推送更常见——capture 刚把 16 项配置写进来，目录当然非空。
        # 真填错路径（桌面、下载目录）不会有这些脚本，所以拿它们当「这是同步仓库」的凭据。
        $isSyncRepo = (Test-Path -LiteralPath (Join-Path $RepoRoot 'dsh-sync-common.ps1')) -or
                      (Test-Path -LiteralPath (Join-Path $RepoRoot 'sync.ps1')) -or
                      (Test-Path -LiteralPath (Join-Path $RepoRoot 'capture.ps1'))
        if (-not $isSyncRepo) {
          Warn ("这个目录不是空的（{0} 项：{1}），也不像 dsh-config 仓库：{2}" -f `
            $stray.Count, (($stray | Select-Object -First 3 | ForEach-Object { $_.Name }) -join '、'), $RepoRoot)
          Die "已停止（未抓取、未提交、未推送）。请在面板「本机仓库」里重新设路径。"
        }
      }
    }
    $headsForPush = Get-RemoteHeads $remoteUrlForPush
    $remoteFiles = Get-RemoteFileCount $remoteUrlForPush $headsForPush
    if ($remoteFiles -lt 0) {
      Warn "连不上云端、或还没配云端地址（$remoteUrlForPush）：初始化推送要先确认云端是空仓库"
      Die "已停止（未抓取、未提交、未推送）。请先确认「云端仓库」里的地址能访问，再重跑。"
    }
    if ($remoteFiles -gt 0) {
      Warn "云端仓库已经有内容（$remoteFiles 个文件）：本机还是空的，应该先拉取，而不是推送"
      Warn "硬推会把本机状态写进一份正在使用的历史里；新机器请点「立即拉取」"
      Die "已停止（未抓取、未提交、未推送）。"
    }
    # 远端已经有分支、但树里一个文件都没有（历史被删空过）：这次推送要覆盖那个空分支。
    # 树是空的，没有任何数据可丢，所以用 --force-with-lease（仍带远端 ref 校验，比 --force 安全）。
    if ($headsForPush -gt 0) {
      $remoteHadEmptyBranch = $true
      Say ""
      Say ("  云端已有 $headsForPush 个分支，但里面没有任何文件（历史被删空）——本次推送会覆盖这个空分支，不丢数据")
    }
    Initialize-EmptyRepo $remoteUrlForPush
  } else {
    # 有历史但缺仓库骨架：说明这目录本来不是 dsh-config 仓库（老仓库被删过脚本），照老规矩拒推
    if (-not (Test-Path -LiteralPath (Join-Path $RepoRoot 'apply.ps1'))) {
      Warn "仓库目录缺 apply.ps1（$RepoRoot）：推送只用于把本机改动提交进一个已有的仓库。"
      Die "已停止（未抓取、未提交、未推送）。"
    }
    Initialize-RepoIfNeeded
  }
  if ((Test-DshRunning) -and (-not $forceOverride)) {
    Warn "检测到 DeepSeek Harness 在运行：capture 可能抓到写了一半的配置"
    Warn "建议完全退出（含托盘）后重跑；确认要继续可加 -Force"
    Die "已停止（未抓取、未提交）。"
  }
  # 0.4.19：推送前先把云端最新历史取下来核对——capture 的镜像删除以「本机没有 = 删仓库」为准，
  # 若另一台机器刚推过而本机没拉，未取下的快进合并会把对方独有的文件（尤其会话/附件这类
  # 不可再生数据）从仓库里删掉。这里取完发现云端领先就停，让用户先拉取；-Force 可显式越过。
  $behindCheck = $null
  if ($hasGit -and $hasCommit) {
    $fetchOut = (& "$env:ComSpec" /c ('"' + $git + '" -C "' + $RepoRoot + '" fetch origin --prune 2>&1') | Out-String)
    if ($LASTEXITCODE -eq 0) {
      $upstreamProbe = (Get-GitText 'rev-parse --abbrev-ref --symbolic-full-name "@{upstream}"')
      if ($upstreamProbe.Code -eq 0 -and $upstreamProbe.Text) {
        $cnt = (Get-GitText ('rev-list --count HEAD..' + $upstreamProbe.Text))
        if ($cnt.Code -eq 0 -and $cnt.Text) { $behindCheck = 0; [void][int]::TryParse($cnt.Text, [ref]$behindCheck) }
      }
    } else {
      Warn "推送前 fetch 失败（网络/地址问题）：继续按无更新处理，但若另一台机器刚推过，本次镜像删除可能覆盖它的改动"
    }
  }
  if ($behindCheck -gt 0 -and -not $forceOverride) {
    Warn ("云端比本机领先 {0} 个提交：先拉取（pwsh -File sync.ps1 pull），否则 capture 的镜像删除会把云端独有的文件从仓库删掉。" -f $behindCheck)
    # 0.4.92：把「云端领先被前置拦截」写成结构化清单，让面板「同步冲突」卡显示三种处理方式按钮。
    # 与 pull 分叉清单(divergence)、push non-fast-forward 清单三者区分：本清单带 remoteAhead 段(kind=remote-ahead)。
    # 此处在 capture 之前，$branch/$headNow 尚未赋值，一律用 Get-GitText 现取；$upstreamProbe.Text 形如 origin/main。
    try {
      $raBranch = (Get-GitText 'rev-parse --abbrev-ref HEAD').Text
      $raHead = (Get-GitText 'rev-parse HEAD').Text
      $raRemote = $upstreamProbe.Text
      $raRemoteHead = (Get-GitText ('rev-parse --short ' + $raRemote)).Text
      Write-ConflictFile ([ordered]@{
        at         = (Get-Date).ToString('o')
        repo       = $RepoRoot
        head       = $raHead
        remote     = $raRemote
        remoteHead = $raRemoteHead
        backupDir  = ''
        items      = @()
        remoteAhead = [ordered]@{
          kind       = 'remote-ahead'
          behind     = [int]$behindCheck
          branch     = $raBranch
          remoteHead = $raRemoteHead
          at         = (Get-Date).ToString('o')
        }
      })
      Say ("  [!] 云端领先拦截清单已写入面板「同步冲突」卡：{0}" -f (Get-ConflictPath))
    } catch {
      Warn ("写云端领先拦截清单失败（不影响停止）：" + $_.Exception.Message)
    }
    Die "已停止（未抓取、未提交、未推送）。在面板「同步冲突」卡选处理方式，或确认覆盖云端请加 -Force（或打开 safety.forceOverride）。"
  } elseif ($behindCheck -gt 0) {
    Warn ("云端比本机领先 {0} 个提交（-Force 已越过检查）：镜像删除可能清掉云端独有文件，会话/附件不可再生，请确认。" -f $behindCheck)
  }
  $captureArgs = @{ RepoRoot = $RepoRoot; DshHome = $DshHome; ProfileName = $ProfileName; AppRoot = $AppRoot; WorkspaceHome = $WorkspaceHome; NoResetNotices = $true }
  if ($WorkspaceOnly) { $captureArgs['WorkspaceOnly'] = $true }
  if ($SkipWorkspace) { $captureArgs['SkipWorkspace'] = $true }
  # 0.4.28：compare.deepVerify 打开时即使没传 -DeepVerify 也走全量哈希；
  # 快筛（size+mtime）会漏掉"同大小且 mtime 不比仓库新"的改动（git checkout / robocopy /COPY:DAT
  # / 还原备份 / 跨机拷贝都会保留时间戳），实测 4 字节用例直接判"未变更"。
  if ($DeepVerify -or (Test-SyncToggle $T 'compare.deepVerify')) { $captureArgs['DeepVerify'] = $true }
  & (Join-Path $PSScriptRoot 'capture.ps1') @captureArgs
  if ($LASTEXITCODE -ne 0) { Die "capture.ps1 未正常结束，已停止（未提交）。" }
  # 0.4.59-badge-fix A：capture 成功完成时刻即"本轮真正抓到内容的时刻"，
  # 写进 state.capturedAt 供 index.js localPending 当分水岭（push 之后点开会话不再误报）。
  $script:CapturedAt = (Get-Date).ToString('o')
  Say ("capture 完成，记录 capturedAt={0}" -f $script:CapturedAt)

  # 0.4.53：推送前把插件 runtime 的执行体骨架刷新进仓库根。0.4.40 加了 dsh-bundle.ps1（静态大目录
  # 分包核心）但骨架清单没跟上：仓库里的 bundle.ps1 停在旧版，另一台机器 reset/pull 后 apply.ps1 点源
  # 它再调 Expand-BundlePartition 直接炸（真实故障 2026-12-04 PC-202506211140）。这里每次推送都对齐一次。
  $skelNames = @('apply.ps1', 'capture.ps1', 'sync.ps1', 'restore.ps1', 'post-exit.ps1', 'dsh-sync-common.ps1', 'dsh-bundle.ps1')
  $skelFresh = 0
  foreach ($sn in $skelNames) {
    $ss = Join-Path $PSScriptRoot $sn
    $dd = Join-Path $RepoRoot $sn
    if (-not (Test-Path -LiteralPath $ss)) { continue }
    $needCopy = $false
    if (-not (Test-Path -LiteralPath $dd)) { $needCopy = $true }
    else {
      try { $needCopy = ((Get-FileHash -LiteralPath $ss -Algorithm SHA256).Hash -ne (Get-FileHash -LiteralPath $dd -Algorithm SHA256).Hash) } catch { $needCopy = $true }
    }
    if ($needCopy) { Copy-Item -LiteralPath $ss -Destination $dd -Force; $skelFresh++ }
  }
  if ($skelFresh -gt 0) { Ok ("已把仓库骨架对齐到插件版本：{0} 个执行体（{1}）" -f $skelFresh, ($skelNames -join ' ')) }

  Say ""
  Say "== 提交 =="
  Initialize-CommitIdentity
  # 0.4.28（issue #3）：进 git add 之前先探一次远端凭据。
  # 没有凭据的机器上，git 会为输用户名去开控制台设备 CON；进程没有 console 时
  # Git for Windows 会在仓库根目录留下一个叫 CON 的普通文件，之后 `git add -A` 直接报
  # `fatal: unable to stat 'CON'`，把后续所有 push 卡死在提交阶段。
  # 这里先探：探不通就明确报「本机缺凭据」并停下（此时索引还没动，仓库仍干净），
  # 顺手清掉历史遗留的 CON。探测本身只读，不会写本地 refs。
  $authProbe = Test-GitRemoteAuth -RepoRoot $RepoRoot -GitExe $git
  if (@($authProbe.Purged).Count -gt 0) {
    Warn ('已清掉仓库根目录的遗留设备名文件：{0}（它会让 git add 直接失败）' -f (@($authProbe.Purged) -join ', '))
  }
  if (-not $authProbe.Skipped -and -not $authProbe.Ok) {
    Warn ('远端凭据探测失败：' + [string]$authProbe.Reason)
    Die ("已停止（未提交、未推送）。本机连不上云端仓库：" + (Get-RemoteAuthHint (Get-GitText 'remote get-url origin').Text) + "。配好凭据后重跑即可，本机改动都还在。")
  }
  # 0.4.94：git add 之前按「高级开关 → 排除名单」把本机 .git/info/exclude 自动段重写一遍
  Write-SyncGitExclude $DshHome $RepoRoot
  # 0.4.19：与 push 同款 cmd 转发。本脚本 ErrorActionPreference=Stop，git add 偶尔往 stderr 写
  # advice/告警时会被包成 NativeCommandError 直接中断——且发生在 add 之后 commit 之前，索引留半截。
  # 0.4.104：git add -A 在 1GB+ / 上万文件仓库曾是静默段（日志 L8309→L8310 的 13 分钟），
  # 补阶段计时，退出码仍原样检查；不再完全无声。
  $addSw = [Diagnostics.Stopwatch]::StartNew()
  Say "  正在暂存工作区改动（git add -A，大仓库可能耗时数分钟）..."
  & "$env:ComSpec" /c ('"' + $git + '" -C "' + $RepoRoot + '" add -A 2>&1') | Out-Null
  $addSw.Stop()
  if ($LASTEXITCODE -ne 0) { Die ("git add -A 失败（退出码 {0}）：索引/文件系统可能异常（如 .git/index.lock）。" -f $LASTEXITCODE) }
  Say ("  git add -A 完成（{0:N1}s）" -f $addSw.Elapsed.TotalSeconds)
  # 走 Read-GitLines：中文目录名若被 quotepath 转义成 "…\347\240\264…"，连引号一起拿进
  # Test-Path -LiteralPath 就是「路径中具有非法字符」，整次同步会在这里挂掉
  $pending = @((Read-GitLines 'diff --cached --name-only').Lines)
  Say ("  暂存区共 {0} 个待提交文件" -f $pending.Count)

  # ---------- 单文件上限预检（提交前） ----------
  # capture 已在源头挡掉 workspace 里 >100MB 的资料，但仓库目录里仍可能有别处来的大文件
  # （手工放的、旧版本留下的、其它插件写的），`git add -A` 会照样收进索引，然后 push 被
  # 服务端 pre-receive 拒掉 —— 而旧版把这种拒收统称成「网络/认证」，把排查带偏。
  # 这里在提交前把超限文件从索引撤回（文件留在磁盘不动），其余内容照常提交、照常推送。
  $pushHardLimit = 95MB   # 100MB 是 Gitee/GitHub/GitLab 的判定线，留 5MB 余量，别卡边界
  $pushWarnLimit = 50MB
  # ---------- 仓库总量闸门（bundle.repoCapMB，默认 950MB） ----------
  # 单文件上限挡「单个大文件」；Gitee 免费仓库 1GB 配额挡的是仓库总体积，两者是不同闸门。
  # 0.4.89 接入 bundle.repoCapMB；0.4.104 口径修正：旧版量「本地含 .git 全目录字节」，
  # 其中绝大部分是本地工作副本与 .git 历史，根本不随本次 push 上传——每轮必超限、每轮 orphan
  # 全量重建新仓（序号 2→3→4 无限增长）。改为量「本次真正要推的增量对象」，只对确实要上传的
  # 内容做总量判断；普通增量 push 只传 origin..HEAD 的新对象，不会被这道闸门误伤。
  $repoCapMB = Get-SyncToggleNum $T 'bundle.repoCapMB'
  if ($repoCapMB -gt 0) {
    $repoCapBytes = [long]$repoCapMB * 1MB
    $gateBranchForSize = (Get-GitText 'rev-parse --abbrev-ref HEAD').Text
    if (-not $gateBranchForSize -or $gateBranchForSize -eq 'HEAD') { $gateBranchForSize = 'main' }
    $sizeSw = [Diagnostics.Stopwatch]::StartNew()
    $repoBytes = [long](Get-PendingPushBytes $gateBranchForSize)
    $sizeSw.Stop()
    Say ("  本次待推送增量体积：{0:N1} MB（CAP {1:N0} MB，量测 {2:N1}s）" -f ($repoBytes / 1MB), $repoCapMB, $sizeSw.Elapsed.TotalSeconds)
    if ($repoBytes -gt $repoCapBytes) {
      # 0.4.91 根治：总量闸门原本在这里直接 Die（发生在 commit/push 之前），而清史重试只在
      # push 失败分支(1196)接线——开关打开也永远走不到，仓库再胖也清不了史。
      # 这里在阻断前先按 autoCreateRepoOnQuota 自动建新仓续推；失败或未开再按开关条件清史重试：
      # 清史函数自带 force push，成功即收尾；开关没开或清史失败才落回下面的 Die。$branch 到 1172 才赋值，这里现取当前分支名。
      $gateBranch = (Get-GitText 'rev-parse --abbrev-ref HEAD').Text
      if (-not $gateBranch -or $gateBranch -eq 'HEAD') { $gateBranch = 'main' }
      # 0.4.101：总量闸门命中时优先自动建新仓续推（用户规格：仓库满先建仓，建仓失败才清史）。
      # 复用 push 失败分支的建仓逻辑；$branch 此处尚未赋值（1172 才有），统一用 $gateBranch。
      # 成功即 return；建仓/推送失败不 Die，落回下面清史兜底。
      $gateSettings = Get-SyncSettingsObject $DshHome
      $gateAutoCreate = $false
      if ($null -ne $gateSettings -and $null -ne $gateSettings.PSObject.Properties['autoCreateRepoOnQuota']) {
        $gateAutoCreate = [bool]$gateSettings.autoCreateRepoOnQuota
      }
      if ($gateAutoCreate) {
        # 0.4.102：不再请求宿主 HTTP 路由 —— post-exit 阶段宿主早已退出，端口也会漂移。
        # 执行体直连 Gitee REST 自己建仓（dsh-sync-common.ps1 的 Invoke-GiteeCreateRepo）。
        Say "仓库总量超限且已开启 autoCreateRepoOnQuota：正在直连 Gitee 自动新建云端仓库..."
        $gateOrigin = (Get-GitText 'remote get-url origin').Text
        if (-not $gateOrigin) { $gateOrigin = '' }
        $gateCr = Invoke-GiteeCreateRepo -DshHome $DshHome -Reason 'quota' -RepoRoot $RepoRoot -CurrentOrigin $gateOrigin.Trim()
        if ($gateCr.Ok -and $gateCr.Data -and $gateCr.Data.activeRemoteUrl) {
          $gateNewUrl = [string]$gateCr.Data.activeRemoteUrl
          $gateSeq = 0
          if ($null -ne $gateCr.Data.PSObject.Properties['sequence']) { $gateSeq = [int]$gateCr.Data.sequence }
          Ok ("新仓已就绪：{0}（序号 {1}）" -f $gateNewUrl, $gateSeq)
          $null = Invoke-GitCapture ('remote set-url origin "' + $gateNewUrl + '"')
          $gatePtr = Read-SyncPointer $RepoRoot
          if (-not $gatePtr -or -not $gatePtr.ActiveRemoteUrl) {
            Write-SyncPointer $RepoRoot $gateNewUrl $gateSeq | Out-Null
          }
          Clear-SyncQuotaMarker $DshHome
          if (Invoke-PushHeadToNewRepo $gateBranch) {
            Ok ("仓库总量超限，已自动建新仓并推送快照：{0}" -f (& $git -C $RepoRoot log -1 --oneline))
            Write-SyncState 'push'
            Say "另一台机器执行：pwsh -File sync.ps1 pull（会读仓库根 config-sync-pointer.json 自动切到新仓）"
            return
          }
          Warn '自动建仓已成功，但把快照推到新仓失败；下面退回清史兜底。'
        } else {
          Warn ("自动建仓失败：" + $gateCr.Error)
          Warn '下面退回清史兜底。'
        }
      }
      $gateCleanupWanted = (Test-SyncToggle $T 'safety.cleanupGitHistoryOnPushFailure') -or (Test-SyncToggle $T 'bundle.releaseHistory')
      if ($gateCleanupWanted -and (Invoke-GitHistoryCleanup $gateBranch)) {
        Ok ("仓库总量超限，已自动清史并推送：{0}" -f (& $git -C $RepoRoot log -1 --oneline))
        Write-SyncState 'push'
        Say "另一台机器执行：pwsh -File sync.ps1 pull"
        return
      }
      Die (("仓库总量超限（{0:N1} MB > bundle.repoCapMB={1:N0} MB），已阻断推送。" +
            "`n      处理：删除备份目录/旧分包后重跑，或打开 safety.cleanupGitHistoryOnPushFailure、" +
            "bundle.releaseHistory 让推送前自动清史；仍超限可把 bundle.repoCapMB 调到实际体积以下（不超过 1024）。") -f ($repoBytes / 1MB), $repoCapMB)
    }
  }
  if ($pending.Count -gt 0) {
    $tooLarge = @()
    foreach ($rel in $pending) {
      # 单个名字异常（含引号、盘符、控制字符）不该拖垮整次同步：stat 不了就跳过这条
      try {
        $full = Join-Path $RepoRoot $rel
        if (-not (Test-Path -LiteralPath $full)) { continue }   # 删除项没有体积
        $len = [long](Get-Item -LiteralPath $full -Force).Length
      } catch { continue }
      if ($len -ge $pushHardLimit) { $tooLarge += [pscustomobject]@{ Rel = [string]$rel; Bytes = $len } }
      elseif ($len -ge $pushWarnLimit) {
        Warn ('文件偏大（{0:N1} MB，接近 100 MB 上限）：{1}' -f ($len / 1MB), $rel)
      }
    }
    if ($tooLarge.Count -gt 0) {
      $excludeFile = Join-Path $RepoRoot '.git\info\exclude'
      $excludeDir = Split-Path -Parent $excludeFile
      if (-not (Test-Path -LiteralPath $excludeDir)) { New-Item -ItemType Directory -Path $excludeDir -Force | Out-Null }
      foreach ($o in $tooLarge) {
        $relPath = [string]$o.Rel
        & $git -C $RepoRoot reset -q -- $relPath 2>$null
        $exLine = '/' + $relPath.Replace([string][char]92, '/')
        try {
          $cur = if (Test-Path -LiteralPath $excludeFile) { Get-Content -LiteralPath $excludeFile -Raw -Encoding utf8 } else { '' }
          if ($cur -notmatch [regex]::Escape($exLine)) {
            Add-Content -LiteralPath $excludeFile -Value $exLine -Encoding utf8
          }
        } catch { }
        Warn ('超过单文件上限（{0:N1} MB ≥ {1:N0} MB），已从本次提交剔除：{2}' -f ($o.Bytes / 1MB), ($pushHardLimit / 1MB), $relPath)
        Add-SyncNotice -Kind 'too-large' -Path $relPath -Bytes $o.Bytes -Reason ('{0:N1} MB ≥ 单文件上限 {1:N0} MB，未提交也未推送' -f ($o.Bytes / 1MB), ($pushHardLimit / 1MB))
      }
      Warn '这些文件仍留在磁盘，只是不进仓库；已写进 .git\info\exclude，下次 add 不会再收进来。'
      $pending = @((Read-GitLines 'diff --cached --name-only').Lines)
    }
  }

  if ($pending.Count -eq 0) {
    Ok "仓库与仓库文件一致，没有需要提交的改动"
  } else {
    if (-not $Message) {
      $Message = ("sync: capture {0} @ {1}" -f (Get-Date -Format 'yyyy-MM-dd HH:mm'), $env:COMPUTERNAME)
    } elseif ($Message -notmatch '\d{1,2}:\d{2}') {
      # 面板/命令行给的是人写的说明：执行这一刻自动附上时间，免得写死在脚本里变成旧时间。
      $Message = ("{0} @ {1}" -f $Message.Trim(), (Get-Date -Format 'yyyy-MM-dd HH:mm'))
    }
    # 提交失败要把 git 的原话放出来（身份/钩子/索引锁都可能），别只报一句「commit 失败」。
    # 本脚本是 ErrorActionPreference=Stop，git 写 stderr 会被包成终止错误，所以临时放开。
    $eap = $ErrorActionPreference
    $ErrorActionPreference = 'Continue'
    $commitOut = @(& $git -C $RepoRoot commit -m $Message 2>&1)
    $commitCode = $LASTEXITCODE
    $ErrorActionPreference = $eap
    $commitOut | ForEach-Object { if ($_ -and ([string]$_).Trim()) { Say ("  " + ([string]$_).Trim()) } }
    if ($commitCode -ne 0) {
      Die ("git commit 失败（退出码 {0}），原因见上面几行；改动已留在本地工作区，修好后重跑本脚本或手动 " +
           "git -C `"{1}`" commit。常见原因：没配 git user.name/user.email、有 .git/index.lock、pre-commit 钩子报错。" -f $commitCode, $RepoRoot)
    }
    Ok "已提交 $($pending.Count) 个文件：$Message"
  }

  Say ""
  Say "== 推送 =="
  # git push 的进度和 gitee 的 "remote: Powered by GITEE.COM" 横幅都走 stderr，
  # PowerShell 5.1 直接重定向会把这些行包成 NativeCommandError，明明成功却报失败。
  # 交给 cmd 转发，只看退出码，输出照原样显示。
  # 新机器的分支可能还没有 upstream（origin 是插件后补的），这时 push 要带 -u。
  $bs = Get-BranchUpstream
  $branch = $bs.Branch
  $upstream = $bs.Upstream

  # ---------- 历史里已有的超限文件：只报告，不改写历史 ----------
  # 远端拒收看的是「这次要推上去的所有对象」，而不只是工作区。索引预检只能挡住本次新增的，
  # 早先某个提交已经把大文件写进历史时，怎么 add / reset 都没用 —— 必须先让用户知道这条死路。
  #
  # 扫描成本：`ls-tree -r -l HEAD` 在 5 万文件的仓库里实测 20~23s，而它查的历史几乎不变
  #（新增文件已经由上面的 pending 预检覆盖）。所以默认按提交缓存：同一段历史里只全量扫一次，
  #  换机器/清缓存/加 -ScanHistory/推送被远端拒绝时才重扫。
  $histTooLarge = @()
  $historyFullyScanned = $false
  $histScanFile = Join-Path $DshHome 'sync-history-scan.json'
  $headNow = (Get-GitText 'rev-parse HEAD').Text

  $needHistoryScan = $true
  if (-not $ScanHistory -and $histScanFile -and (Test-Path -LiteralPath $histScanFile)) {
    try {
      $rec = Get-Content -LiteralPath $histScanFile -Raw -Encoding UTF8 | ConvertFrom-Json
      if ($rec -and $rec.commit) {
        $recCommit = [string]$rec.commit
        if ($recCommit -eq $headNow) { $needHistoryScan = $false }
        else {
          # 记录的是祖先提交：那段历史早就扫过，本次新增的文件由 pending 预检负责
          $anc = (Get-GitText ('merge-base --is-ancestor ' + $recCommit + ' HEAD'))
          if ($anc.Code -eq 0) { $needHistoryScan = $false }
        }
      }
    } catch { }
  }

  if ($needHistoryScan) {
    $histTooLarge = @(Get-OversizedHistory $pushHardLimit)
    $historyFullyScanned = $true
    try {
      $rec = [ordered]@{ commit = $headNow; oversized = $histTooLarge.Count; at = (Get-Date -Format 'yyyy-MM-ddTHH:mm:ss') }
      [IO.File]::WriteAllText($histScanFile, (($rec | ConvertTo-Json -Depth 3) + "`n"), (New-Object Text.UTF8Encoding($false)))
    } catch { }
  }
  if ($histTooLarge.Count -gt 0) {
    Warn ('历史提交里有 {0} 个超限文件：远端会拒收整次推送（不是网络问题）' -f $histTooLarge.Count)
    foreach ($o in @($histTooLarge | Select-Object -First 5)) {
      Warn ('  - {0}（{1:N1} MB）' -f $o.Rel, ($o.Bytes / 1MB))
    }
    if ($histTooLarge.Count -gt 5) { Warn ('  …还有 {0} 个' -f ($histTooLarge.Count - 5)) }
    foreach ($o in $histTooLarge) {
      Add-SyncNotice -Kind 'history' -Path $o.Rel -Bytes $o.Bytes -Reason ('历史提交里已有（{0:N1} MB），远端会拒收整次推送' -f ($o.Bytes / 1MB))
    }
    Warn '处理办法：①面板「初始化推送」到一份新的空仓库（配置同步不需要旧历史，最省事）；'
    Warn '          ②git filter-repo 把大文件从历史里摘掉再推（改写历史，需 force）。'
  }

  # 覆盖「有分支但空树」的远端：本地是全新历史，和远端没有共同祖先，不加 force 会被 non-fast-forward 拒。
  $forceFlag = if ($remoteHadEmptyBranch) { ' --force-with-lease' } else { '' }
  if ($upstream) {
    $pushLine = '"' + $git + '" -C "' + $RepoRoot + '" push' + $forceFlag + ' 2>&1'
  } else {
    Say "  当前分支 $branch 还没有 upstream，推送时一并建立 origin/$branch"
    $pushLine = '"' + $git + '" -C "' + $RepoRoot + '" push' + $forceFlag + ' -u origin "' + $branch + '" 2>&1'
  }
  # 输出要捕获再打印：旧版直接 Write-Host 之后只看退出码，远端那句
  # 「File xxx is 123MB; this exceeds ... limit」被淹没，失败结论却写成「网络/认证」。
  $eapPush = $ErrorActionPreference
  $ErrorActionPreference = 'Continue'
  $pushOut = (& "$env:ComSpec" /c $pushLine 2>&1 | Out-String)
  $pushCode = $LASTEXITCODE
  $ErrorActionPreference = $eapPush
  foreach ($l in ($pushOut -split "`r?`n")) {
    if ($l -and $l.Trim()) { Say ('  ' + $l.TrimEnd()) }
  }
  if ($pushCode -ne 0) {
    if (-not $historyFullyScanned) {
      # 推送被拒：这时才值得花一次全量扫描，把「是不是历史里的大文件在挡」说清楚
      $histTooLarge = @(Get-OversizedHistory $pushHardLimit)
      $historyFullyScanned = $true
      try {
        $rec = [ordered]@{ commit = $headNow; oversized = $histTooLarge.Count; at = (Get-Date -Format 'yyyy-MM-ddTHH:mm:ss') }
        [IO.File]::WriteAllText($histScanFile, (($rec | ConvertTo-Json -Depth 3) + "`n"), (New-Object Text.UTF8Encoding($false)))
      } catch { }
    }
    $remoteOversized = @()
    foreach ($l in ($pushOut -split "`r?`n")) {
      if ($l -match 'File\s+(.+?)\s+is\s+([\d.]+)\s*MB.*exceeds.*limit') {
        $remoteOversized += [pscustomobject]@{ Rel = [string]$Matches[1]; Mb = [double]$Matches[2] }
      }
    }
    foreach ($o in $remoteOversized) {
      Add-SyncNotice -Kind 'too-large' -Path $o.Rel -Bytes ([long]($o.Mb * 1MB)) -Reason ('远端拒收：{0} MB 超过单文件上限' -f $o.Mb)
    }
    # 0.4.100：补 'Repo size' 字面（smoke hook 输出 "Repo size: 1273.820MB, exceeds quota 1024MB"），
    # 统一 (?i) 大小写不敏感，避免仿真实测/hook 文案大小写差异导致配额命中不到。
    $quotaHit = [bool]($pushOut -match '(?i)exceeds .*quota|repo size|repository size|total repository size|仓库容量|容量上限')
    $networkHit = [bool]($pushOut -match 'Could not read from remote|Permission denied|publickey|Host key verification|Could not resolve host|timed out|Connection refused|Operation timed out')
    $rejectedHit = [bool]($pushOut -match '\[remote rejected\]|pre-receive hook declined')
    # 0.4.19：普通推送被拒（远端领先/分支保护）单独分类——双机竞态下最常见的失败，
    # 旧版落进兜底「既不是文件超限也不是已知网络特征」，排查体验差。
    $nonFastForwardHit = [bool]($pushOut -match 'non-fast-forward|fetch first|\[rejected\]')

    # 0.4.100：配额命中就写 quota marker（面板 remote-status 据此显示配额已满），
    # 开关 autoCreateRepoOnQuota=true 时进一步自动建新仓续推。marker 由 host 建仓成功后清。
    if ($quotaHit) { Write-SyncQuotaMarker $DshHome 'git push quota exceeded' }

    # 配额超限自动建新仓续推。开关来自同源 settings.autoCreateRepoOnQuota（默认 false）。
    # host 侧 createGiteeRepo 负责建仓+写指针+切 origin+写 settings+清 marker；
    # 执行体侧这里调 API → 兜底确认 origin/指针 → 用孤儿快照把 HEAD 树推到新仓（不带旧历史，
    # 避免二次超限）→ 正常收尾。成功即 return；失败不 Die，继续走下面的清史/详细报告兜底。
    $settingsNow = Get-SyncSettingsObject $DshHome
    $autoCreateOnQuota = $false
    if ($null -ne $settingsNow -and $null -ne $settingsNow.PSObject.Properties['autoCreateRepoOnQuota']) {
      $autoCreateOnQuota = [bool]$settingsNow.autoCreateRepoOnQuota
    }
    if ($quotaHit -and (-not $networkHit) -and (-not $nonFastForwardHit) -and $autoCreateOnQuota) {
      # 0.4.102：同上，直连 Gitee REST 建仓，不依赖宿主进程是否还活着。
      Say "配额超限且已开启 autoCreateRepoOnQuota：正在直连 Gitee 自动新建云端仓库..."
      $crOrigin = (Get-GitText 'remote get-url origin').Text
      if (-not $crOrigin) { $crOrigin = '' }
      $cr = Invoke-GiteeCreateRepo -DshHome $DshHome -Reason 'quota' -RepoRoot $RepoRoot -CurrentOrigin $crOrigin.Trim()
      if ($cr.Ok -and $cr.Data -and $cr.Data.activeRemoteUrl) {
        $newUrl = [string]$cr.Data.activeRemoteUrl
        $seqNew = 0
        if ($null -ne $cr.Data.PSObject.Properties['sequence']) { $seqNew = [int]$cr.Data.sequence }
        Ok ("新仓已就绪：{0}（序号 {1}）" -f $newUrl, $seqNew)
        # host 侧已切 origin/写 settings/写指针；这里兜底再确保一次，覆盖 host 与执行体
        # repo 路径不一致（独立进程/smoke mock）的场景。
        $null = Invoke-GitCapture ('remote set-url origin "' + $newUrl + '"')
        $ptrHere = Read-SyncPointer $RepoRoot
        if (-not $ptrHere -or -not $ptrHere.ActiveRemoteUrl) {
          Write-SyncPointer $RepoRoot $newUrl $seqNew | Out-Null
        }
        Clear-SyncQuotaMarker $DshHome
        if (Invoke-PushHeadToNewRepo $branch) {
          $pg = Invoke-ConsistencyGate -Mode push -RepoRoot $RepoRoot -AppRoot $AppRoot -ScriptRoot $PSScriptRoot
          if ($pg.Skipped) { Warn ("推送后云端一致性门禁跳过（{0}）" -f $pg.Reason) }
          elseif (-not $pg.Ok) { Die ("推送后云端一致性门禁未通过：{0}；报告：{1}" -f $pg.Reason, $pg.ReportPath) }
          else { Ok ("推送后一致性门禁通过（云端 HEAD == 本机 HEAD）：{0}" -f $pg.ReportPath) }
          Ok "已推送：$(& $git -C $RepoRoot log -1 --oneline)"
          Write-SyncState 'push'
          Say "另一台机器执行：pwsh -File sync.ps1 pull（会读仓库根 config-sync-pointer.json 自动切到新仓）"
          return
        }
        Warn '自动建仓已成功，但把 HEAD 推到新仓失败；下面按原始配额原因继续报告。'
      } else {
        Warn ("自动建仓失败：" + $cr.Error)
        Warn '下面按原始配额超限原因继续报告。'
      }
    }

    # 0.4.62：推送失败后再清史（保速）。仅当失败原因是「远端拒收」类（配额超限 / 文件超限 /
    # pre-receive 拒绝）时，才重建 orphan 单根快照并 force push 重试。网络失败、远端领先
    # （竞态）不触发——改写历史对它们无意义。触发开关二选一：safety.cleanupGitHistoryOnPushFailure
    # 或 0.4.89 起新接线的 bundle.releaseHistory（释放 git 历史配额），任一打开即复用该函数。
    # 清史成功即正常收尾；失败则不在这里 Die，继续走下面针对原始失败原因的详细报告。
    $cleanupWorthTrying = ($quotaHit -or $rejectedHit -or $remoteOversized.Count -gt 0 -or $histTooLarge.Count -gt 0) -and (-not $networkHit) -and (-not $nonFastForwardHit)
    if ($cleanupWorthTrying -and ((Test-SyncToggle $T 'safety.cleanupGitHistoryOnPushFailure') -or (Test-SyncToggle $T 'bundle.releaseHistory'))) {
      if (Invoke-GitHistoryCleanup $branch) {
        $pg = Invoke-ConsistencyGate -Mode push -RepoRoot $RepoRoot -AppRoot $AppRoot -ScriptRoot $PSScriptRoot
        if (-not $pg.Ok) { Die ("推送后云端一致性门禁未通过：{0}；报告：{1}" -f $pg.Reason, $pg.ReportPath) }
        Ok ("推送后一致性门禁通过（云端 HEAD == 本机 HEAD）：{0}" -f $pg.ReportPath)
        Ok "已推送：$(& $git -C $RepoRoot log -1 --oneline)"
        Write-SyncState 'push'
        Say "另一台机器执行：pwsh -File sync.ps1 pull"
        return
      }
      Warn '清史重试未成功，下面按推送失败的原始原因继续报告。'
    }

    if ($remoteOversized.Count -gt 0 -or $histTooLarge.Count -gt 0) {
      # 有具体文件名（远端报的）或历史预检命中：这是「文件超限」，不是网络
      $names = if ($remoteOversized.Count -gt 0) { $remoteOversized } else { $histTooLarge }
      $list = @($names | Select-Object -First 5 | ForEach-Object {
          $mb = if ($_.Bytes) { $_.Bytes / 1MB } else { $_.Mb }
          '  - ' + $_.Rel + '（' + ('{0:N1}' -f $mb) + ' MB）'
        })
      $msg = ("git push 被远端拒绝：{0} 个文件超过单文件上限（不是网络/SSH 问题）。" -f $names.Count) +
             "`n" + ($list -join "`n") +
             "`n      处理：①面板「初始化推送」到一份新的空仓库（配置同步不需要旧历史，最省事）；" +
             "②git filter-repo 把这些文件从历史摘掉再推（改写历史，需 force）。" +
             "`n      这些文件本身不进仓库，本地原件不动。"
      Die $msg
    }
    if ($quotaHit) {
      Die ("git push 被远端拒绝：仓库总量超限（Gitee 免费仓库 1GB）。当前仓库里有过多大文件或历史提交。" +
           "`n      处理：面板「初始化推送」到新仓库，或按上面的历史清理办法瘦身。")
    }
    if ($rejectedHit) {
      Die ("git push 被远端拒绝（remote rejected / pre-receive hook declined），原因见上面 remote: 那几行。" +
           "`n      改动已提交在本地，处理完远端限制后重跑 git -C `"$RepoRoot`" push 即可。")
    }
    if ($nonFastForwardHit) {
      # 0.4.83：推送被拒时把「分支分叉」清单写进面板（和 pull 路径同一套 divergence 结构），
      # 否则面板没有任何选择展示，Die 文本里说的「按面板「同步冲突」处理」是空头支票。
      $divPush = Get-DivergenceInfo ('origin/' + $branch) $headNow
      if ($divPush) {
        $stampPush = Get-Date -Format 'yyyyMMdd-HHmmss'
        $backupDirPush = Join-Path (Join-Path $DshHome 'backups') ('conflict-' + $stampPush + '-分支分叉-Divergence')
        try { New-Item -ItemType Directory -Path $backupDirPush -Force | Out-Null } catch { }
        Write-ConflictFile ([ordered]@{
          at         = $divPush.at
          repo       = $RepoRoot
          head       = $headNow
          remote     = ('origin/' + $branch)
          remoteHead = $divPush.remoteHead
          backupDir  = $backupDirPush
          items      = @()
          divergence = $divPush
        })
        Say ("  [!] 分叉清单已写入面板「同步冲突」卡（本地领先 {0}、云端领先 {1}）：{2}" -f $divPush.localAhead, $divPush.remoteAhead, (Get-ConflictPath))
        Say "      在面板里选「① 查看分叉 git log / ② 保留本机提交 / ③ 丢弃本机提交」，处理完会自动排队「立即拉取」。"
      } else {
        Say "  [!] 远端领先但判定不出分叉详情（fetch 状态异常）：先点「立即拉取」核对。"
      }
      Die ("git push 被拒：远端比本机领先（non-fast-forward），多半是另一台机器刚推送过。" +
           "`n      处理：面板「同步冲突」卡已生成分叉处理清单（② 保留本机提交 / ③ 丢弃本机提交，处理完自动排队拉取）；" +
           "或直接执行拉取 pwsh -File `"$RepoRoot\sync.ps1`" pull。")
    }
    if ($networkHit) {
      Die "git push 失败（网络/认证）。改动已提交在本地，修好网络后重跑：git -C `"$RepoRoot`" push；若是 GIT_SSH_COMMAND 问题，先确认它第一个词是 ssh.exe 本体"
    }
    Die ("git push 失败（原因见上面 remote: 那几行，既不是文件超限也不是已知的网络/认证特征）。" +
         "改动已提交在本地，修好后再重跑。")
  }
  Ok "已推送：$(& $git -C $RepoRoot log -1 --oneline)"
  $pg = Invoke-ConsistencyGate -Mode push -RepoRoot $RepoRoot -AppRoot $AppRoot -ScriptRoot $PSScriptRoot
  if ($pg.Skipped) { Warn ("推送后云端一致性门禁跳过（{0}）" -f $pg.Reason) }
  elseif (-not $pg.Ok) { Die ("推送后云端一致性门禁未通过：{0}；报告：{1}" -f $pg.Reason, $pg.ReportPath) }
  else { Ok ("推送后一致性门禁通过（云端 HEAD == 本机 HEAD）：{0}" -f $pg.ReportPath) }
  Write-SyncState 'push'
  Say "另一台机器执行：pwsh -File sync.ps1 pull"
  return
}

# ---------- pull ----------
Initialize-RepoIfNeeded
Test-PullPreflight
if ((Test-DshRunning) -and (-not $forceOverride)) {
  Die "DeepSeek Harness 仍在运行。请完全退出（含托盘）后重跑，或加 -Force 强制继续（面板里对应 safety.forceOverride）。"
}
Say ""
Say "== 拉取 =="

# 0.4.100：拉之前读仓库根的 config-sync-pointer.json（随仓库同步过来）。若 A 机配额满自动
# 建了新仓，指针里的 activeRemoteUrl 就是新仓地址，这里把本机 origin 对齐过去，后面的两处
# fetch 和 merge --ff-only origin/<branch> 都走新仓；指针与当前 origin 一致时什么都不做。
$syncPointer = Read-SyncPointer $RepoRoot
if ($syncPointer -and $syncPointer.ActiveRemoteUrl) {
  $originNow = (Get-GitText 'remote get-url origin').Text
  if ($originNow.Trim() -ne $syncPointer.ActiveRemoteUrl.Trim()) {
    Say ("  仓库指针指向新仓 {0}（序号 {1}），本机 origin 当前 {2}，先对齐再拉取" -f $syncPointer.ActiveRemoteUrl, $syncPointer.Sequence, $originNow)
    $su = Invoke-GitCapture ('remote set-url origin "' + $syncPointer.ActiveRemoteUrl + '"')
    if ($su.Code -ne 0) { Warn ('  按指针对齐 origin 失败：' + $su.Text.Trim()) }
  }
}

# ---- 冲突协调：先把上一轮用户的选择落地，再决定这次能不能直接快进 ----
$branchNow = (Get-GitText 'rev-parse --abbrev-ref HEAD').Text
$remoteRef = 'origin/' + $branchNow
$headBeforePull = (Get-GitText 'rev-parse HEAD').Text
$report = Read-ConflictFile
$fetchedThisRun = $false
if ($report) {
  $rc = Resolve-ConflictChoices $report
  Say ("  上一轮选择：用云端 {0} 项，用本机 {1} 项，未选 {2} 项" -f $rc.Cloud, $rc.Local, $rc.Pending)
  if ($rc.Pending -gt 0) {
    Write-ConflictFile $report
    Die ("还有 {0} 项冲突没选：打开面板「同步冲突」逐项选「用本机 / 用云端」，再点「立即拉取」。`n        清单：{1}" -f $rc.Pending, (Get-ConflictPath))
  }
} else {
  # 没有清单：先 fetch（让 origin/<branch> 是最新的），再算「谁挡路」。
  # 有冲突就生成清单并停下等用户选，绝不 reset 回滚 —— 回滚会把已经快进上去的提交又打回去，越拉越死。
  $fetchOut = (& "$env:ComSpec" /c ('"' + $git + '" -C "' + $RepoRoot + '" fetch origin --prune 2>&1') 2>&1 | Out-String)
  if ($LASTEXITCODE -ne 0) {
    Say $fetchOut.TrimEnd()
    Die ("git fetch 失败：连不上远端或认证有问题（" + (Get-RemoteAuthHint (Get-GitText 'remote get-url origin').Text) + "，再重跑）。")
  }
  $fetchedThisRun = $true
  # 0.4.09：先判「本地有提交导致分叉」——这是 merge --ff-only 失败的独立原因，
  # 不能用逐项选「用本机/用云端」解决。把处理方式写进清单，让面板也展示出来。
  $div = Get-DivergenceInfo $remoteRef $headBeforePull
  if ($div) {
    Say ""
    Say ("  [!] 本地有提交导致分叉（本地领先 " + $div.localAhead + " 个提交，云端领先 " + $div.remoteAhead + " 个），无法快进")
    Say "      处理方式（选一条执行后，再点「立即拉取」）："
    @($div.steps -split "`n") | ForEach-Object { Say ("      " + $_) }
    $stamp = Get-Date -Format 'yyyyMMdd-HHmmss'
    $backupDir = Join-Path (Join-Path $DshHome 'backups') ('conflict-' + $stamp + '-分支分叉-Divergence')
    try { New-Item -ItemType Directory -Path $backupDir -Force | Out-Null } catch { }
    $divReport = [ordered]@{
      at         = $div.at
      repo       = $RepoRoot
      head       = $headBeforePull
      remote     = $remoteRef
      remoteHead = $div.remoteHead
      backupDir  = $backupDir
      items      = @()
      divergence = $div
    }
    Write-ConflictFile $divReport
    Say ("      清单：{0}" -f (Get-ConflictPath))
    Say "      双机同时 push 同一仓库是根因；固定一台推送、另一台只拉取。"
    exit 6
  }

  $anc = (Get-GitText ('merge-base --is-ancestor HEAD ' + $remoteRef))
  if ($anc.Code -eq 0) {
    $conflictCount = New-ConflictReport $remoteRef $headBeforePull
    if ($conflictCount -gt 0) {
      $rp = Read-ConflictFile
      Say ""
      Say ("  [!] 有 {0} 个本机文件会被云端版本覆盖，已备份本机副本并生成冲突清单" -f $conflictCount)
      Say ("      清单：{0}" -f (Get-ConflictPath))
      Say ("      备份：{0}" -f $rp.backupDir)
      Say "      打开面板「同步冲突」逐项选「用本机 / 用云端」，再点「立即拉取」"
      exit 6
    }
  }
}

# 上面已经 fetch 过（origin/<branch> 就是本机最新）；这里不再跑 `git pull` —— 它内部还会再 fetch 一次，
# 等于每次拉取多付一次网络往返（SSH 握手约 1s）。直接 merge --ff-only，语义完全相同：只认快进，
# 有本地改动/冲突照样失败，绝不替你合并。
$bs = Get-BranchUpstream
$branch = $bs.Branch
$upstream = $bs.Upstream
if (-not $fetchedThisRun) {
  # 上一轮带着冲突清单进来（那条路径跳过了前面那次 fetch）：这里补一次，保证 merge 用的是最新 refs
  Say "  先同步云端 refs（上一次是带着冲突清单进来的，还没 fetch）"
  $fetchOut = (& "$env:ComSpec" /c ('"' + $git + '" -C "' + $RepoRoot + '" fetch origin --prune 2>&1') 2>&1 | Out-String)
  if ($LASTEXITCODE -ne 0) {
    Say $fetchOut.TrimEnd()
    Die ("git fetch 失败：连不上远端或认证有问题（" + (Get-RemoteAuthHint (Get-GitText 'remote get-url origin').Text) + "，再重跑）。")
  }
  $fetchedThisRun = $true
}
if (-not $upstream) { Say "  当前分支 $branch 还没有 upstream，按 origin/$branch 拉取并补上跟踪关系" }
$pullLine = '"' + $git + '" -C "' + $RepoRoot + '" merge --ff-only origin/' + $branch + ' 2>&1'
# 失败原因要分类再报：把「连不上远端/SSH 命令非法」说成「本地有改动」会把排查带偏
# （真实案例：GIT_SSH_COMMAND 少了 ssh.exe 本体，git 只说 Could not read from remote repository）。
$pullOut = (& "$env:ComSpec" /c $pullLine 2>&1 | Out-String)
Write-Host $pullOut.TrimEnd()
if ($LASTEXITCODE -ne 0) {
  if ($pullOut -match 'Could not read from remote|Permission denied|invalid option|Host key verification|publickey|Bad owner or permissions') {
    Die ("拉取失败：连不上远端 / SSH 认证或命令有问题（不是本地改动）。先自检：" +
         "①GIT_SSH_COMMAND 第一个词必须是 ssh.exe 本体，可先 set GIT_SSH_COMMAND 什么都不设改用 .ssh\config；" +
         "②" + (Get-RemoteAuthHint (Get-GitText 'remote get-url origin').Text) + "；③再跑 git -C `"$RepoRoot`" ls-remote --heads origin 看退出码。")
   } elseif ($pullOut -match 'not possible to fast-forward|Not possible to fast-forward|Diverging branches') {
     # 0.4.09：分叉单独分类，给出和冲突检测同一套处理方式，避免误报成「本地有未提交改动」
     $dv = Get-DivergenceInfo $remoteRef $headBeforePull
     if ($dv) {
       $dvSteps = @($dv.steps -split "`n") -join "`n        "
       Die ("拉取失败：本地有提交导致分支分叉（本地领先 " + $dv.localAhead + "、云端领先 " + $dv.remoteAhead + "），无法快进。`n" +
            "        处理方式（选一条执行后再点「立即拉取」）：`n        " + $dvSteps + "`n" +
            "        处理清单也已写入面板「同步冲突」卡；双机同时 push 是根因，固定一台推送。")
     } else {
       Die ("拉取失败：分支不能快进（分叉）。执行 git -C `"$RepoRoot`" log --oneline --graph --decorate --all 查看，" +
            "再决定 rebase 保留本机提交或 reset --hard 丢弃后重拉。")
     }
   } elseif ($pullOut -match 'CONFLICT|Your local changes|overwritten by merge|would be overwritten') {
     Die ("拉取失败：本地有未提交改动或文件冲突（merge --ff-only 拒绝非快进）。先处理（git -C `"$RepoRoot`" status / stash / 解决冲突）再重跑；" +
          "本脚本不会替你合并。")
  } else {
    Die "拉取失败（原因见上面的 git 输出）。先把那几行原文看完再决定，别按「本地有改动」的思路瞎猜。"
  }
}
if (-not $upstream) {
  & "$env:ComSpec" /c ('"' + $git + '" -C "' + $RepoRoot + '" branch --set-upstream-to origin/' + $branch + ' 2>&1') | Out-Null
  if ($LASTEXITCODE -eq 0) { Ok "已把 $branch 的 upstream 设为 origin/$branch" }
}

# 拉取成功：把「用本机」的条目写回工作区（成为本地改动，下次 push 带上），然后清掉清单
$reportAfter = Read-ConflictFile
if ($reportAfter) {
  $back = Restore-LocalKept $reportAfter
  if ($back -gt 0) { Ok ("已把 {0} 个「用本机」的文件写回工作区（下次推送会带上）" -f $back) }
  Remove-Item -LiteralPath (Get-ConflictPath) -Force -ErrorAction SilentlyContinue
  Ok ("冲突清单已清除：{0}" -f (Get-ConflictPath))
}

Say ""
$applyArgs = @{ RepoRoot = $RepoRoot; DshHome = $DshHome; ProfileName = $ProfileName; AppRoot = $AppRoot; WorkspaceHome = $WorkspaceHome; NoResetNotices = $true }
if ($WorkspaceOnly) { $applyArgs['WorkspaceOnly'] = $true }
if ($SkipWorkspace) { $applyArgs['SkipWorkspace'] = $true }
if ($SkipInstall) { $applyArgs['SkipInstall'] = $true }
# AllowVersionDrift 已废弃；apply.ps1 从 0.4.10 起忽略版本差异门控，这里仅为兼容旧调用继续透传
if ($AllowVersionDrift) { $applyArgs['AllowVersionDrift'] = $true }
# 0.4.28：apply 的 Force 语义是「DSH 还开着也允许落地」。这条不受 safety.forceOverride 影响——
# 拉取本身已经过了上面的运行检查，落地阶段再拦一次只会让 pull 半途而废。
if ($forceOverride) { $applyArgs['Force'] = $true }
& (Join-Path $PSScriptRoot 'apply.ps1') @applyArgs
# apply 成功才算这次拉取生效：记下同步时间，面板据此把「本机待推送」清零
if ($LASTEXITCODE -eq 0) { Write-SyncState 'pull' }
exit $LASTEXITCODE
