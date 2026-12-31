<#
 DSH 配置同步 —— 应用脚本（把本仓库的配置还原到当前电脑）

用法
  pwsh -File apply.ps1                                  # 默认：铺配置 + 全量还原所有工作区
  pwsh -File apply.ps1 -AppRoot D:\DSH                   # 客户端装在别的目录（{{APP_ROOT}} 展开到这里，B 机必传）
  pwsh -File apply.ps1 -DshHome C:\Users\bob\.dsh -ProfileName desktop
  pwsh -File apply.ps1 -SkipInstall                      # 只铺配置文件和技能，不跑 pnpm install
  pwsh -File apply.ps1 -PruneSkills                      # 额外删除本机 skills 目录下仓库里没有的 Skill（默认不动）
  pwsh -File apply.ps1 -SkipMnemon                       # 不还原记忆插件数据（<AppRoot>\mnemon）
  pwsh -File apply.ps1 -WorkspaceOnly                    # 只还原工作区资料与登记表（不碰配置/插件/预设，无需退出 DSH、无需本机装 profile）
  pwsh -File apply.ps1 -SkipWorkspace                    # 跳过工作区还原（应急；默认全量还原所有工作区）
  pwsh -File apply.ps1 -PruneWorkspace                   # 额外删除本机工作区里仓库没有的文件（默认留着并提示）
  pwsh -File apply.ps1 -ReplaceWorkspaceRegistry         # 整份覆盖本机 workspace.json（默认按 ID 合并、同路径去重，保留本机自建工作区）
  pwsh -File apply.ps1 -WorkspaceHome "D:\其它\根"      # B 机上 {{WORKSPACE_HOME}} 展开到哪个根（默认 %USERPROFILE%\Documents\deepseek-harness）
  pwsh -File apply.ps1 -Force                            # 检测到 DSH 仍在运行时强制继续（不推荐）

工作区还原（默认开、全量）
  读仓库里的 workspace\workspace-registry.json，把每个工作区的资料按字节还原到占位符展开后的路径，
  再按 ID 把登记表合并进 $DshHome\storages\workspace.json（本机自建工作区保留，workspaceIds 取并集，
  sessionIds 取「仓库 + 本机」并集）。合并完还会按 path 去重：DSH 启动时校验 duplicate paths，
  同一路径留两条会让整张登记表打不开（工作区列表全空、会话也读不出），换机时本机自建的
  default-workspace 与仓库那条 ID 不同正好会撞，所以同路径只保留一条、其余条目的会话并入。
  {{APP_ROOT}} 用 -AppRoot 展开，{{WORKSPACE_HOME}} 用 -WorkspaceHome
  展开，所以 A/B 机盘符不同也能落地。

对话/会话数据还原（默认开、全量，随工作区一起；-SkipWorkspace 会连会话一起跳过）
  读仓库里的 conversations\session-index.json，把每块会话数据字节保真还原到 $DshHome 对应位置。
  sessions\ 的一级目录名按「占位符路径 → 本机路径 → 重新编码」重算，否则 B 机换了 -AppRoot 认不出会话；
  登记表里的 sessionIds 会写回本机 workspace.json，工作台能直接看到并打开历史对话。会话是增量数据，
  还原只做覆盖/新增，不删本机多出的会话文件。

前置条件：执行前必须完全退出 DeepSeek Harness（窗口 + 托盘图标都要退），
否则配置文件写入后会被运行中的进程覆盖，插件也不会重新加载。
-WorkspaceOnly 只还原工作区与会话，不需要退出 DSH，也不需要本机装过客户端。
#>
param(
  [string]$RepoRoot,
  [string]$DshHome = $(Join-Path $env:USERPROFILE '.dsh'),
  [string]$ProfileName = 'desktop',
  [string]$AppRoot = '',
  [switch]$SkipInstall,
  [switch]$PruneSkills,
  [switch]$SkipMnemon,
  [switch]$PruneMnemon,
  [switch]$Force,
  [switch]$WorkspaceOnly,
  [switch]$SkipWorkspace,
  [switch]$PruneWorkspace,
  [switch]$ReplaceWorkspaceRegistry,
  # 已废弃：0.4.10 起默认放行版本差异，此开关不参与判据，仅为兼容旧调用保留
  [switch]$AllowVersionDrift,
  [switch]$ForceBundles,
  # 0.5.03：默认留空。以前默认成 %USERPROFILE%\Documents\deepseek-harness，这个「默认值」会被
  # Resolve-DataRoot 当成用户显式传的 param（优先级高于 detected），导致工作区实际不在 Documents
  # 的机器一拉取就被整体重建到 Documents 下；面板调 apply 时从不传这个参数，等于每台机器都中招。
  [string]$WorkspaceHome = '',
  # sync.ps1 调起本脚本时必须传，否则会抹掉父进程已攒下的未同步清单
  [switch]$NoResetNotices,
  # 0.5.6-test.6：只打印「本次落点表」不写盘（换机前先看会落到哪）
  [switch]$WhatIfLanding,
  # 0.5.6-test.6：允许把「只有推导值」的根当已确认（不传则软缺失时停下并要求先配置本机路径）
  [switch]$AcceptDefaults
)

$ErrorActionPreference = 'Stop'
if (-not $RepoRoot) { $RepoRoot = $PSScriptRoot }
. (Join-Path $PSScriptRoot 'dsh-sync-common.ps1')
# 0.4.40：静态大目录分包核心（bundle 解包 + mtime 还原 + tar-slip 防护）。
# 0.4.53：仓库骨架副本可能停在旧版（历史仓库的 dsh-bundle.ps1 不含新函数）——点源前先探测，
# 缺关键函数就从插件 runtime 的副本刷新；runtime 也没有才报错并给出明确修复路径。
# 真实故障：另一台机器 reset 到 origin/main 后 apply 调 Expand-BundlePartition 直接炸
# （仓库里的 dsh-bundle.ps1 停在 0.4.40 之前的版本，2026-12-04 PC-202506211140）。
$bundlePs1 = Join-Path $PSScriptRoot 'dsh-bundle.ps1'
$bundleOk = $false
if (Test-Path -LiteralPath $bundlePs1) {
  try { $bundleOk = [bool](Select-String -LiteralPath $bundlePs1 -Pattern 'function Expand-BundlePartition' -Quiet) -and [bool](Select-String -LiteralPath $bundlePs1 -Pattern 'function Test-BundleDefenderBlock' -Quiet) } catch { $bundleOk = $false }
}
if (-not $bundleOk) {
  $pluginRuntimeDir = Join-Path $DshHome ('profiles\' + $ProfileName + '\node_modules\dsh-config-sync-plugin\runtime')
  $pluginBundle = Join-Path $pluginRuntimeDir 'dsh-bundle.ps1'
  $pluginHas = $false
  if (Test-Path -LiteralPath $pluginBundle) {
    try { $pluginHas = [bool](Select-String -LiteralPath $pluginBundle -Pattern 'function Expand-BundlePartition' -Quiet) -and [bool](Select-String -LiteralPath $pluginBundle -Pattern 'function Test-BundleDefenderBlock' -Quiet) } catch { $pluginHas = $false }
  }
  if ($pluginHas) {
    Copy-Item -LiteralPath $pluginBundle -Destination $bundlePs1 -Force
    Warn ('仓库里的 dsh-bundle.ps1 缺 Expand-BundlePartition（旧版骨架），已用插件 runtime 副本覆盖：' + $pluginBundle)
  } else {
    Die ("仓库的 dsh-bundle.ps1 过旧（缺 Expand-BundlePartition），插件 runtime 里也没有可用副本（$pluginRuntimeDir）。升级 dsh-config-sync 插件后重跑。")
  }
}
. $bundlePs1
# 0.4.107：单次进程内多次点源时清空 Defender 跳过台账，避免把上一轮记录算进本轮门禁。
$script:BundleApplySkipped = New-Object System.Collections.ArrayList
$script:BundleApplyLanded = New-Object System.Collections.ArrayList

# ---------- 高级开关（0.4.28） ----------
$T = Get-SyncToggles $DshHome

if (-not $NoResetNotices) { Reset-SyncNotices $DshHome 'pull' } else { Set-SyncNoticeContext $DshHome 'pull' }

# ---------- 0.4.32：开关导入提前 ----------
# 拉取整轮统一用仓库同步来的开关（sync=true 项），避免前半段用本机、后半段用云端的两份 $T。
# sync=false 的 9 项本机策略（自检/阻断/越权/回退等）按设计保持各机自己的，不被覆盖。
if (Test-SyncGroupEnabled (Get-SyncScope $DshHome) 'settings') {
  $nImpEarly = Import-SyncTogglesFromRepo $DshHome $RepoRoot
  if ($nImpEarly -gt 0) {
    Reset-SyncToggleCache
    $T = Get-SyncToggles $DshHome
    Ok ('已按仓库同步开关 {0} 项生效（settings\config-sync-toggles.json，拉取开始时统一导入）' -f $nImpEarly)
  }
  else { Say '  =  settings\config-sync-toggles.json（与仓库一致或仓库里还没有）' }
}

# ---------- 0.5.6 隐藏/归档状态跨机策略 ----------
# global.archivedSessionIds 是「会话在侧边栏被隐藏/归档」的 UI 状态，不是业务数据。
# 0.4.x 起把它按「仓库为准」整份并进本机，结果一台机器的隐藏集合会被另一台机器灌大：
# 被灌的那端一旦大量已登记会话进了这个集合，侧边栏就整片空掉（工作区在、会话不显示），
# 看着像「会话丢了」，实际会话文件都好好躺在 sessions\ 下。
# 0.5.6 起默认**不同步隐藏状态**（workspace.syncHiddenState=false）：
#   拉取：不接收仓库的隐藏集合，本机隐藏状态原样保留（mnemon/子代理那类确定性隐藏仍照旧自动加）；
#   推送：仓库里只保留「后台会话自动隐藏」这一确定性集合，个人隐藏偏好不再跨机传播。
# 打开开关时才回到旧的跨机同步语义，并按 workspace.hiddenFloodPercent 做一次污染保护。
$script:SyncHiddenState = [bool](Test-SyncToggle $T 'workspace.syncHiddenState')
$script:HiddenFloodPercent = [int](Get-SyncToggleNum $T 'workspace.hiddenFloodPercent')
$script:PruneOrphanHidden = [bool](Test-SyncToggle $T 'workspace.pruneOrphanHidden')

# 客户端可能被卸载重装到别的盘：传进来的 -AppRoot 先校验，对不上就自动定位（注册表 → 常见位置）。
$resolvedRoot = Resolve-DshAppRoot $AppRoot
if (-not $resolvedRoot) {
  Die ("找不到 DSH 客户端目录（传进来的 -AppRoot 对不上，注册表与常见位置也没有）。" +
       "装好客户端后重跑，或显式传 -AppRoot `<客户端根>`（目录里有 resources\app.asar 或 resources\app\package.json）。")
}
if ($AppRoot -and ($resolvedRoot -ne $AppRoot.TrimEnd('\', '/'))) { Warn "参数里的 -AppRoot（$AppRoot）对不上，已自动改用：$resolvedRoot" }
$AppRoot = $resolvedRoot

# ---------- 0.5.02 数据根（工作区 + 记忆） ----------
# 拉取时的落点必须和本机真实数据位置一致：面板 dataRoot → 本机工作区父目录众数 → roots.json → 派生。
# 直接把派生值当落点会把老用户的工作区整体搬到另一个盘（换机后会话目录名全变）。
$compatFlags = Get-CompatFlags $DshHome
# 0.5.03：只有「调用方真的显式传了 -WorkspaceHome」才算 param 候选；参数默认值绝不能再冒充用户选择，
# 否则 Resolve-DataRoot 的 detected（本机工作区父目录）永远轮不到，工作区会被搬去 Documents。
$paramWsHome = ''
if ($PSBoundParameters.ContainsKey('WorkspaceHome') -and $WorkspaceHome) { $paramWsHome = $WorkspaceHome }
$dataRootInfo = Resolve-DataRoot $DshHome $AppRoot $paramWsHome
if ($dataRootInfo.Path) {
  if ($dataRootInfo.Path -ne $WorkspaceHome) {
    $wsArgShown = $(if ($paramWsHome) { $paramWsHome } else { '未传' })
    Say ('  =  数据根：{0}（来源 {1}；传入参数 {2}）' -f $dataRootInfo.Path, $dataRootInfo.Source, $wsArgShown)
  }
  $WorkspaceHome = $dataRootInfo.Path
  if (-not (Test-Path -LiteralPath $WorkspaceHome)) {
    try { New-Item -ItemType Directory -Path $WorkspaceHome -Force | Out-Null; Ok ('已建立数据根目录：' + $WorkspaceHome) }
    catch { Warn ('数据根目录不存在且建立失败：{0}（{1}）' -f $WorkspaceHome, $_.Exception.Message) }
  }
  if ($dataRootInfo.Source -ne 'panel') {
    # 原面板值被判定非法时才允许覆盖（否则 guesses 会盖掉用户选择，见 Save-DataRoot）
    try { [void](Save-DataRoot $DshHome $WorkspaceHome $dataRootInfo.Source -Force:$([bool]$dataRootInfo.PanelRejected)) } catch { Warn ('写 roots.json 失败：' + $_.Exception.Message) }
  }
} else {
  # 探测不出任何本机数据根：退回 DSH 自带默认位置。这是猜的，不是用户选择——不写 roots.json，
  # 免得把 %USERPROFILE%\Documents\deepseek-harness 固化成 dataRoot（force 也只能靠面板改回来）。
  $WorkspaceHome = Join-Path $env:USERPROFILE 'Documents\deepseek-harness'
  Warn ('解析数据根失败（{0}），退回 DSH 默认位置 {1}' -f (@($dataRootInfo.Rejected) -join '；'), $WorkspaceHome)
}

# ---------- 0.5.6-test.6：落地点以仓库 sync-manifest.json 的占位符为准 ----------
# 换机落错盘的真实根因不是「路径算不出来」，而是数据里存着源机绝对路径
# （cordis.patch.yml 的 dataDir=G:/DSH-Workspaces/mnemon、plugin-data\storages 里的登记表），
# apply 原样照抄就把东西写到源机目录。本版起：先按清单把占位符展开成本机落点表，再照表落；
# 清单缺失（老仓库）才退回原有兼容推断，并提示重新推送生成清单。
$syncRootsSnapshot = Get-SyncRoots $DshHome $AppRoot $WorkspaceHome
$manifestLandings = Get-ManifestLandings $RepoRoot $syncRootsSnapshot
if (-not $manifestLandings) {
  Warn '仓库里没有 sync-manifest.json（老仓库）：本次按兼容规则推断落点。回本机重新推送一次即可生成落点清单。'
}
$preflight = Test-SyncRootsPreflight $syncRootsSnapshot $manifestLandings
if (@($preflight.hard).Count -gt 0) {
  Warn '落点预检未通过，本轮不写盘：'
  foreach ($m in @($preflight.hard)) { Warn ('  × ' + $m) }
  Warn '处理办法：在「配置同步」面板把对应本机路径填好（客户端安装目录 / 数据根 / 自选目录），再重新拉取。'
  [void](Write-SyncLandingReport $DshHome 'pull' $manifestLandings $preflight @() $true)
  exit 2
}
if (@($preflight.soft).Count -gt 0) {
  if ($AcceptDefaults -or (Test-SyncToggle $T 'landing.acceptDefaults')) {
    foreach ($m in @($preflight.soft)) { Say ('  ! ' + $m) }
  } elseif (Test-SyncToggle $T 'landing.requireConfirmedRoots') {
    Warn '落点预检需要先确认本机路径，本轮不写盘：'
    foreach ($m in @($preflight.soft)) { Warn ('  ! ' + $m) }
    Warn '不确认的后果：这些根只是自动推导的，一旦和真实位置不一致，工作区/会话会建到错误目录，'
    Warn '            症状是「工作区在、会话不显示」或「数据落到另一个盘」，而且不会自动搬回来。'
    Warn '处理办法：面板里选好数据根后重试；如果确认就是这里，加 -AcceptDefaults（或面板打开 landing.acceptDefaults）。'
    [void](Write-SyncLandingReport $DshHome 'pull' $manifestLandings $preflight @() $true)
    exit 2
  } else {
    foreach ($m in @($preflight.soft)) { Say ('  ! ' + $m) }
  }
}
if ($WhatIfLanding) {
  Write-Host ''
  Write-Host '本次落点表（-WhatIfLanding，不写盘）：'
  [void](Write-SyncLandingReport $DshHome 'pull' $manifestLandings $preflight @() $false -ToHost)
  exit 0
}

# ---------- 客户端安装目录的路径归一化 ----------
# 仓库里凡是「客户端安装目录」的绝对路径，一律存成 {{APP_ROOT}}/ 前缀。
# 展开规则由 dsh-sync-common.ps1 的 Convert-AppRootText 提供：按本机 -AppRoot 的实际目录名匹配，
# 不再写死 DeepSeekHarness（装在 D:\DSH 这类目录也能正确展开）。
$AppRootPattern = Get-AppRootPattern $AppRoot

function Expand-AppRoot([string]$text, [string]$rootFwd) {
  # 字面 {{TOKEN}}（文档里引用的 "{{DSH_HOME}}" / "{{APP_ROOT}}"）先哨兵保护，
  # 三类路径占位符全部展开完再还原，避免被下面的 .Replace / Convert-AppRootText 吞掉。
  $text = Protect-LiteralTokens $text
  # 先把占位符换成本机路径（漏了这一步会把裸 {{APP_ROOT}} 写进 cordis.patch.yml，
  # 宿主解析 YAML 直接 fatal；pnpm-lock.yaml 也会和 package.json 的 specifier 对不上）
  if ($text.Contains($AppRootToken)) { $text = $text.Replace($AppRootToken, $rootFwd) }
  if ($text.Contains($WorkspaceHomeToken)) {
    $wsFwd = ConvertTo-FwdPath ([string]$WorkspaceHome)
    $text = $text.Replace($WorkspaceHomeToken, $wsFwd)
  }
  # 0.4.24：windows-mcp-bridge command 里的 {{DSH_HOME}} → 本机 .dsh 路径。
  # capture 侧 Set-AppRootToken 已把旧机 DSH_HOME token 化，这里必须展开，否则桥行留裸占位符。
  if ($text.Contains($DshHomeToken)) {
    $dshFwd = ConvertTo-FwdPath ([string]$DshHome)
    $text = $text.Replace($DshHomeToken, $dshFwd)
  }
  # 再兜底老仓库里没迁移过的盘符绝对路径
  $text = Convert-AppRootText $text $AppRoot $rootFwd
  # 哨兵还原：字面 token 原样保留，真正的路径占位符已展开
  return (Restore-LiteralTokens $text)
}

function Expand-AppRootFile([string]$path, [string]$rootFwd) {
  $raw = Read-TextPreserveBom $path
  # 三类 token 任一出现都要过一遍展开（0.4.29：旧版只认 APP_ROOT，DSH_HOME /
  # WORKSPACE_HOME 的裸占位符或老仓库盘符路径漏展开）；Convert-AppRootText 再兜底盘符路径。
  if ($raw.Contains($AppRootToken) -or $raw.Contains($WorkspaceHomeToken) -or $raw.Contains($DshHomeToken) -or $raw -match $AppRootPattern) {
    Write-TextPreserveBom $path (Expand-AppRoot $raw $rootFwd)
    return $true
  }
  return $false
}

function Expand-AppRootTree([string]$dir, [string]$rootFwd) {
  # 目录里所有文本文件都做一次占位符展开（mnemon 记忆库、插件设置这类被整目录复制的内容）
  if (-not (Test-Path -LiteralPath $dir)) { return }
  # 0.4.28（issue #3）：逐目录枚举，超长路径只跳过它自己而不是打死整轮拉取
  foreach ($fi in @(Get-TreeFiles -Root $dir -Quiet)) {
    if ($fi.Extension -notin @('.json', '.jsonc', '.yaml', '.yml', '.md', '.txt')) { continue }
    Expand-AppRootFile (Get-LongPathSafe $fi.FullName) $rootFwd | Out-Null
  }
}

# ---------- 工作区资料同步 ----------
# 仓库里的 workspace/ 是用户资料，必须字节保真：不走 Expand-AppRootTree（会改文本），
# 一律 Copy-Item -LiteralPath 原样拷；登记表里的路径占位符在这里展开成本机绝对路径。
# （$BS / $WorkspaceHomeToken / $wsSkip* / Test-WorkspaceIgnored 都在 dsh-sync-common.ps1 里，两个脚本共用）

# 快速 SHA256：复用单个静态实例，比 Get-FileHash cmdlet 快约 6 倍（大批量逐文件比对是拉取主要瓶颈）
$_dshSha256 = [System.Security.Cryptography.SHA256]::Create()
function Get-FileHashFast([string]$path) {
  $fs = [System.IO.File]::Open($path, [IO.FileMode]::Open, [IO.FileAccess]::Read, [IO.FileShare]::ReadWrite)
  try { return [Convert]::ToBase64String($_dshSha256.ComputeHash($fs)) }
  finally { $fs.Dispose() }
}
function Sync-WorkspaceApply {
  $wsDir = Join-Path $RepoRoot 'workspace'
  # 登记表 sessionIds 常常滞后于实际会话目录（会话是后来新建的、capture 只抄了当时的快照）。
  # DSH 归属权威就是这里的 sessionIds 成员：没登记的会话即便 cwd 改对也不会挂到工作区。
  # 按 conversations\sessions\--ws-<workspaceId>--\<sessionId>\ 反推补齐，与会话还原段同源。
  $sidByWsDir = @{}
  $defaultSids = @()   # 默认工作区会话（仓库稳定名 --default-workspace--）的会话 id
  $convSessionsDir = Join-Path $RepoRoot 'conversations\sessions'
  if (Test-Path -LiteralPath $convSessionsDir) {
    foreach ($wd in @(Get-ChildItem -LiteralPath $convSessionsDir -Directory -Force)) {
      if ($wd.Name -eq '--default-workspace--') {
        foreach ($sd in @(Get-ChildItem -LiteralPath $wd.FullName -Directory -Force)) {
          $defaultSids += [string]$sd.Name
        }
        continue
      }
      if ($wd.Name -notmatch '^--ws-(?<id>.+)--$') { continue }
      $wid = $Matches['id']
      if (-not $sidByWsDir.ContainsKey($wid)) { $sidByWsDir[$wid] = @() }
      foreach ($sd in @(Get-ChildItem -LiteralPath $wd.FullName -Directory -Force)) {
        $sidByWsDir[$wid] += [string]$sd.Name
      }
    }
  }
  $manifestPath = Join-Path $wsDir 'workspace-registry.json'
  if (-not (Test-Path -LiteralPath $manifestPath)) {
    Warn ('仓库里没有 {0}，跳过工作区还原（仓库里没有工作区资料）' -f $manifestPath)
    return
  }
  $mf = Read-WorkspaceRegistryFile $manifestPath
  $appRootFwd = $AppRoot.Replace($BS,'/').TrimEnd('/')
  $wsHomeFwd  = $WorkspaceHome.Replace($BS,'/').TrimEnd('/')

  # 先读本机登记表现状（v2/v3 都按结构读路径）：落点决策要用它，不能等到写回时才有
  $localRegPathEarly = Join-Path $DshHome 'storages/workspace.json'
  $localRegEarly = $null
  if (Test-Path -LiteralPath $localRegPathEarly) {
    try { $localRegEarly = Read-WorkspaceRegistryFile $localRegPathEarly }
    catch { Warn ('本机 workspace.json 解析失败，落点退化为按仓库路径：' + $_.Exception.Message) }
  }
  $localPathById = @{}
  $localDefaultWsId = ''
  $localDefaultWsPath = ''
  if ($localRegEarly) {
    $localPathById = Get-WorkspacePathMap $localRegEarly
    if ($localRegEarly.global) { $localDefaultWsId = [string]$localRegEarly.global.defaultWorkspaceId }
    if ($localDefaultWsId -and $localPathById.ContainsKey($localDefaultWsId)) { $localDefaultWsPath = [string]$localPathById[$localDefaultWsId] }
  }
  $preferLocal = $true
  try { $preferLocal = [bool]$compatFlags['roots.preferLocalPath'] } catch { $preferLocal = $true }

  # 先算好每个工作区的本机落点：{{APP_ROOT}} / {{WORKSPACE_HOME}} → 本机绝对路径
  # 0.5.02 路径决策表（顺序不能换）：
  #   ① 本机该工作区已有路径且目录存在 → 用本机（默认工作区永远走这条）
  #   ② 仓库展开路径 → 用仓库
  #   ③ 仓库路径为空/只剩尾斜杠 → <数据根>\<slot>（绝不落成数据根本身）
  # 同时带上仓库里的会话与时间戳：B 机工作台要靠这些 sessionIds 才能列出/打开历史对话
  $plan = @()
  foreach ($w in @($mf.workspaces)) {
    $p = ([string]$w.path).Replace($BS,'/')
    $p = $p.Replace($AppRootToken, $appRootFwd).Replace($WorkspaceHomeToken, $wsHomeFwd)
    $repoPath = $p.TrimEnd('/').Replace('/', $BS)
    $localExisting = [string]$localPathById[[string]$w.id]
    $localPath = $repoPath
    $emptyTail = (-not $repoPath) -or ($repoPath -match '[\\/]$')
    if ($emptyTail) {
      if ($localExisting) { $localPath = $localExisting }
      else { $localPath = (Join-Path $WorkspaceHome $(if ([string]$w.slot) { [string]$w.slot } else { [string]$w.id })) }
      Warn ('仓库里工作区「{0}」的路径为空（{1}），已改用 {2}' -f $w.title, [string]$w.path, $localPath)
    } elseif ($localExisting -and (Test-Path -LiteralPath $localExisting)) {
      if ($localExisting.TrimEnd('\','/') -ine $repoPath.TrimEnd('\','/')) {
        Warn ('保留本机路径（与仓库不同）：{0} → {1}（仓库为 {2}）' -f $w.title, $localExisting, $repoPath)
      }
      $localPath = $localExisting
      if ([string]$w.id -eq $localDefaultWsId) { Say ('  =  默认工作区以本机为准：' + $localExisting) }
    } elseif (-not $preferLocal -and $repoPath) {
      $localPath = $repoPath
    }
    $plan += [pscustomobject]@{
      Id                 = [string]$w.id
      Title              = [string]$w.title
      Slot               = [string]$w.slot
      LocalPath          = $localPath
      SessionIds         = @($w.sessionIds         | ForEach-Object { [string]$_ })
      ArchivedSessionIds = @($w.archivedSessionIds | ForEach-Object { [string]$_ })
      PinnedSessionIds   = @($w.pinnedSessionIds   | ForEach-Object { [string]$_ })
      CreatedAt          = [string]$w.createdAt
      UpdatedAt          = [string]$w.updatedAt
    }
  }
  # 撞车保护：两个工作区落到同一路径仍会触发 DSH 的 duplicate paths 校验，先把仓库侧落点拆开
  $seenPath = @{}
  foreach ($eP in $plan) {
    $kP = ([string]$eP.LocalPath).Replace('/', '\').TrimEnd('\').ToLowerInvariant()
    if (-not $kP) { continue }
    if ($seenPath.ContainsKey($kP)) {
      $alt = Join-Path $WorkspaceHome $(if ($eP.Slot) { $eP.Slot } else { $eP.Id })
      Warn ('工作区「{0}」与「{1}」落点相同（{2}），已改到 {3}' -f $eP.Title, $seenPath[$kP], $eP.LocalPath, $alt)
      $eP.LocalPath = $alt
    } else { $seenPath[$kP] = [string]$eP.Title }
  }
  # 仓库每个工作区 id → 本机最终落点。合并/去重/写回三处都要用，提前算好。
  $planPathById = @{}
  foreach ($eP in $plan) { $planPathById[[string]$eP.Id] = [string]$eP.LocalPath }
  # 0.5.03：合并时取「本机这条工作区的路径」。v3 登记表里没有 workspaces[*].path（在 environments），
  # 只读 ['path'] 会全部拿到空串 → 同路径去重（579 起）与默认工作区收敛（629 起）双双失效，
  # 结果是一张表里出现两条同路径 → DSH 启动 duplicate paths 校验失败 → 工作区列表与会话整片读不出。
  $entryPathOf = {
    param($wsId)
    $idS = [string]$wsId
    $p = ''
    if ($localTable.Contains($idS) -and $localTable[$idS].Contains('path')) { $p = [string]$localTable[$idS]['path'] }
    if (-not $p -and $localPathById.ContainsKey($idS)) { $p = [string]$localPathById[$idS] }
    if (-not $p -and $planPathById.ContainsKey($idS)) { $p = [string]$planPathById[$idS] }
    return $p
  }

  # 同步内容勾选：未勾选的工作区不还原资料，但仍并进本机 workspace.json ——
  # 目标机要保留工作区条目与会话归属（否则等于丢工作区）。资料还原走 $filesPlan 子集。
  # 0.4.61（issue #6）：$plan 不再被就地覆盖，登记表合并/去重/隐藏对齐继续用全量 $plan。
  $skippedPlan = @($plan | Where-Object { -not (Test-SyncItemEnabled $Scope 'workspace' $_.Id) })
  foreach ($s in $skippedPlan) { Warn ('跳过资料还原（未勾选同步）工作区：{0}（登记条目仍合并）' -f $s.Title) }
  $filesPlan = @($plan | Where-Object { Test-SyncItemEnabled $Scope 'workspace' $_.Id })

  # 0.4.89：默认工作区槽「内容还原」也受 limits.defaultWorkspaceFiles 约束（与 capture.ps1 313/318 对齐）。
  # 关闭时登记条目仍并入 workspace.json（保留工作区与会话归属），仅跳过该槽目录内容——
  # 与 capture 侧「登记条目保留、跳过内容抓取」一致；开启时行为不变。
  $includeDefaultWsFiles = Test-SyncToggle $T 'limits.defaultWorkspaceFiles'
  # 1) 资料还原（字节保真，覆盖前先备份本机现有文件）
  $nAdd = 0; $nDel = 0; $nBk = 0
  foreach ($e in $filesPlan) {
    if (-not $includeDefaultWsFiles -and (([string]$e.Slot -ieq 'default-workspace') -or ([string]$e.Title -ieq 'default-workspace'))) {
      Warn ('按开关跳过默认工作区资料还原（limits.defaultWorkspaceFiles=false）：{0}（登记条目仍合并）' -f $e.Title)
      continue
    }
    $srcRoot = Join-Path $wsDir $e.Slot
    # 0.4.40：bundle 解包快路径。若该槽只有 bundle 包（逐文件副本已删），从包还原到本地，
    # 解包器已做 tar-slip 防护 + mtime 精确还原 + BOM 字节保真，等价于逐文件还原。
    # 0.4.77：manifest 登记了包、但包文件缺失或 sha256 不符时，必须回退逐文件副本——
    # 旧逻辑只看 manifest 有没有登记就无条件 continue，包实际不存在时整个槽一个文件都不落地
    # （实测「DSH破甲」3 个包从未进过 git、49111 个逐文件副本却完整存在，结果全被跳过）。
    $bundleDir = Join-Path $wsDir 'bundles'
    $bundleEntry = $null
    if (Test-Path -LiteralPath (Join-Path $bundleDir 'bundle-manifest.json')) {
      $bmf = Read-BundleManifest $bundleDir
      if ($bmf.bundles -and $bmf.bundles.PSObject.Properties[$e.Slot]) { $bundleEntry = $bmf.bundles.PSObject.Properties[$e.Slot].Value }
    }
    if ($bundleEntry -and $bundleEntry.packages) {
      $pkgList = @($bundleEntry.packages)
      $allPkgOk = $true
      # 先全部校验；只要有一个包缺失/校验不过就不解包，直接回退逐文件副本，
      # 避免部分解包污染目标目录后再被逐文件覆盖、计数也乱。
      foreach ($pkg in $pkgList) {
        $pkgPath = Join-Path $bundleDir ([string]$pkg.name)
        if (-not (Test-BundlePackage $pkgPath ([string]$pkg.sha256))) {
          Warn ('bundle 包缺失或 sha256 不符，将回退逐文件副本：' + $pkg.name)
          $allPkgOk = $false
        }
      }
      if ($allPkgOk) {
        $extracted = 0
        foreach ($pkg in $pkgList) {
          $pkgPath = Join-Path $bundleDir ([string]$pkg.name)
          $extracted += Expand-BundlePackage $pkgPath $e.LocalPath $T
        }
        Ok ('工作区「{0}」从 {1} 个 bundle 包还原 {2} 个文件' -f $e.Title, $pkgList.Count, $extracted)
        $nAdd += $extracted
        continue
      }
      Warn ('工作区「{0}」的 bundle 包不完整，回退逐文件副本还原（下方路径）' -f $e.Title)
      # 不 continue：落到下面的逐文件还原；若逐文件副本也不存在，下方会警告跳过。
    }
    if (-not (Test-Path -LiteralPath $srcRoot)) {
      Warn ('登记表里工作区「{0}」没有对应资料目录，跳过资料还原：{1}' -f $e.Title, $srcRoot)
      continue
    }
    $repoRels = @{}
    foreach ($f in @(Get-TreeFiles -Root $srcRoot -Label ('工作区资料 ' + $e.Title) -SkipReparse)) {
      $rel = Get-RelPath $srcRoot $f.FullName
      if (-not $rel) { continue }
      # 老仓库里可能还留着模型权重/whl 这类大文件：不铺到本机（本机自己那份才是原件）
      if (Test-WorkspaceIgnored $rel) { continue }
      if ($f.Length -gt $wsMaxFileBytes) {
        Warn ('仓库里这个文件过大，跳过不还原：{0}' -f $rel)
        Add-SyncNotice -Kind 'too-large' -Path $rel -Bytes ([long]$f.Length) -Reason ('仓库里这份 {0:N1} MB > 100 MB，未还原到本机' -f ($f.Length / 1MB))
        continue
      }
      $repoRels[$rel] = $f.FullName
    }
    # 备份策略：不再无条件全量备份整个工作区（二次拉取 4.9 万文件全量备份白耗 ~100 秒）。
    # 真正的回滚点只在文件「即将被覆盖」时逐个备份，见下方 if ($need) 分支。
    # 落点不可用（盘未挂载 / 只读 / 空间不足）只跳过这一槽，不让整次拉取回滚
    try {
      $slotIt = Get-Item -LiteralPath $e.LocalPath -Force -ErrorAction SilentlyContinue
      if ($slotIt -and -not $slotIt.PSIsContainer) {
        # 0.5.03：目标路径被一个**同名文件**占住时，Test-Path 仍为真、New-Item 会抛
        # "已存在同名项"，但原提示只写「目录无法创建」，看不出真实原因（S11 场景）。
        Warn ('工作区「{0}」落点被同名文件占住，跳过本槽：{1}' -f $e.Title, $e.LocalPath)
        Add-SyncNotice -Kind 'workspace-unavailable' -Path $e.LocalPath -Reason '目标路径被同名文件占住（不是目录），工作区无法落地'
        continue
      }
      if (-not $slotIt) { New-Item -ItemType Directory -Path $e.LocalPath -Force -ErrorAction Stop | Out-Null }
    } catch {
      Warn ('工作区「{0}」落点不可用，跳过本槽：{1}（{2}）' -f $e.Title, $e.LocalPath, $_.Exception.Message)
      Add-SyncNotice -Kind 'workspace-unavailable' -Path $e.LocalPath -Reason ('目标目录无法创建：' + $_.Exception.Message)
      continue
    }
    foreach ($rel in @($repoRels.Keys)) {
      $s = $repoRels[$rel]
      $d = Join-Path $e.LocalPath $rel
      $dd = Split-Path -Parent $d
      if (-not (Test-Path -LiteralPath $dd)) { New-Item -ItemType Directory -Path $dd -Force | Out-Null }
      $need = $false
      if (-not (Test-Path -LiteralPath $d)) { $need = $true }
      elseif ((Get-FileHashFast $s) -ne (Get-FileHashFast $d)) { $need = $true }
      if ($need) {
        # 仅覆盖前备份这一个文件（目标存在说明是改动而非新增）
        if (Test-Path -LiteralPath $d) {
          $bd = Join-Path (Join-Path $BackupDir ("workspace\" + $e.Slot)) $rel
          $bdd = Split-Path -Parent $bd
          if (-not (Test-Path -LiteralPath $bdd)) { New-Item -ItemType Directory -Path $bdd -Force | Out-Null }
          try { Copy-Item -LiteralPath $d -Destination $bd -Force -ErrorAction Stop }
          catch {
            if (-not (Test-BundleDefenderBlock $_)) { throw }
            Add-BundleApplySkip -Rel $rel -Target $e.LocalPath -Why ('备份：' + [string]$_.Exception.Message)
          }
          $nBk++
        }
        try {
          Copy-Item -LiteralPath $s -Destination $d -Force -ErrorAction Stop; $nAdd++
        } catch {
          # 单个文件失败不再让整轮 pull 回滚：记 notice 继续下一个（0.5.02 逐条容错）
          $why = [string]$_.Exception.Message
          Add-BundleApplySkip -Rel $rel -Target $e.LocalPath -Why $why
          Add-SyncNotice -Kind 'workspace-unavailable' -Path (Join-Path $e.LocalPath $rel) -Reason ('写入失败，已跳过：' + $why)
          Warn ('跳过（写入失败）：{0} —— {1}' -f $rel, $why)
          continue
        }
      }
    }
    # 本机多出的文件：默认不动只提示，加 -PruneWorkspace 才删
    $extra = [System.Collections.Generic.List[string]]::new()
    foreach ($lf in @(Get-TreeFiles -Root $e.LocalPath -Quiet)) {
      $rel = Get-RelPath $e.LocalPath $lf.FullName
      if ($rel -and -not $repoRels.ContainsKey($rel) -and -not (Test-WorkspaceIgnored $rel)) { $extra.Add([string]$lf.FullName) }
    }
    if ($extra.Count -gt 0) {
      if ($PruneWorkspace) {
        # 0.4.27：直接 Remove-Item，删前无任何备份（-PruneMnemon 有 mnemon-old，这里没有）。
        # 0.4.28：restore.pruneBackup 默认开 —— 删除前先拷进备份点，删错了能捞回来。
        $pruneBk = Test-SyncToggle $T 'restore.pruneBackup'
        foreach ($x in $extra) {
          if ($pruneBk) {
            $relx = Get-RelPath $e.LocalPath $x
            $bx = Join-Path (Join-Path $BackupDir ("pruned-workspace\" + $e.Slot)) $relx
            $bxd = Split-Path -Parent $bx
            try {
              if (-not (Test-Path -LiteralPath $bxd)) { New-Item -ItemType Directory -Path $bxd -Force | Out-Null }
              Copy-Item -LiteralPath $x -Destination $bx -Force
            } catch { Warn ('剪除前备份失败（继续删除）：' + $x + ' → ' + $_.Exception.Message) }
          }
          Remove-Item -LiteralPath $x -Force; $nDel++
        }
        if ($pruneBk) { Ok ('已剪除本机多余文件 {0} 个（删除前已备份到 {1}）' -f $nDel, (Join-Path $BackupDir 'pruned-workspace')) }
      } else {
        Warn ('工作区「{0}」本机另有 {1} 个仓库里没有的文件（未动，加 -PruneWorkspace 才删）：{2}' -f $e.Title, $extra.Count, (($extra | Select-Object -First 3) -join '、'))
      }
    }
    Ok ('已还原工作区「{0}」→ {1}（{2} 个文件，字节保真）' -f $e.Title, $e.LocalPath, $repoRels.Count)
  }

  # 0.5.6-test.3：按仓库 workspace/workspace-dirs.json 重建空目录（capture 侧登记的那批）。
  # 有文件的目录会被文件拷贝顺带建出来，这里只补「仓库里一个文件都没有」的目录，
  # 避免「结构搬过来了、空目录却全丢」。（开关 limits.emptyDirs，默认开；清单缺失就跳过）
  if (Test-SyncToggle $T 'limits.emptyDirs') {
    $dirsIdx = Join-Path $wsDir 'workspace-dirs.json'
    if (Test-Path -LiteralPath $dirsIdx) {
      $nDirsMade = 0
      try {
        $di = Get-Content -LiteralPath $dirsIdx -Raw -Encoding UTF8 | ConvertFrom-Json
        foreach ($slotProp in @($di.slots.PSObject.Properties)) {
          $slotName = [string]$slotProp.Name
          $tgtE = @($filesPlan | Where-Object { [string]$_.Slot -eq $slotName }) | Select-Object -First 1
          if (-not $tgtE) { continue }
          if (-not (Test-Path -LiteralPath $tgtE.LocalPath)) { continue }
          foreach ($relD in @($slotProp.Value)) {
            $relDs = ([string]$relD).Replace('/', $BS).TrimEnd($BS)
            if (-not $relDs) { continue }
            # 同 capture：拼探针文件名让最后一段按目录段判忽略
            if (Test-WorkspaceIgnored ($relDs + '/.dsh-sync-probe')) { continue }
            $fullD = Join-Path $tgtE.LocalPath $relDs
            if (-not (Test-Path -LiteralPath $fullD)) {
              try { New-Item -ItemType Directory -Path $fullD -Force | Out-Null; $nDirsMade++ } catch { }
            }
          }
        }
      } catch { Warn ('空目录清单读取失败（不影响文件还原）：' + $_.Exception.Message) }
      if ($nDirsMade -gt 0) { Ok ('已按清单补建空目录 {0} 个（目录结构不再丢）' -f $nDirsMade) }
    }
  }

  # 2) 登记表合并进本机 workspace.json（默认按 ID 合并，保留本机自建工作区）
  $registryDst = Join-Path $DshHome 'storages/workspace.json'
  $regObj = $null
  if (Test-Path -LiteralPath $registryDst) {
    Copy-Item -LiteralPath $registryDst -Destination (Join-Path $BackupDir 'workspace-registry-before.json') -Force
    try { $regObj = Read-WorkspaceRegistryFile $registryDst }
    catch {
      # 损坏不再让整轮 pull 失败：把坏文件留在原地旁证，按仓库登记表重建（会话都在 sessions\，不丢）
      $broken = $registryDst + '.broken-' + (Get-Date -Format 'yyyyMMdd-HHmmss')
      try { Move-Item -LiteralPath $registryDst -Destination $broken -Force } catch { }
      Warn ('本机 workspace.json 已损坏（{0}），已改名保留为 {1}，将按仓库登记表重建' -f $_.Exception.Message, $broken)
      Add-SyncNotice -Kind 'invalid-json' -Path $registryDst -Reason ('workspace.json 损坏，已备份并重建：' + $broken)
      $regObj = $null
    }
  }
  # 按本机结构决定怎么写：v2 只写 path，v3 只写 environments（绝不跨结构塞未知字段）
  $wsProfile = Get-WorkspaceStorageProfile $DshHome
  $wsSchema = $wsProfile.Schema
  if ($wsSchema -eq 0) {
    # 0.5.03：全新机器不再一律写 v2。写 v2 等于赌「v3 客户端启动时会自动迁移」——
    # 一旦某版本不再迁移，新机器就是「工作区条目在、路径读不出」（工作台红字 working-directory 不存在）。
    # 按客户端自身版本判定：4.x 起登记表是 v3，就直接建 v3 结构。
    $wsSchema = Get-DshClientRegistrySchema $AppRoot
    Say ('  =  本机没有 workspace.json，按客户端版本建 v{0} 登记表（{1}）' -f $wsSchema, $AppRoot)
  }
  $localTable = [ordered]@{}
  $localGlobal = [ordered]@{}
  $unitObj = $null
  if ($regObj) {
    if ($regObj.unit) { $unitObj = $regObj.unit }
    if ($regObj.global) {
      foreach ($p in $regObj.global.PSObject.Properties) { $localGlobal[$p.Name] = $p.Value }
    }
    if ($regObj.tables -and $regObj.tables.workspaces) {
      foreach ($p in $regObj.tables.workspaces.PSObject.Properties) {
        $e2 = [ordered]@{}
        foreach ($q in $p.Value.PSObject.Properties) { $e2[$q.Name] = $q.Value }
        $localTable[$p.Name] = $e2
      }
    }
  }
  if (-not $unitObj) { $unitObj = [ordered]@{ name = 'workspace'; version = [int]$wsSchema } }
  # 0.5.6：合并前本机隐藏状态的快照。污染保护与「本机为准」策略都要拿它回退，
  # 所以必须在任何合并动作之前抓一份（含各工作区条目里的 hidden 集合与已登记会话全集）。
  $origGlobalArch = @()
  if ($localGlobal.Contains('archivedSessionIds')) {
    $origGlobalArch = @($localGlobal['archivedSessionIds'] | ForEach-Object { [string]$_ } | Where-Object { $_ -ne '' })
  }
  $origEntryArch = @{}
  $origSidSet = @{}
  foreach ($kO in @($localTable.Keys)) {
    if ($localTable[$kO].Contains('archivedSessionIds')) {
      $origEntryArch[[string]$kO] = @($localTable[$kO]['archivedSessionIds'] | ForEach-Object { [string]$_ } | Where-Object { $_ -ne '' })
    }
    foreach ($sO in @($localTable[$kO]['sessionIds'])) { if ([string]$sO) { $origSidSet[[string]$sO] = $true } }
  }
  $origArchSet = @{}
  foreach ($sO in $origGlobalArch) { $origArchSet[$sO] = $true }
  foreach ($kO in @($origEntryArch.Keys)) { foreach ($sO in @($origEntryArch[$kO])) { $origArchSet[[string]$sO] = $true } }
  if ($ReplaceWorkspaceRegistry) {
    $localTable = [ordered]@{}
    $localGlobal = [ordered]@{}
  }
  # 记下「合并前本机登记表里已有的工作区 ID」。同一路径被两台机器各自建过工作区时，
  # 两边 ID 必然不同；这时要保留**当前机器在用的那个 ID**，否则本机的 defaultWorkspaceId
  # 会指向一个被丢掉的 ID，登记表校验不过、工作区列表和会话一起读不出来。
  $localIdSet = @{}
  foreach ($k in @($localTable.Keys)) { $localIdSet[[string]$k] = $true }
  # 全局归档/置顶会话（0.4.41 修复跨机隐藏不一致）：
  #   旧版取「仓库 + 本机」并集，导致隐藏能传到对端、但「取消隐藏」永远传不过去——
  #   A 机取消隐藏某会话并推送后，B 机拉取时本机旧值又被并回去，两台机器永远对不上。
  #   正确语义 = 仓库的隐藏集合为准 + 本机独有会话（仓库会话全集里根本不存在）的隐藏保留。
  #   这样：A 隐藏→B 隐藏；A 取消隐藏→B 取消隐藏；B 本机新建、仓库还没有的会话隐藏不丢。
  #   注意：$null 过 ForEach-Object 会变成 ""，这里统一滤掉，"" 不是合法会话 id。
  $gArchAll = @(); $gPinAll = @()
  if ($mf.global) {
    # 0.5.6：隐藏集合只有在开启跨机同步时才从仓库取；默认不取（见文件开头的策略说明）。
    if ($script:SyncHiddenState) {
      $gArchAll += @($mf.global.archivedSessionIds | ForEach-Object { [string]$_ } | Where-Object { $_ -ne '' })
    }
    $gPinAll  += @($mf.global.pinnedSessionIds   | ForEach-Object { [string]$_ } | Where-Object { $_ -ne '' })
  }
  # 仓库会话全集：仓库登记表里出现过的所有会话 id（含隐藏/置顶/普通）。
  # 判断某 id 是「本机独有」——它不在仓库全集里，才保留本机的隐藏/置顶状态。
  $repoSidUniverse = @{}
  foreach ($sidU in @($gArchAll + $gPinAll)) { if ($sidU) { $repoSidUniverse[[string]$sidU] = $true } }
  foreach ($eU in $plan) { foreach ($sidU in @($eU.SessionIds)) { if ($sidU) { $repoSidUniverse[[string]$sidU] = $true } } }
  if (-not $script:SyncHiddenState) {
    # 本机为准：仓库的隐藏集合一个字都不收，本机原值整份保留（后面还会补 mnemon/子代理那类自动隐藏）。
    $gArchAll = @($origGlobalArch)
    if ($origGlobalArch.Count -gt 0) { Say ('  =  隐藏/归档状态按本机为准（不同步）：保留本机 {0} 条' -f $origGlobalArch.Count) }
  }
  elseif ($localGlobal.Contains('archivedSessionIds')) {
    foreach ($sidU in @($localGlobal['archivedSessionIds'] | ForEach-Object { [string]$_ } | Where-Object { $_ -ne '' })) {
      if (-not $repoSidUniverse.ContainsKey($sidU)) { $gArchAll += $sidU }
    }
  }
  if ($localGlobal.Contains('pinnedSessionIds')) {
    foreach ($sidU in @($localGlobal['pinnedSessionIds'] | ForEach-Object { [string]$_ } | Where-Object { $_ -ne '' })) {
      if (-not $repoSidUniverse.ContainsKey($sidU)) { $gPinAll += $sidU }
    }
  }

  foreach ($e in $plan) {
    # 运行时字段取「仓库 + 本机」并集：既把 A 机历史会话带过来，也不丢 B 机自建会话
    $repoSess = @($e.SessionIds)
    # 补进按会话目录反推出来的 sid（登记表快照里没有的那些），让 DSH 把这些历史会话
    # 显式登记到本工作区；会话组未勾选同步时不补，尊重同步范围选择。
    if ($sidByWsDir.ContainsKey($e.Id) -and (Test-SyncItemEnabled $Scope 'conversations' $e.Id)) {
      $repoSess += @($sidByWsDir[$e.Id])
    }
    # 0.5.6：不开跨机同步时，仓库条目里的隐藏集合一律不采纳，本机条目原值优先（见下面 else 分支）。
    $repoArch = if ($script:SyncHiddenState) { @($e.ArchivedSessionIds) } else { @() }
    $repoPin  = @($e.PinnedSessionIds)
    # 仓库该工作区的会话全集（合并本机之前）：用来判断某会话是否「本机独有」。
    $repoWsSidSet = @{}
    foreach ($sidW in @($e.SessionIds + $e.ArchivedSessionIds + $e.PinnedSessionIds)) { if ($sidW) { $repoWsSidSet[[string]$sidW] = $true } }
    $created = $e.CreatedAt; $updated = $e.UpdatedAt
    if ($localTable.Contains($e.Id)) {
      $prev = $localTable[$e.Id]
      foreach ($k in @('sessionIds','archivedSessionIds','pinnedSessionIds')) {
        if ($prev.Contains($k)) {
          if ($k -eq 'sessionIds') {
            # 会话 id 仍取并集：既带 A 机历史会话，也不丢 B 机自建会话（会话是增量数据）。
            $repoSess += @($prev[$k] | ForEach-Object { [string]$_ } | Where-Object { $_ -ne '' })
          } else {
            # 0.4.41：隐藏/置顶是「状态」不是「增量」，取消隐藏必须能跨机传播。
            # 只保留本机独有会话（仓库该工作区会话全集里不存在）的隐藏/置顶；
            # 仓库里出现过的会话，隐藏状态一律以仓库为准。
            foreach ($sidW in @($prev[$k] | ForEach-Object { [string]$_ } | Where-Object { $_ -ne '' })) {
              if (-not $script:SyncHiddenState) {
                # 本机为准：条目里的隐藏集合整份保留，不受仓库影响。
                if ($k -eq 'archivedSessionIds') { $repoArch += $sidW } else { $repoPin += $sidW }
              }
              elseif (-not $repoWsSidSet.ContainsKey($sidW)) {
                if ($k -eq 'archivedSessionIds') { $repoArch += $sidW } else { $repoPin += $sidW }
              }
            }
          }
        }
      }
      if ($prev.Contains('createdAt')) { $created = [string]$prev['createdAt'] }
      if ($prev.Contains('updatedAt')) { $updated = [string]$prev['updatedAt'] }
    }
    $entry = [ordered]@{}
    # 已有条目先整份复制：v3 的 defaultEnvironmentId 和其它未知字段必须原样带过去
    if ($localTable.Contains($e.Id)) {
      $prevAll = $localTable[$e.Id]
      foreach ($kA in @($prevAll.Keys)) { $entry[$kA] = $prevAll[$kA] }
    }
    $entry['title']              = $e.Title
    $entry['sessionIds']         = @($repoSess | Where-Object { $_ -ne '' } | Sort-Object -Unique)
    $entry['archivedSessionIds'] = @($repoArch | Where-Object { $_ -ne '' } | Sort-Object -Unique)
    $entry['pinnedSessionIds']   = @($repoPin  | Where-Object { $_ -ne '' } | Sort-Object -Unique)
    $entry['createdAt']          = $created
    $entry['updatedAt']          = $updated
    # v2 才写 path；v3 的路径在 tables.environments 里，由下面的 Set-WorkspacePathInTables 统一写
    if ($wsSchema -eq 2) { $entry['path'] = $e.LocalPath }
    $localTable[$e.Id] = $entry
  }
  # 同一路径只能登记一个工作区：DSH 启动时会校验 duplicate paths，一张表里出现重复即
  # 整张登记表打不开（表现为左侧工作区列表全空、会话列表也一起读不出来）。
  # 换机时本机自建的 default-workspace 与仓库里同名工作区 ID 不同，按 ID 合并必然撞车，
  # 所以这里按 path 收敛成一条，其余条目的会话并入保留者。
  $pathGroups = [ordered]@{}
  foreach ($id in @($localTable.Keys)) {
    $p = [string](& $entryPathOf $id)
    if (-not $p) { continue }
    $key = $p.Replace('/', '\').TrimEnd('\').ToLowerInvariant()
    if (-not $pathGroups.Contains($key)) { $pathGroups[$key] = @() }
    $pathGroups[$key] += $id
  }
  $mfIdSet = @{}
  foreach ($e in $plan) { $mfIdSet[$e.Id] = $true }
  $dropped = @{}
  foreach ($key in @($pathGroups.Keys)) {
    $group = @($pathGroups[$key])
    if ($group.Count -le 1) { continue }
    # 保留哪一个：优先**本机原有的 ID**（当前机器在用的那个，defaultWorkspaceId 指向它），
    # 本机没有这个路径时才用仓库的 ID，最后退到会话最多的那个。
    # 早先版本反着来（优先仓库 ID），换机 pull 后本机 ID 被丢掉，defaultWorkspaceId 随之悬空。
    $keeper = @($group | Where-Object { $localIdSet.ContainsKey($_) }) | Select-Object -First 1
    if (-not $keeper) {
      $keeper = @($group | Where-Object { $mfIdSet.ContainsKey($_) }) | Select-Object -First 1
    }
    if (-not $keeper) {
      $keeper = @($group | Sort-Object -Property @{ Expression = { @($localTable[$_]['sessionIds']).Count } } -Descending) | Select-Object -First 1
    }
    foreach ($other in @($group | Where-Object { $_ -ne $keeper })) {
      $localTable[$keeper]['sessionIds']         = @(@($localTable[$keeper]['sessionIds'])         + @($localTable[$other]['sessionIds'])         | Where-Object { $_ -ne '' } | Sort-Object -Unique)
      $localTable[$keeper]['archivedSessionIds'] = @(@($localTable[$keeper]['archivedSessionIds']) + @($localTable[$other]['archivedSessionIds']) | Where-Object { $_ -ne '' } | Sort-Object -Unique)
      $localTable[$keeper]['pinnedSessionIds']   = @(@($localTable[$keeper]['pinnedSessionIds'])   + @($localTable[$other]['pinnedSessionIds'])   | Where-Object { $_ -ne '' } | Sort-Object -Unique)
      Warn ('同一路径撞了两个工作区，已合并为一条：{0}（ID {1} 的会话并入 ID {2}）' -f (& $entryPathOf $keeper), $other, $keeper)
      $dropped[$other] = $true
      $localTable.Remove($other)
    }
  }
  # 默认工作区跨机收敛（0.4.22）：老仓库快照里 default-workspace 条目可能带着
  # 已废弃的 {{ROOT:userHome}} 展开产物（如 C:\Users\<user>\Documents\...），而本机
  # Documents 重定向后默认工作区实际在别处（如 D:\Backup\Documents\...）。两条 path
  # 不同 → 上面的同路径收敛认不出来 → 本机出现两个「default-workspace」，其中一条
  # 指向本机不存在的目录（幽灵条目，会话落点也缺失）。这里按 slot/title=default-workspace
  # 语义收敛：仓库条目并入本机已有的默认工作区条目后丢弃；本机没有任何
  # default-workspace 条目时保留仓库条目（首次迁移场景）。
  $isDefaultWsPath = {
    param($p)
    if (-not $p) { return $false }
    $leaf = ($p -replace '/', '\').TrimEnd('\') -split '\\' | Select-Object -Last 1
    return ([string]$leaf -ieq 'default-workspace')
  }
  $repoDefaultIds = @()
  foreach ($e in $plan) {
    if (([string]$e.Slot -ieq 'default-workspace') -or ([string]$e.Title -ieq 'default-workspace')) { $repoDefaultIds += $e.Id }
  }
  $localDefaultCands = @()
  foreach ($id in @($localTable.Keys)) {
    if ($localIdSet.ContainsKey([string]$id) -and (& $isDefaultWsPath ([string](& $entryPathOf $id))) -and -not $mfIdSet.ContainsKey([string]$id)) {
      $localDefaultCands += [string]$id
    }
  }
  foreach ($rid in $repoDefaultIds) {
    if (-not $localTable.Contains($rid)) { continue }
    $target = @($localDefaultCands | Where-Object { $_ -ne $rid }) | Select-Object -First 1
    if (-not $target) { continue }   # 本机没有自己的默认工作区 → 保留仓库条目（首次迁移）
    $localTable[$target]['sessionIds']         = @(@($localTable[$target]['sessionIds'])         + @($localTable[$rid]['sessionIds'])         | Where-Object { $_ -ne '' } | Sort-Object -Unique)
    $localTable[$target]['archivedSessionIds'] = @(@($localTable[$target]['archivedSessionIds']) + @($localTable[$rid]['archivedSessionIds']) | Where-Object { $_ -ne '' } | Sort-Object -Unique)
    $localTable[$target]['pinnedSessionIds']   = @(@($localTable[$target]['pinnedSessionIds'])   + @($localTable[$rid]['pinnedSessionIds'])   | Where-Object { $_ -ne '' } | Sort-Object -Unique)
    Warn ('默认工作区跨机收敛：仓库条目 {0}（path {1}，本机不存在）已并入本机默认工作区 {2}（path {3}），丢弃仓库条目' -f $rid, (& $entryPathOf $rid), $target, (& $entryPathOf $target))
    $dropped[$rid] = $true
    $localTable.Remove($rid)
  }
  $ids = @($localTable.Keys | ForEach-Object { [string]$_ } | Where-Object { -not $dropped.ContainsKey($_) })
  $mfDefault = if ($mf.global) { [string]$mf.global.defaultWorkspaceId } else { '' }
  $localDefault = if ($localGlobal.Contains('defaultWorkspaceId')) { [string]$localGlobal['defaultWorkspaceId'] } else { '' }
  # defaultWorkspaceId 一律以「当前机器」为准：本机原来那个只要还在表里就原样保留；
  # 只有在它已经不存在（被合并掉/首次迁移）时才退到仓库值，再不行取第一条。
  # 悬空的 defaultWorkspaceId 会让 DSH 的登记表校验失败，症状是工作区列表空、会话全读不出。
  if (-not ($localDefault -and ($ids -contains $localDefault))) {
    if ($mfDefault -and ($ids -contains $mfDefault)) { $localGlobal['defaultWorkspaceId'] = $mfDefault }
    elseif ($ids.Count -gt 0) { $localGlobal['defaultWorkspaceId'] = $ids[0] }
    else { $localGlobal['defaultWorkspaceId'] = '' }
  }
  elseif (-not $localGlobal.Contains('defaultWorkspaceId')) { $localGlobal['defaultWorkspaceId'] = $localDefault }
  # 默认工作区的会话 id 并入「本机」默认工作区条目：普通工作区靠上面 sidByWsDir 反推补进 sessionIds，
  # 默认工作区是稳定名 --default-workspace-- 不那条路，这里用仓库会话目录反推出来的 $defaultSids 补。
  # DSH 归属权威就是 sessionIds，不补的话 cwd 和目录名对了、会话也不会挂到默认工作区下。
  $dwId = [string]$localGlobal['defaultWorkspaceId']
  if ($defaultSids.Count -gt 0 -and $dwId -and $localTable.Contains($dwId)) {
    $localTable[$dwId]['sessionIds'] = @(@($localTable[$dwId]['sessionIds']) + $defaultSids | Where-Object { $_ -ne '' } | Sort-Object -Unique)
  }
  # 跨机隐藏对齐（0.4.23）：Mnemon 后台会话（id 前缀 mnemon-*）与子代理会话（纯 uuid id，无 session- 前缀）
  # 会被登记进各机 workspace.json 并随同步带到对端。DSH UI 对 origin=subagent / blank 会话有视图级折叠，
  # 但同步来的会话不在折叠边界时（如 mnemon-task-v1-* 带 turn/start、同步日志里的首条用户消息让 blank=false），
  # 对端工作台就会列出「MnemonSkills 会话」和「未命名会话」。这两类会话都应同步保留（会话体不删），
  # 但确定性不显示：把它们的 id 并进 global.archivedSessionIds（DSH 原生隐藏通道，列表/搜索/打开全链路拦截）。
  # 判定只看 id 形态、不解会话头：A 机 401 个磁盘会话样本中主会话恒为 session- 前缀，
  # mnemon-* 与纯 uuid（不带 session- 前缀）即两类后台会话，无例外。
  $allSids = @()
  foreach ($e2 in $plan) { $allSids += @($e2.SessionIds) }
  foreach ($k2 in @($sidByWsDir.Keys)) { $allSids += @($sidByWsDir[$k2]) }
  $allSids += $defaultSids
  foreach ($id2 in @($localTable.Keys)) { $allSids += @($localTable[$id2]['sessionIds']) }
  $autoHide = @($allSids | ForEach-Object { [string]$_ } | Where-Object { $_ -ne '' -and $_ -notlike 'session-*' })
  if ($autoHide.Count -gt 0) {
    $gArchAll += $autoHide
    Ok ('跨机隐藏对齐：{0} 个 Mnemon/子代理会话已标记隐藏（同步保留、工作台不显示）' -f @($autoHide | Sort-Object -Unique).Count)
  }
  # ---------- 0.5.6 隐藏集合收口：孤儿清理 + 污染保护 ----------
  # 登记会话全集：合并完成后，真正会出现在某个工作区下的会话 id。
  $regSidSet = @{}
  foreach ($idG in @($localTable.Keys)) {
    foreach ($sG in @($localTable[$idG]['sessionIds'])) { if ([string]$sG) { $regSidSet[[string]$sG] = $true } }
  }
  $gArchClean = @($gArchAll | ForEach-Object { [string]$_ } | Where-Object { $_ -ne '' } | Sort-Object -Unique)
  # 孤儿：隐藏集合里有、但没有任何工作区登记它的 id。这类 id 只让「已归档」数量越堆越离谱，
  # 且永远不会在列表里体现出来；默认清掉（workspace.pruneOrphanHidden 可关）。
  $orphanHidden = @($gArchClean | Where-Object { -not $regSidSet.ContainsKey($_) })
  if ($script:PruneOrphanHidden -and $orphanHidden.Count -gt 0) {
    $gArchClean = @($gArchClean | Where-Object { $regSidSet.ContainsKey($_) })
    Ok ('隐藏集合清理：{0} 个未登记在任何工作区的孤儿会话 id 已丢弃（不会影响可见会话）' -f $orphanHidden.Count)
  }
  # 污染保护（只在开启跨机同步时才有意义）：仓库隐藏集合若会把本机登记会话的大片刷成隐藏，
  # 说明这是对端灌进来的历史集合，不是用户刚做的隐藏操作 —— 整批回退到本机原值并告警。
  if ($script:SyncHiddenState -and $regSidSet.Count -gt 0) {
    $gArchSet = @{}
    foreach ($sG in $gArchClean) { $gArchSet[$sG] = $true }
    $hiddenNow = @($regSidSet.Keys | Where-Object { $gArchSet.ContainsKey($_) }).Count
    $hiddenBase = @($origSidSet.Keys | Where-Object { $origArchSet.ContainsKey($_) }).Count
    $ratioNow = $hiddenNow / [double]$regSidSet.Count
    $ratioBase = if ($origSidSet.Count -gt 0) { $hiddenBase / [double]$origSidSet.Count } else { 0 }
    $thr = $script:HiddenFloodPercent / 100.0
    if ($ratioNow -ge $thr -and $ratioNow -gt ($ratioBase + 0.10)) {
      $gArchClean = @(@($origGlobalArch) + @($autoHide) | ForEach-Object { [string]$_ } | Where-Object { $_ -ne '' } | Sort-Object -Unique)
      Warn ('隐藏状态污染保护已触发：仓库隐藏集合会把本机 {0}/{1} 个登记会话（{2:P0}）刷成隐藏，本机原为 {3:P0}；本轮已整批不接收仓库隐藏集合（阈值 {4}%，workspace.hiddenFloodPercent 可调）' -f $hiddenNow, $regSidSet.Count, $ratioNow, $ratioBase, $script:HiddenFloodPercent)
      Add-SyncNotice -Kind 'hidden-flood' -Path $registryDst -Reason ('仓库隐藏集合会隐藏 {0}/{1} 个登记会话，已按本机为准跳过' -f $hiddenNow, $regSidSet.Count)
    }
  }
  $localGlobal['initialized'] = $true
  $localGlobal['workspaceIds'] = $ids
  $localGlobal['archivedSessionIds'] = @($gArchClean | Sort-Object -Unique)
  $localGlobal['pinnedSessionIds']   = @($gPinAll  | Sort-Object -Unique)
  # 组装 tables：未知表原样保留；路径按本机结构写原生字段
  $tablesOut = [ordered]@{}
  if ($regObj -and $regObj.tables) {
    foreach ($p in $regObj.tables.PSObject.Properties) {
      if ($p.Name -eq 'workspaces' -or $p.Name -eq 'environments') { continue }
      $tablesOut[$p.Name] = $p.Value
    }
  }
  if ($wsSchema -eq 3) {
    # environments 逐条复制（保 resources 之外字段），路径由 Set-WorkspacePathInTables 改
    $envOut = [ordered]@{}
    if ($regObj -and $regObj.tables -and $regObj.tables.environments) {
      foreach ($p in $regObj.tables.environments.PSObject.Properties) {
        $recE = [ordered]@{}
        foreach ($q in $p.Value.PSObject.Properties) {
          if ($q.Name -eq 'resources') {
            $arrE = @()
            foreach ($r in @($q.Value)) {
              $rrE = [ordered]@{}
              foreach ($y in $r.PSObject.Properties) { $rrE[$y.Name] = $y.Value }
              $arrE += $rrE
            }
            $recE['resources'] = $arrE
          } else { $recE[$q.Name] = $q.Value }
        }
        $envOut[$p.Name] = $recE
      }
    }
    $tablesOut['environments'] = $envOut
  }
  $tablesOut['workspaces'] = $localTable
  foreach ($idP in @($localTable.Keys)) {
    $pP = ''
    if ($planPathById.ContainsKey([string]$idP)) { $pP = [string]$planPathById[[string]$idP] }
    elseif ($localPathById.ContainsKey([string]$idP)) { $pP = [string]$localPathById[[string]$idP] }
    if (-not $pP) { continue }
    [void](Set-WorkspacePathInTables $tablesOut $idP $pP $wsSchema)
  }
  $newReg = [ordered]@{}
  $newReg['unit'] = $unitObj
  $newReg['global'] = $localGlobal
  $newReg['tables'] = $tablesOut
  $regText = (($newReg | ConvertTo-Json -Depth 20) -replace "`r`n", "`n") + "`n"
  $regParent = Split-Path -Parent $registryDst
  if (-not (Test-Path -LiteralPath $regParent)) { New-Item -ItemType Directory -Path $regParent -Force | Out-Null }
  # 原子写：断电/被杀时最多留下 .tmp-sync，不会写出半截登记表
  Write-TextAtomic $registryDst $regText
  Ok ('工作区登记表已写入（结构 v{0}）：{1}' -f $wsSchema, $registryDst)
  Ok ('工作区登记表已' + $(if ($ReplaceWorkspaceRegistry) { '整份覆盖' } else { '按 ID 合并' }) + " → $registryDst（$($plan.Count) 个工作区）")

  # 0.4.57：可选对齐 session-manager 工作区归档通道（sessions.smArchiveAlign，默认关）。
  # 开启后把每个工作区下的后台会话（非 session- 前缀：mnemon-*/纯 uuid）聚合写入
  # dsh-session-manager\workspace-archives.v1.json，session-manager 增强侧边栏据此整区隐藏。
  # 注意：session-manager 的工作区归档语义是「整个工作区从增强侧边栏消失」（可在其面板恢复），粒度较粗，
  # 故默认关闭；普通会话级隐藏仍由上面的 global.archivedSessionIds（DSH 原生通道）负责。
  if (Test-SyncToggle $T 'sessions.smArchiveAlign') {
    try {
      $smArchPath = Join-Path $DshHome 'dsh-session-manager\workspace-archives.v1.json'
      $smArchDir = Split-Path -Parent $smArchPath
      if (-not (Test-Path -LiteralPath $smArchDir)) { New-Item -ItemType Directory -Path $smArchDir -Force | Out-Null }
      $smState = [ordered]@{ version = 1; workspaces = [ordered]@{} }
      if (Test-Path -LiteralPath $smArchPath) {
        $smExisting = Get-Content -LiteralPath $smArchPath -Raw -Encoding UTF8 | ConvertFrom-Json
        if ($smExisting -and $smExisting.workspaces) {
          foreach ($p in $smExisting.workspaces.PSObject.Properties) { $smState.workspaces[$p.Name] = $p.Value }
        }
      }
      $smStamp = [DateTimeOffset]::UtcNow.ToUnixTimeSeconds()
      $smChanged = 0
      foreach ($wsId in @($localTable.Keys)) {
        $wsEntry = $localTable[$wsId]
        if (-not $wsEntry) { continue }
        $bgSids = @($wsEntry.sessionIds | ForEach-Object { [string]$_ } | Where-Object { $_ -ne '' -and $_ -notlike 'session-*' } | Sort-Object -Unique)
        if ($bgSids.Count -eq 0) { continue }
        $existingSids = @()
        $existingRec = $smState.workspaces[$wsId]
        if ($existingRec -and $existingRec.sessionIds) { $existingSids = @($existingRec.sessionIds | ForEach-Object { [string]$_ }) }
        $mergedSids = @($existingSids + $bgSids | Sort-Object -Unique)
        $smState.workspaces[$wsId] = [ordered]@{
          workspaceId = [string]$wsId
          archived    = $true
          archivedAt  = $smStamp
          sessionIds  = $mergedSids
          pending     = @()
        }
        $smChanged++
      }
      if ($smChanged -gt 0) {
        $smJson = (($smState | ConvertTo-Json -Depth 10) -replace "`r`n", "`n")
        [IO.File]::WriteAllText($smArchPath, ($smJson + "`n"), (New-Object Text.UTF8Encoding($false)))
        Ok ("已按 sessions.smArchiveAlign 对齐 {0} 个工作区到 session-manager 归档（增强侧边栏将整区隐藏，可在 session-manager 面板恢复）" -f $smChanged)
      } else {
        Say '  =  sessions.smArchiveAlign 开启，但没有需要对齐的后台会话'
      }
    } catch {
      Warn ("session-manager 归档对齐失败（不影响主同步）：" + $_.Exception.Message)
    }
  }

  # 登记了工作区、但仓库里没有它的资料目录时（例如「Gitee同步」这种空工作区），
  # 目录本身不会被上面那段铺出来。登记表里却写了这个路径，DSH 打开工作区就会指向一个不存在的目录
  # （表现为工作区点不开/新建会话报错）。所以这里按刚写出的登记表把缺的目录补出来。
  # 读文件而不是读内存里的 $localTable：那份还是占位符形态，直接 New-Item 会报 "path's format is not supported"。
  $written = Get-Content -LiteralPath $registryDst -Raw -Encoding UTF8 | ConvertFrom-Json
  $writtenPaths = Get-WorkspacePathMap $written
  foreach ($wId in @($writtenPaths.Keys)) {
    $wp = [string]$writtenPaths[$wId]
    if (-not $wp) { continue }
    if (-not (Test-Path -LiteralPath $wp)) {
      try { New-Item -ItemType Directory -Path $wp -Force -ErrorAction Stop | Out-Null; Ok ('已补建空工作区目录：{0}' -f $wp) }
      catch { Warn ('补建空工作区目录失败（不影响登记表）：{0}（{1}）' -f $wp, $_.Exception.Message) }
    }
  }

  Ok ('工作区全量还原：{0} 个工作区，写入/更新 {1} 个文件、备份 {2} 个、删除 {3} 个' -f $filesPlan.Count, $nAdd, $nBk, $nDel)
}

# ---------- 对话/会话数据还原：常量与函数 ----------
# sessions\ 一级目录名 = Get-SessionDirName(工作区绝对路径)。编码不可逆，所以 capture
# 在 conversations\session-index.json 里记了「目录名 ↔ 工作区 ID」；apply 按本机
# -AppRoot / -WorkspaceHome 展开后的路径重新编码目录名，B 机才能认出这些会话。
# 与另一文件同名函数保持一致，修改需同步
function Get-SessionDirName([string]$path) {
  $sb = New-Object System.Text.StringBuilder
  [void]$sb.Append('--')
  foreach ($ch in $path.ToCharArray()) {
    $c = [int][char]$ch
    if ($c -eq 58) { continue }                                        # ':' 丢弃
    if ($c -eq 92 -or $c -eq 47) { [void]$sb.Append('-'); continue }    # \ / → -
    if ($c -lt 128) { [void]$sb.Append($ch) }
    else { [void]$sb.Append(('~{0:X4}' -f $c)) }                        # 非 ASCII → ~XXXX（连续 CJK 共享 ~ 串联）
  }
  [void]$sb.Append('--')
  return $sb.ToString()
}

function Sync-ConversationApply {
  $convDir = Join-Path $RepoRoot 'conversations'
  # 0.4.80: 优先从 bundle 还原会话归一化目录；0.4.106: 16 个稳定分片 shard-00..shard-15，
  #   兼容旧 conversations:main 包（老仓库尚未迁移时仍可解）。后续目录重映射 / cwd 改写 /
  #   seq 护栏 / billion-context 导入逻辑全部不变；逐文件副本仍在，解包失败时照旧逐文件还原。
  if (Test-BundleEnabled $T) {
    try {
      $cbFiles = 0; $cbBad = 0; $cbPkgs = 0; $cbSlots = 0
      foreach ($slotName in @('main') + @(0..15 | ForEach-Object { 'shard-{0:d2}' -f $_ })) {
        $cbRes = Expand-BundlePartition $RepoRoot 'conversations' $slotName $convDir $T
        if ($null -eq $cbRes) { continue }
        $cbSlots++
        $cbFiles += [int]$cbRes.Files
        $cbBad += [int]$cbRes.Bad
        $cbPkgs += [int]$cbRes.Packages
      }
      if ($cbBad -gt 0) {
        # 0.4.80: 校验失败的包不再静默跳过——明确告警，提示重新推送。
        # 双写策略下逐文件副本仍在，坏包被跳过后 apply 照旧从逐文件副本还原，不会丢会话。
        Warn ('会话数据 bundle 有 {0}/{1} 个包校验失败，已跳过这些包并由逐文件副本兜底；建议重新推送 conversations 分片' -f $cbBad, $cbPkgs)
      }
      if ($cbSlots -gt 0 -and $cbFiles -gt 0 -and $cbBad -eq 0) {
        Ok ('会话数据 bundle 解包：{0} 个分片 / {1} 个包 / {2} 个文件 → {3}' -f $cbSlots, $cbPkgs, $cbFiles, $convDir)
      }
    } catch {
      Warn ('会话数据 bundle 解包失败，回退逐文件还原：' + $_.Exception.Message)
    }
  }
  $indexPath = Join-Path $convDir 'session-index.json'
  if (-not (Test-Path -LiteralPath $convDir)) {
    Warn ('仓库里没有 {0}，跳过会话还原' -f $convDir)
    return
  }

  # 1) 读工作区登记表，建 workspaceId → 本机绝对路径（占位符展开后）映射
  $appRootFwd = $AppRoot.Replace($BS,'/').TrimEnd('/')
  $wsHomeFwd  = $WorkspaceHome.Replace($BS,'/').TrimEnd('/')
  $idToLocal = @{}
  $mfPath = Join-Path $RepoRoot 'workspace\workspace-registry.json'
  if (Test-Path -LiteralPath $mfPath) {
    $mf = Get-Content -LiteralPath $mfPath -Raw -Encoding UTF8 | ConvertFrom-Json
    foreach ($w in @($mf.workspaces)) {
      $p = ([string]$w.path).Replace($BS,'/')
      $p = $p.Replace($AppRootToken, $appRootFwd).Replace($WorkspaceHomeToken, $wsHomeFwd)
      $idToLocal[[string]$w.id] = $p.TrimEnd('/').Replace('/', $BS)
    }
  }

  # 1b) 本机默认工作区路径：从「本机」workspace.json 的 global.defaultWorkspaceId 反查。
  #     绝不用仓库 registry 里那台机器的 default ID——各机默认工作区 ID 不同；但「本机这一个」
  #     由本机登记表唯一确定。默认工作区会话在仓库里是稳定名 --default-workspace--，
  #     还原时按这里的本机路径重编码目录名 + 改写会话头 cwd，B 机才能认出。
  $localDefaultWsPath = ''
  $localWsReg = Join-Path $DshHome 'storages\workspace.json'
  if (Test-Path -LiteralPath $localWsReg) {
    try {
      $lreg = Read-WorkspaceRegistryFile $localWsReg
      $ldefId = if ($lreg.global) { [string]$lreg.global.defaultWorkspaceId } else { '' }
      if ($ldefId -and $lreg.tables -and $lreg.tables.workspaces) {
        # v3 没有 path 字段，必须走 registry 感知的取路径，否则这里恒空 → 默认工作区会话
        # 没法按本机路径重编码目录名，B 机认不出 --default-workspace-- 那段。
        $localDefaultWsPath = [string](Get-WorkspacePathFromRegistry $lreg $ldefId)
      }
    } catch { }
  }
  if (-not $localDefaultWsPath -and $WorkspaceHome) {
    # 兜底：默认工作区路径固定就是 <WorkspaceHome>\default-workspace
    $localDefaultWsPath = Join-Path $WorkspaceHome 'default-workspace'
  }

  # 2) 目录名重映射：A 机目录名 → B 机目录名；同时记下 B 机这条目录应对应的 cwd
  #    （会话文件 header 里的 cwd 必须与目录名编码一致，否则 DSH 判 corrupt）
  $dirMap = @{}
  $cwdMap = @{}
  $skipConvDirs = @{}   # 被“同步内容”取消勾选的工作区会话目录（不铺回本机）
  $imLocal = Join-Path $DshHome 'im'
  # 0.4.56 sessions.applyCanonicalOnly（默认关）：开启后跳过无法重定位到本机注册工作区的孤儿 segment
  $applyCanonicalOnly = $false
  try { $applyCanonicalOnly = [bool](Test-SyncToggle (Get-SyncToggles $DshHome) 'sessions.applyCanonicalOnly') } catch { $applyCanonicalOnly = $false }
  # 0.5.03 sessions.syncOrphanDirs（默认 false）：仓库里那些「源机路径式」的透传目录（--G-_xxx--）在本机
  # 永远认不出，默认不铺回；要恢复旧行为（照旧铺）把它打开即可。
  $syncOrphanDirs = $false
  try { $syncOrphanDirs = [bool](Test-SyncToggle (Get-SyncToggles $DshHome) 'sessions.syncOrphanDirs') } catch { $syncOrphanDirs = $false }
  if (Test-Path -LiteralPath $indexPath) {
    $idx = Get-Content -LiteralPath $indexPath -Raw -Encoding UTF8 | ConvertFrom-Json
    foreach ($e in @($idx.entries)) {
      $oldDir = [string]$e.dir
      if ($e.workspaceId -and -not (Test-SyncItemEnabled $Scope 'conversations' ([string]$e.workspaceId))) {
        $skipConvDirs[$oldDir] = $true
        Warn ('跳过（未勾选同步）该工作区的会话：{0}' -f $oldDir)
        continue
      }
      if ($e.workspaceId -and $idToLocal.ContainsKey([string]$e.workspaceId)) {
        $localPath = $idToLocal[[string]$e.workspaceId]
        $newDir = Get-SessionDirName $localPath
        $dirMap[$oldDir] = $newDir
        $cwdMap[$newDir] = $localPath
      } elseif ($e.special -eq 'im') {
        $newDir = Get-SessionDirName $imLocal
        $dirMap[$oldDir] = $newDir
        $cwdMap[$newDir] = $imLocal
      } elseif ($e.special -eq 'default') {
        # 默认工作区：按本机路径重编码目录名，会话头 cwd 也指本机默认工作区
        if ($localDefaultWsPath) {
          $newDir = Get-SessionDirName $localDefaultWsPath
          $dirMap[$oldDir] = $newDir
          $cwdMap[$newDir] = $localDefaultWsPath
        } else {
          $dirMap[$oldDir] = $oldDir
          Warn ('默认工作区会话 {0} 找不到本机落点，请先在 DSH 里打开一次默认工作区再拉取' -f $oldDir)
        }
      } else {
        $dirMap[$oldDir] = $oldDir   # passthrough / 对应不到的工作区，原名保留
        Warn ('会话目录 {0} 对应不到本机工作区，目录名与文件头 cwd 都无法重算，DSH 可能把它判为损坏：请在本机重新打开该工作区后再同步' -f $oldDir)
      }
    }
  }
  # 2b) 兜底：仓库里出现 --ws-<工作区ID>-- 但 session-index.json 没记（索引缺失/被清）时，直接按 ID 映射
  $repoSessions = Join-Path $convDir 'sessions'
  if (Test-Path -LiteralPath $repoSessions) {
    foreach ($d in @(Get-ChildItem -LiteralPath $repoSessions -Directory -Force)) {
      if ($dirMap.ContainsKey($d.Name)) { continue }
      # 默认工作区稳定名（session-index 缺失时兜底）
      if ($d.Name -eq '--default-workspace--') {
        if ($localDefaultWsPath) {
          $newDir = Get-SessionDirName $localDefaultWsPath
          $dirMap[$d.Name] = $newDir
          $cwdMap[$newDir] = $localDefaultWsPath
        }
        continue
      }
      if ($d.Name -match '^--ws-(?<id>.+)--$') {
        $id = $Matches['id']
        $hit = $null
        foreach ($k in @($idToLocal.Keys)) {
          $safeId = ($k -replace '[^A-Za-z0-9_.-]', '_')
          if ($safeId -eq $id) { $hit = $k; break }
        }
        if ($hit) {
          if (-not (Test-SyncItemEnabled $Scope 'conversations' $hit)) {
            $skipConvDirs[$d.Name] = $true
            Warn ('跳过（未勾选同步）该工作区的会话：{0}' -f $d.Name)
            continue
          }
          $localPath = $idToLocal[$hit]
          $newDir = Get-SessionDirName $localPath
          $dirMap[$d.Name] = $newDir
          $cwdMap[$newDir] = $localPath
        }
      }
    }
  }

  # 3) 四块数据字节还原（覆盖前备份同名文件；sessions 一级目录按 dirMap 改名）
  #    前置校验：会话文件头部的 cwd 必须展开成本机路径，否则 DSH 判 corrupt，整层会话
  #    都不登记（症状：工作区还在、会话一个都看不到）。这一步只能靠 Node 解 zstd。
  #    找不到 Node / 缺 helper 时**宁可不铺**：铺进去的是 {{APP_ROOT}} 占位符文件，比不铺更糟。
  $cwdHelper = Join-Path $PSScriptRoot 'tools\fix-session-cwd.mjs'
  if (-not (Test-Path -LiteralPath $cwdHelper)) { $cwdHelper = Join-Path $RepoRoot 'tools\fix-session-cwd.mjs' }
  $nodeRunner = Get-HostNodeRunner $AppRoot
  # projcache 也要按「本机的工作区落点」对齐：它的文件名是 sessionId，
  # 登记表里每个工作区带着 sessionIds，所以能直接反查到本机路径。
  # 不换的话 B 机打开这些会话时 cwd 仍指 A 机目录，历史对话回不到正确工作区。
  $projMap = @{}
  if ($mf -and (Test-Path -LiteralPath (Join-Path $DshHome 'storages\session_projcache\sessions'))) {
    foreach ($w in @($mf.workspaces)) {
      $wid = [string]$w.id
      if (-not $idToLocal.ContainsKey($wid)) { continue }
      $lid = $idToLocal[$wid]
      foreach ($sid in @($w.sessionIds)) { if ($sid) { $projMap[[string]$sid] = $lid } }
    }
  }
  # 登记表 sessionIds 可能滞后（会话是后来新建的、capture 只抄了当时的快照），
  # 仅靠它会漏掉大量 projcache → 那些会话 cwd 仍指 A 机目录，点开历史会话跑偏。
  # 兜底：直接按仓库 conversations\sessions 的 --ws-<工作区ID>--\<sessionId>\ 目录反推，
  # sessionId 就是子目录名，工作区落点沿用 2b) 的 safeId 匹配。
  if (Test-Path -LiteralPath $repoSessions) {
    foreach ($wd in @(Get-ChildItem -LiteralPath $repoSessions -Directory -Force)) {
      if ($wd.Name -notmatch '^--ws-(?<id>.+)--$') { continue }
      $wid = $Matches['id']
      $hit = $null
      foreach ($k in @($idToLocal.Keys)) {
        $safeId = ($k -replace '[^A-Za-z0-9_.-]', '_')
        if ($safeId -eq $wid) { $hit = $k; break }
      }
      if (-not $hit) { continue }
      if (-not (Test-SyncItemEnabled $Scope 'conversations' $hit)) { continue }
      $lid = $idToLocal[$hit]
      foreach ($sd in @(Get-ChildItem -LiteralPath $wd.FullName -Directory -Force)) {
        $projMap[[string]$sd.Name] = $lid
      }
    }
    # im 会话（--im-- 顶层）的 projcache 也要指到本机 .dsh\im，
    # 否则这类会话的历史 cwd 仍写死 A 机用户目录，点开跑偏。
    foreach ($wd in @(Get-ChildItem -LiteralPath $repoSessions -Directory -Force)) {
      if ($wd.Name -eq '--im--') {
        foreach ($sd in @(Get-ChildItem -LiteralPath $wd.FullName -Directory -Force)) {
          $projMap[[string]$sd.Name] = $imLocal
        }
      }
      # 默认工作区会话（--default-workspace-- 顶层）的 projcache 指到本机默认工作区
      if ($wd.Name -eq '--default-workspace--' -and $localDefaultWsPath) {
        foreach ($sd in @(Get-ChildItem -LiteralPath $wd.FullName -Directory -Force)) {
          $projMap[[string]$sd.Name] = $localDefaultWsPath
        }
      }
    }
  }
  if ($cwdMap.Count -gt 0 -or $projMap.Count -gt 0) {
    if (-not (Test-Path -LiteralPath $cwdHelper)) {
      Warn ('缺少会话头部修正脚本 {0}，本次跳过会话还原（铺进去的会话 DSH 会判为损坏）' -f $cwdHelper)
      return
    }
    if (-not $nodeRunner) {
      Warn '这台机器既没有 Node，也找不到客户端本体，本次跳过会话还原（会话文件里的 {{APP_ROOT}} 占位符无法展开，铺进去 DSH 会全部不登记）'
      Warn '本机配置与工作区资料不受影响；装一个 Node 后重新拉取即可'
      return
    }
  }
  $blocks = @(
    @{ Repo = 'sessions';                     Dst = (Join-Path $DshHome 'sessions');                                         Remap = $true  },
    @{ Repo = 'attachments';                  Dst = (Join-Path $DshHome 'attachments');                                      Remap = $false },
    # 0.4.89：session_projcache 落地侧也由 limits.sessionProjcache 门控（与 capture.ps1 605/611 对齐）。
    # projcache 是可重建的项目缓存、含 A 机 token 计量状态，cwd 由下方 fix-session-cwd 对齐；
    # 开关默认关=不落地（维持"让 DSH 从 session log 重建"），显式开=兑现 schema「采集并还原」承诺。
    @{ Repo = 'session_projcache';            Dst = (Join-Path $DshHome 'storages\session_projcache\sessions');             Remap = $false },
    @{ Repo = 'vision_router_session_policy'; Dst = (Join-Path $DshHome 'storages\vision_router_session_policy\policies');  Remap = $false }
  )
  $keepProjcache = Test-SyncToggle $T 'limits.sessionProjcache'
  $nAdd = 0; $nBk = 0; $nSkipOrphan = 0
  # 会话日志不能整文件覆盖：本机可能比仓库更新（本机后面又追加了事件），仓库也可能带着
  # 另一条 lineage。直接覆盖会让一方的事件整段消失或首尾拼接，DSH 启动时报 "seq gap"。
  # 这里先攒成批量任务，交给 seq 护栏对账后再写。
  $guardJobs = [System.Collections.Generic.List[object]]::new()
  $guardBackupDir = Join-Path $BackupDir 'session-log-guard'
  foreach ($b in $blocks) {
    if ($b.Repo -eq 'session_projcache' -and -not $keepProjcache) {
      Say '  已按开关跳过 session_projcache 落地（limits.sessionProjcache = false），让 DSH 从 session log 重建'
      continue
    }
    $srcRoot = Join-Path $convDir $b.Repo
    if (-not (Test-Path -LiteralPath $srcRoot)) { continue }
    if (-not (Test-Path -LiteralPath $b.Dst)) { New-Item -ItemType Directory -Path $b.Dst -Force | Out-Null }
    foreach ($f in @(Get-TreeFiles -Root $srcRoot -Label ('会话数据 ' + $b.Repo) -SkipReparse)) {
      $rel = Get-RelPath $srcRoot $f.FullName
      if (-not $rel) { continue }
      if ($b.Remap) {
        # 相对路径第一段是 A 机的编码目录名，换成 B 机重编码后的名字
        $parts = @($rel -split '\\')
        # 默认工作区会话现在要同步：稳定的 --default-workspace-- 已在 dirMap 里映射到本机编码名，
        # 下面会随 Remap 改写。老仓库里可能还留着「路径式」的默认工作区目录名（本机编码、对不上
        # 任何映射），那种仍跳过不铺——它跨机无法重定位，铺了反而是死目录。
        if ((Test-DefaultWorkspaceDir $parts[0]) -and -not $dirMap.ContainsKey($parts[0])) { continue }
        # 该工作区的会话被取消勾选：不铺回本机（否则等于把未勾选的内容写回来了）
        if (-not $dirMap.ContainsKey($parts[0]) -and $skipConvDirs.ContainsKey($parts[0])) { continue }
        # 0.4.56 sessions.applyCanonicalOnly（默认关）：开启后，映射后仍为原名（无法重定位）的
        # 孤儿 segment 不铺回；仅拦「--ws-<id>-- 对应不到本机工作区」与「旧盘符路径式目录」，
        # im 等特殊透传名（如 --im-forward-confirm--）不匹配、保持放行，避免误伤有意透传。
        if ($applyCanonicalOnly -or -not $syncOrphanDirs) {
          $seg0 = [string]$parts[0]
          $remapped = $dirMap.ContainsKey($seg0) -and ([string]$dirMap[$seg0] -ne $seg0)
          if (-not $remapped) {
            $looksOrphanWs = $seg0 -match '^--ws-[A-Za-z0-9_.-]+--$'
            $looksLegacyPath = $seg0 -match '^--[A-Za-z]-[A-Za-z0-9]'
            if ($looksOrphanWs -or $looksLegacyPath) { $nSkipOrphan++; continue }
          }
        }
        if ($dirMap.ContainsKey($parts[0])) { $parts[0] = $dirMap[$parts[0]] }
        $dstRel = ($parts -join '\')
      } else {
        $dstRel = $rel
      }
      $d = Join-Path $b.Dst $dstRel
      $dd = Split-Path -Parent $d
      if (-not (Test-Path -LiteralPath $dd)) { New-Item -ItemType Directory -Path $dd -Force | Out-Null }
      $need = $false
      if (-not (Test-Path -LiteralPath $d)) { $need = $true }
      elseif ((Get-FileHashFast $f.FullName) -ne (Get-FileHashFast $d)) { $need = $true }
      if ($need) {
        if (Test-SessionLogFile $dstRel) {
          $guardJobs.Add([ordered]@{ Src = $f.FullName; Dst = $d; WriteTo = $d }) | Out-Null
          continue
        }
        # 覆盖前备份本机已有文件
        if (Test-Path -LiteralPath $d) {
          $bd = Join-Path $BackupDir ("conversations\" + $b.Repo + "\" + $dstRel)
          $bdd = Split-Path -Parent $bd
          if (-not (Test-Path -LiteralPath $bdd)) { New-Item -ItemType Directory -Path $bdd -Force | Out-Null }
          Copy-Item -LiteralPath $d -Destination $bd -Force
          $nBk++
        }
        Copy-Item -LiteralPath $f.FullName -Destination $d -Force
        $nAdd++
      }
    }
  }
  if ($guardJobs.Count -gt 0) {
    $g = Invoke-SessionLogGuard -Jobs $guardJobs.ToArray() -AppRoot $AppRoot -ScriptRoot $PSScriptRoot -RepoRoot $RepoRoot -BackupDir $guardBackupDir
    Write-SessionLogGuardReport $g $DshHome '还原'
    if ($g.Skipped) {
      # 护栏用不了（没 Node/脚本缺失）：退回整文件覆盖，至少保持原来的行为，但要先备份
      foreach ($j in $guardJobs) {
        if (Test-Path -LiteralPath $j.WriteTo) {
          $bd = Join-Path $guardBackupDir ([IO.Path]::GetFileName($j.WriteTo))
          $bdd = Split-Path -Parent $bd
          if (-not (Test-Path -LiteralPath $bdd)) { New-Item -ItemType Directory -Path $bdd -Force | Out-Null }
          Copy-Item -LiteralPath $j.WriteTo -Destination $bd -Force
          $nBk++
        }
        Copy-Item -LiteralPath $j.Src -Destination $j.WriteTo -Force
        $nAdd++
      }
    } else {
      foreach ($r in @($g.Results)) {
        if ($r -and $r.wrote) { $nAdd++ }
        if ($r -and $r.backup) { $nBk++ }
      }
    }
  }
  # 会话是增量数据：只覆盖/新增，不删本机多出的会话文件
  # 4) 会话文件头部的 cwd 必须改成本机路径，否则 DSH 判 corrupt、整个会话层起不来
  #    projcache 也要一起改：只按 $cwdMap 判断会让「仓库里只有 projcache、没有 sessions」的
  #    情况整段跳过（隔离环境实测：工作区还原了，会话 cwd 仍指源机）。两处任一有活就得跑。
  if ($cwdMap.Count -gt 0 -or $projMap.Count -gt 0) {
    $specPath = Join-Path ([IO.Path]::GetTempPath()) ('dsh-session-cwd-{0}.json' -f $stamp)
    $specJson = [ordered]@{ home = $DshHome; dirs = $cwdMap; projcache = $projMap } | ConvertTo-Json -Depth 4 -Compress
    [IO.File]::WriteAllText($specPath, $specJson, (New-Object Text.UTF8Encoding($false)))
    $helper = $cwdHelper
    # 结果落文件而不是抓 stdout：执行器可能是客户端自带的 Electron（GUI 子系统，stdout 抓不到）
    $resultPath = Join-Path ([IO.Path]::GetTempPath()) ('dsh-session-cwd-{0}.out.json' -f $stamp)
    $oldRunAsNode = $env:ELECTRON_RUN_AS_NODE
    if ((Test-Path -LiteralPath $helper) -and $nodeRunner) {
      try {
        if ($nodeRunner.Electron) { $env:ELECTRON_RUN_AS_NODE = '1' }
        else { Remove-Item Env:\ELECTRON_RUN_AS_NODE -ErrorAction SilentlyContinue }
        & $nodeRunner.Exe $helper $specPath $resultPath | Out-Null
        if (-not (Test-Path -LiteralPath $resultPath)) { throw '执行器没有产出结果文件（可能不是 Node/Electron）' }
        $line = ([IO.File]::ReadAllText($resultPath)).Trim()
        $r = $line | ConvertFrom-Json -ErrorAction Stop
        if (@($r.failed).Count -gt 0) {
          foreach ($fe in @($r.failed)) {
            Warn ('会话头部修正失败：{0}（{1}）' -f $fe.file, $fe.error)
            Add-SyncNotice -Kind 'failed' -Path ([string]$fe.file) -Reason ('会话头部修正失败：' + [string]$fe.error)
          }
          Warn ('有 {0} 个会话文件没能修正，DSH 里这些会话可能显示为损坏' -f @($r.failed).Count)
        }
        if (@($r.projFailed).Count -gt 0) {
          foreach ($fe in @($r.projFailed)) {
            Warn ('会话 projcache 的 cwd 没改成：{0}（{1}）' -f $fe.file, $fe.error)
            Add-SyncNotice -Kind 'failed' -Path ([string]$fe.file) -Reason ('会话 projcache 的 cwd 未修正：' + [string]$fe.error)
          }
        }
        Ok ('会话头部 cwd 已对齐本机路径：修正 {0} 个、本就正确 {1} 个（目录 {2} 个）' -f $r.fixed, $r.alreadyOk, $cwdMap.Count)
        Ok ('会话 projcache 的 cwd 已对齐本机路径：修正 {0} 个、本就正确 {1} 个（会话 {2} 个）' -f ([int]$r.projFixed), ([int]$r.projAlreadyOk), $projMap.Count)
      } catch {
        Warn ('会话头部修正执行失败：{0}' -f $_.Exception.Message)
        Warn '未修正的会话会在 DSH 里被判为损坏，导致工作区/会话列表为空，请先跑一次拉取再还原'
      } finally {
        if ($null -eq $oldRunAsNode) { Remove-Item Env:\ELECTRON_RUN_AS_NODE -ErrorAction SilentlyContinue }
        else { $env:ELECTRON_RUN_AS_NODE = $oldRunAsNode }
        Remove-Item -LiteralPath $specPath -Force -ErrorAction SilentlyContinue
        Remove-Item -LiteralPath $resultPath -Force -ErrorAction SilentlyContinue
      }
    } else {
      Warn ('没找到可用于修正会话头部的执行器（Node / 客户端 Electron 都没找到，AppRoot={0}），本次未修正' -f $AppRoot)
    }
  }
  # 4b) 0.4.56 会话 ID 跨 segment 重复检测（默认只读）。同一 sid 跨多个工作区目录会让 DSH
  #     工作区服务启动失败、会话管理插件不加载（面板 Unexpected end of JSON input、左下角为空）。
  #     默认只告警 + 写本机 session-dup-check.json；存量副本的备份隔离走面板手动按钮（可回滚）。
  $dupDetect = $true; $dupAutoRepair = $false
  try {
    $dupToggles = Get-SyncToggles $DshHome
    $dupDetect = [bool](Test-SyncToggle $dupToggles 'sessions.duplicateDetect')
    $dupAutoRepair = [bool](Test-SyncToggle $dupToggles 'sessions.autoRepairDuplicates')
  } catch { }
  if ($dupDetect) {
    $dupScript = Join-Path $PSScriptRoot '..\tools\repair-session-duplicates.mjs'
    if (-not (Test-Path -LiteralPath $dupScript)) { $dupScript = Join-Path $RepoRoot 'tools\repair-session-duplicates.mjs' }
    if (-not (Test-Path -LiteralPath $dupScript)) { $dupScript = Join-Path $PSScriptRoot 'tools\repair-session-duplicates.mjs' }
    if ($nodeRunner -and (Test-Path -LiteralPath $dupScript)) {
      $dupOut = Join-Path $env:TEMP ('dsh-session-dup-{0}.json' -f (Get-Date -Format 'yyyyMMdd-HHmmss-fff'))
      $dupOldNode = $env:ELECTRON_RUN_AS_NODE
      try {
        if ($nodeRunner.Electron) { $env:ELECTRON_RUN_AS_NODE = '1' } else { Remove-Item Env:\ELECTRON_RUN_AS_NODE -ErrorAction SilentlyContinue }
        # dry-run 发现重复时退出码=1（诊断正常），不当失败；结果以 --out JSON 为准
        & $nodeRunner.Exe $dupScript --dsh-home=$DshHome --out=$dupOut | Out-Null
        if (Test-Path -LiteralPath $dupOut) {
          $dupReport = ([IO.File]::ReadAllText($dupOut) | ConvertFrom-Json)
          if ($dupReport -and [int]$dupReport.duplicateGroups -gt 0) {
            $dupMsg = '发现 {0} 组重复、{1} 份冗余副本、{2} 组无法自动判定' -f [int]$dupReport.duplicateGroups, [int]$dupReport.redundantCopies, [int]$dupReport.ambiguousGroups
            Warn ('会话重复检测：{0}' -f $dupMsg)
            Add-SyncNotice -Kind 'landing' -Path 'sessions/duplicate' -Reason ($dupMsg + '。可在面板「会话重复与工作区健康」卡一键备份隔离（移动到 backups、可回滚），或运行 tools\repair-session-duplicates.mjs --apply。')
            try { [IO.File]::WriteAllText((Join-Path $DshHome 'session-dup-check.json'), ($dupReport | ConvertTo-Json -Depth 8), (New-Object Text.UTF8Encoding($false))) } catch { }
            if ($dupAutoRepair) {
              # 显式开启自动隔离（默认关）：只移动到 backups、不删除；DSH 运行中占用失败的文件记入 errors，不致命
              $dupFixOut = Join-Path $env:TEMP ('dsh-session-dup-fix-{0}.json' -f (Get-Date -Format 'yyyyMMdd-HHmmss-fff'))
              & $nodeRunner.Exe $dupScript --dsh-home=$DshHome --apply --out=$dupFixOut | Out-Null
              if (Test-Path -LiteralPath $dupFixOut) {
                $fixReport = ([IO.File]::ReadAllText($dupFixOut) | ConvertFrom-Json)
                Warn ('会话重复自动隔离：移动 {0} 份、失败 {1} 份，备份根 {2}' -f [int]$fixReport.movedCount, [int]$fixReport.errorCount, [string]$fixReport.backupRoot)
                Add-SyncNotice -Kind 'landing' -Path 'sessions/duplicate-auto-repair' -Reason ('自动备份隔离 ' + [int]$fixReport.movedCount + ' 份重复会话到 ' + [string]$fixReport.backupRoot + '；请完全退出并重启 DSH。')
              }
            }
          } else {
            Ok ('会话重复检测：未发现跨目录重复（扫描 {0} 个 segment、{1} 个会话副本）' -f [int]$dupReport.scannedSegments, [int]$dupReport.scannedSessions)
          }
        }
      } catch {
        Warn ('会话重复检测执行失败（不影响本次会话还原）：{0}' -f $_.Exception.Message)
      } finally {
        if ($null -eq $dupOldNode) { Remove-Item Env:\ELECTRON_RUN_AS_NODE -ErrorAction SilentlyContinue } else { $env:ELECTRON_RUN_AS_NODE = $dupOldNode }
        Remove-Item -LiteralPath $dupOut -Force -ErrorAction SilentlyContinue
      }
    }
  }
  # 5) billion-context 压缩状态：DSH 原生 compaction 被 bili 接管后，真正的压缩记录在 bili 自己的
  #    SQLite（…\billion-context\sessions\index.db）里，不在 .dsh 下。不带这份状态，长会话在本机
  #    继续时会以未压缩的全量 surface 发给 provider，报 CONTEXT_WINDOW_EXCEEDED。
  $biliRepo = Join-Path $convDir 'billion_context'
  if (Test-Path -LiteralPath $biliRepo) {
    $bs = Invoke-BiliStateSync -Mode 'import' -RepoDir $biliRepo -AppRoot $AppRoot -ScriptRoot $PSScriptRoot -RepoRoot $RepoRoot
    Write-BiliStateSyncReport $bs $DshHome
  } else {
    Say '  仓库里没有 billion-context 压缩状态（首次导出前为空，属正常）'
  }
  if ($nSkipOrphan -gt 0) {
    if ($applyCanonicalOnly) {
      Warn ('sessions.applyCanonicalOnly 已开启：跳过 {0} 个无法映射到本机工作区的孤儿会话目录（内容仍在仓库，关闭该开关后重新拉取可恢复）' -f $nSkipOrphan)
    } else {
      Warn ('跳过 {0} 个无法映射到本机工作区的孤儿会话目录（默认不再铺回；需要旧行为请打开 sessions.syncOrphanDirs）' -f $nSkipOrphan)
    }
  }
  Ok ('会话数据全量还原：{0} 个目录映射，写入/更新 {1} 个文件、备份 {2} 个（四块数据字节保真，会话只增不删）' -f $dirMap.Count, $nAdd, $nBk)
}

Say "== DSH 配置同步 / apply =="
Say "仓库：$RepoRoot"
Say "DSH home：$DshHome"
Say "客户端：$AppRoot"
Say ""

# 同步内容勾选（面板「同步内容」卡写在本机 ~\.dsh\config-sync-scope.json）：未勾选的组不还原，本机数据原地不动
$Scope = Get-SyncScope $DshHome

# 备份目录统一在脚本开头建立（工作区覆盖前的快照也放这里）
$stamp = Get-Date -Format 'yyyyMMdd-HHmmss'
$BackupDir = Join-Path $DshHome "backups\config-$stamp"
New-Item -ItemType Directory -Path $BackupDir -Force | Out-Null

# ---------- 0. 前置检查 ----------
# 0.4.19：DSH 进程检查提到 -WorkspaceOnly 分支之前。WorkspaceOnly 同样要写 workspace.json、
# 重写会话日志首帧（fix-session-cwd）、导入 billion-context 的 index.db（SQLite 无 BUSY 重试）——
# 运行中的 DSH 退出时会回写这些文件，落地内容被盖/互踩。之前只拦非 WorkspaceOnly 路径，
# 是一个数据竞态窗口。-Force 仍是显式越过的出口。
$proc = Get-Process -Name 'DeepSeek Harness' -ErrorAction SilentlyContinue
if ($proc -and -not $Force) {
  Die "检测到 DeepSeek Harness 仍在运行（PID: $(($proc.Id) -join ',')）。请完全退出（含托盘）后重新执行，或加 -Force 强制继续。"
}

# -WorkspaceOnly：只还原工作区 + 会话（B 机没装 DSH 也能先落地资料），做完直接结束
if ($WorkspaceOnly) {
  if ($SkipWorkspace) { Die "-WorkspaceOnly 与 -SkipWorkspace 不能同时使用" }
  if (Test-SyncGroupEnabled $Scope 'workspace') { Sync-WorkspaceApply } else { Warn '跳过（未勾选同步）：工作区资料' }
  if (Test-SyncGroupEnabled $Scope 'conversations') { Sync-ConversationApply } else { Warn '跳过（未勾选同步）：会话记录' }
  Say ""
  Say "== 完成（仅工作区 + 会话）=="
  Say "如需回滚：把 $BackupDir 里的 workspace\ / conversations\ 拷回原位置。"
  return
}

foreach ($p in @("$RepoRoot\profile\package.json", "$RepoRoot\profile\cordis.patch.yml")) {
  if (-not (Test-Path -LiteralPath $p)) {
    if (Test-SyncGroupEnabled $Scope 'profile') { Die "仓库内容不完整，缺少：$p" }
    Warn ("仓库里没有 " + $p + "（本机未勾选同步 profile，按跳过处理）")
  }
}
$ProfileDir = Join-Path $DshHome ("profiles\" + $ProfileName)
if (-not (Test-Path -LiteralPath $ProfileDir)) {
  Warn "目标 profile 不存在：$ProfileDir（本机还没装过 DSH？）"
  Die "请先在当前电脑安装同版本 DSH 客户端，启动一次让它生成 profile 目录，再跑本脚本。"
}

# 需要跨机一致的插件设置 / 工作流：仓库路径 → 本机路径
# 0.3.30 起扩到各插件自己的配置；文件里存的是占位符，落到本机前统一展开
$settingsMap = @(
  @{ Repo = 'settings\our-free-model.json';        Src = (Join-Path $DshHome 'our-free-model\settings.json');                    Label = 'our-free-model 插件设置' },
  @{ Repo = 'settings\comfyui-workflows.json';     Src = (Join-Path $DshHome 'data\dsh-comfyui\workflows.json');                  Label = 'ComfyUI 工作流库' },
  @{ Repo = 'settings\dsh-pet-main-config.jsonc';  Src = (Join-Path $DshHome 'dsh-pet\main-config.jsonc');                        Label = '桌宠配置' },
  @{ Repo = 'settings\dsh-market-state.json';      Src = (Join-Path $ProfileDir '.dsh-market\state.json');                       Label = '插件市场状态' },
  @{ Repo = 'settings\dsh-pet-memory.json';        Src = (Join-Path $DshHome 'dsh-pet\memory.json');                              Label = '桌宠记忆' },
  @{ Repo = 'settings\our-free-model-picks.json';  Src = (Join-Path $DshHome 'our-free-model\picks.json');                        Label = 'our-free-model 收藏' },
  @{ Repo = 'settings\dsh-im-interface-language.json'; Src = (Join-Path $DshHome 'integrations\dsh-im\interface-language.json'); Label = 'dsh-im 界面语言' },
  @{ Repo = 'settings\dsh-qq-config.json';         Src = (Join-Path $DshHome 'integrations\dsh-qq\config.json');                  Label = 'QQ 集成配置' },
  @{ Repo = 'settings\dsh-qq-workspaces.json';     Src = (Join-Path $DshHome 'integrations\dsh-qq\workspaces.json');              Label = 'QQ 集成工作区' },
  @{ Repo = 'settings\redteam-preset-declare.json'; Src = (Join-Path $DshHome 'redteam\preset-declare.json');                      Label = '红队预设声明' },
  @{ Repo = 'settings\task-board-ledger.json';     Src = (Join-Path $DshHome 'task-board\ledger-v2.json');                        Label = '任务板台账' },
  @{ Repo = 'settings\task-board-scheduler.json';  Src = (Join-Path $DshHome 'task-board\scheduler-v2.json');                     Label = '任务板调度' },
  @{ Repo = 'settings\dsh-workspaces.json';        Src = (Join-Path $DshHome 'storages\workspace.json');                          Label = 'DSH 工作区登记' },
  @{ Repo = 'settings\workspace-archives.json';    Src = (Join-Path $DshHome 'dsh-session-manager\workspace-archives.v1.json');   Label = 'DSH 工作区隐藏状态' },
  # 0.4.24：Windows-MCP 版本状态，与 capture.ps1 的 settingsMap 同步
  @{ Repo = 'settings\dsh-windows-mcp.versions.json'; Src = (Join-Path $DshHome 'dsh-windows-mcp.versions.json');                 Label = 'Windows-MCP 版本状态' }
)

# ---------- 0.5 宿主版本契约（只提示、不阻断拉取；0.4.10 起） ----------
# 0.4.09 及以前：版本对不上直接 Die，pull 必须加 -AllowVersionDrift 才能继续。
# 0.4.10 起：配置同步拉取不再校验「本机 app / 仓库契约」是否一致——版本不一致只写一条提示，
#   拉取照常进行（等价于自动带上 -AllowVersionDrift）。版本差异本身不该阻断配置/技能/资料同步。
#   0.4.74 起实验性 bundle（@deepseek-ai/dsh-experimental-*）不再剔除：版本不一致也原样保留。
#   缺失的 experimental bundle 从配置备份恢复；下方门控整段停用（见 0.4.74 注释）。
$contractPath = Join-Path $RepoRoot 'profile\host-contract.json'
$hostAppVersion = Get-HostAppVersion $AppRoot
$contractVersion = $null
if (Test-Path -LiteralPath $contractPath) {
  try { $contractVersion = [string](Get-Content -LiteralPath $contractPath -Raw -Encoding utf8 | ConvertFrom-Json).appVersion } catch { $contractVersion = $null }
}
$versionDrift = $false
if (-not $hostAppVersion) {
  Warn "读不到客户端 app 版本（$AppRoot\resources\app\package.json 与 resources\app.asar 都没读到）——跳过版本提示，拉取照常进行"
} elseif (-not $contractVersion) {
  Warn "仓库缺少 profile\host-contract.json（或里面没有 appVersion）——跳过版本提示，拉取照常进行"
} elseif ($hostAppVersion -ne $contractVersion) {
  $versionDrift = $true
  Warn "宿主版本不一致：本机 app = $hostAppVersion，仓库契约 = $contractVersion —— 0.4.10 起不再阻断拉取，0.4.74 起实验性 bundle 也不再剔除，继续同步"
} else {
  Ok "宿主版本一致（app = $hostAppVersion）"
}

# ---------- 1. 备份现有配置（$BackupDir 已在脚本开头统一建立） ----------
$backedUp = 0
foreach ($f in @('package.json', 'pnpm-lock.yaml', 'pnpm-workspace.yaml', 'cordis.yml', 'cordis.patch.yml')) {
  $src = Join-Path $ProfileDir $f
  if (Test-Path -LiteralPath $src) { Copy-Item -LiteralPath $src -Destination (Join-Path $BackupDir $f) -Force; $backedUp++ }
}
foreach ($f in @('AGENTS.md', 'prompt-inject.md')) {
  $src = Join-Path $DshHome $f
  if (Test-Path -LiteralPath $src) { Copy-Item -LiteralPath $src -Destination (Join-Path $BackupDir $f) -Force; $backedUp++ }
}
$settingsBackupManifest = [ordered]@{}
foreach ($m in $settingsMap) {
  if (Test-Path -LiteralPath $m.Src) {
    $bc = Join-Path $BackupDir 'settings'
    if (-not (Test-Path -LiteralPath $bc)) { New-Item -ItemType Directory -Path $bc -Force | Out-Null }
    $leaf = Split-Path -Leaf $m.Src
    Copy-Item -LiteralPath $m.Src -Destination (Join-Path $bc $leaf) -Force
    # 记下「备份文件名 → 相对 DshHome 的原路径」。旧版只留文件名，还原时全堆到 DshHome 根
    # （storages\workspace.json 变根 workspace.json），这里把原位记进清单，还原按它写回。
    $settingsBackupManifest[$leaf] = $m.Src.Substring($DshHome.Length).TrimStart([char]92, [char]47)
    $backedUp++
  }
}
if ($settingsBackupManifest.Count -gt 0) {
  try {
    $mfPath = Join-Path (Join-Path $BackupDir 'settings') '__backup_manifest.json'
    [IO.File]::WriteAllText($mfPath, ($settingsBackupManifest | ConvertTo-Json -Depth 3), (New-Object Text.UTF8Encoding($false)))
  } catch { Warn ('写 settings 备份清单失败（还原时只能按旧规则写回根）：' + $_.Exception.Message) }
}
if ($backedUp -gt 0) {
  Ok "已备份 $backedUp 个文件到 $BackupDir"
} else {
  Ok "本机还没有这些配置文件（全新机器），无需备份；快照目录 $BackupDir 会是空的，还原脚本会自动跳过它"
}

# Skill / 预设目录同样会被覆盖（同名）或删除（-PruneSkills），覆盖前一并备份
foreach ($pair in @(@{ Local = (Join-Path $DshHome 'skills');         Repo = (Join-Path $RepoRoot 'skills');  Name = 'skills' },
                    @{ Local = (Join-Path $DshHome '.agent-presets');  Repo = (Join-Path $RepoRoot 'presets'); Name = 'presets' })) {
  if (-not (Test-Path -LiteralPath $pair.Local)) { continue }
  $names = @(Get-ChildItem -LiteralPath $pair.Local -Directory -Force | Where-Object {
      $PruneSkills -or (Test-Path -LiteralPath (Join-Path $pair.Repo $_.Name))
    } | Select-Object -ExpandProperty Name)
  if ($names.Count -eq 0) { continue }
  $bk = Join-Path $BackupDir $pair.Name
  New-Item -ItemType Directory -Path $bk -Force | Out-Null
  foreach ($n in $names) { Copy-Item -LiteralPath (Join-Path $pair.Local $n) -Destination (Join-Path $bk $n) -Recurse -Force }
  Ok "已备份 $($names.Count) 个将被覆盖的$($pair.Name) 目录到 $bk"
}

# ---------- 1.5 工作区 + 会话还原（默认开、全量；在铺配置文件之前单独跑） ----------
if (-not $SkipWorkspace) {
  if (Test-SyncGroupEnabled $Scope 'workspace') { Sync-WorkspaceApply } else { Warn '跳过（未勾选同步）：工作区资料' }
  if (Test-SyncGroupEnabled $Scope 'conversations') { Sync-ConversationApply } else { Warn '跳过（未勾选同步）：会话记录' }
} else {
  Warn "已指定 -SkipWorkspace，跳过全部工作区与会话还原"
}

# ---------- 2. 铺 profile 配置（把 {{APP_ROOT}} 展开成本机客户端路径） ----------
$appRootFwd = ($AppRoot -replace '\\', '/').TrimEnd('/')
# 0.5.02：记忆目录「配置随数据走」。仓库里的 dataDir 可能是 {{APP_ROOT}}/mnemon（旧默认），
# 而本机已经把记忆搬到数据根——这时铺完配置必须改回本机实际位置，否则记忆立刻读空。
# 先记下铺配置之前的本机真实记忆目录。
$mnemonDirBefore = Get-MnemonDataDirInfo $AppRoot $DshHome $ProfileName
# 0.5.6-test.6：本机配置里的 dataDir 可能还是源机绝对路径（历史仓库把 G:/DSH-Workspaces/mnemon 铺过来过）。
# 这种值一旦当落点用，记忆数据会被铺到源机目录（本机等于没落地，还可能污染别的盘）。
# 只要不在本机根内就改成落点清单里的值，并顺手把配置对齐到修正后的位置。
$mnLandingItem = @($manifestLandings | Where-Object { $_.id -eq 'mnemon' -and $_.ok })
if (@($mnLandingItem).Count -gt 0) {
  $mnWant = [string]$mnLandingItem[0].expanded
  if ($mnWant -and -not (Test-PathWithinRoots ([string]$mnemonDirBefore.Path) $syncRootsSnapshot)) {
    Warn ('记忆目录配置指向本机根之外（{0}），按落点清单改为：{1}' -f $mnemonDirBefore.Path, $mnWant)
    Add-SyncNotice -Kind 'landing-override' -Path ([string]$mnemonDirBefore.Path) -Reason ('记忆目录越界，改用 sync-manifest 落点 ' + $mnWant)
    try { $mnemonDirBefore = [pscustomobject]@{ Path = $mnWant; Source = 'manifest' } } catch { }
  }
}
if (Test-SyncGroupEnabled $Scope 'profile') {
foreach ($f in @('cordis.yml', 'cordis.patch.yml', 'pnpm-workspace.yaml', 'pnpm-lock.yaml')) {
  $src = Join-Path $RepoRoot "profile\$f"
  if (-not (Test-Path -LiteralPath $src)) { Warn "仓库里没有 profile\$f，跳过"; continue }
  # 必须读→替换→写。直接 Copy-Item 会把仓库里的 {{APP_ROOT}} 或别的机器的盘符原样带过来，
  # 进而让 pnpm-lock.yaml 与 package.json 对不上，--frozen-lockfile 必挂。
  $raw = Expand-AppRoot (Read-TextPreserveBom $src) $appRootFwd
  # 写完就地核对：占位符没展开会让 cordis.patch.yml 变成非法 YAML（宿主启动直接 fatal），
  # 也会让 pnpm-lock.yaml 的 specifier 与 package.json 对不上。宁可在这里停，也不要把坏文件铺下去。
  if ($raw.Contains($AppRootToken) -or $raw.Contains($WorkspaceHomeToken)) {
    Die "展开占位符失败：$f 里仍有 {{APP_ROOT}}/{{WORKSPACE_HOME}}（-AppRoot=$AppRoot）"
  }
  # 老仓库的 pnpm-lock.yaml 里 dsh-config-sync-plugin 是 link: 写法，与改成 npm 版本的 package.json
  # 对不上会让 --frozen-lockfile 必失败。这里一并改写成 npm 版本，frozen 直接通过。
  # 0.4.19：目标版本不再硬编码（硬编码会在插件发新版后与 package.json 脱节 → frozen 必挂 →
  # 就地 no-frozen 重写本机 lock）。从仓库 package.json 读 dsh-config-sync-plugin 的实际依赖值。
  if ($f -eq 'pnpm-lock.yaml' -and $raw -match 'dsh-config-sync-plugin:[\s\S]{0,200}link:') {
    if (-not $cssNpmVersion) {
      $cssNpmVersion = $null
      try { $cssNpmVersion = [string]$repoPkgObj.dependencies.'dsh-config-sync-plugin' } catch { $cssNpmVersion = $null }
      if ($cssNpmVersion -like 'link:*' -or -not $cssNpmVersion) { $cssNpmVersion = '0.4.19' }
    }
    $raw = [regex]::Replace($raw, '(dsh-config-sync-plugin:\s*\r?\n\s*specifier:\s*)link:[^\r\n]*', ('${1}' + $cssNpmVersion))
    $raw = [regex]::Replace($raw, '(dsh-config-sync-plugin:\s*\r?\n\s*specifier:[^\r\n]*\r?\n\s*version:\s*)link:[^\r\n]*', ('${1}' + $cssNpmVersion))
    Warn "pnpm-lock.yaml 里 dsh-config-sync-plugin 的 link: 写法已改写为 npm 版本 $cssNpmVersion（与仓库 package.json 对齐）"
  }
  Write-TextPreserveBom (Join-Path $ProfileDir $f) $raw
}
Ok "已写入 cordis.yml / cordis.patch.yml / pnpm-workspace.yaml / pnpm-lock.yaml（路径指向 $appRootFwd）"

# 记忆目录对齐（0.5.02）：本机原本就把 mnemon 放在别处时，铺完配置再改回本机位置。
if ($mnemonDirBefore.Source -ne 'default') {
  $patchWritten = Join-Path $ProfileDir 'cordis.patch.yml'
  $nowInfo = Get-MnemonDataDirInfo $AppRoot $DshHome $ProfileName
  if (([string]$nowInfo.Path).TrimEnd('\','/') -ine ([string]$mnemonDirBefore.Path).TrimEnd('\','/')) {
    if (Set-CordisDataDir $patchWritten 'mnemon' ([string]$mnemonDirBefore.Path)) {
      Ok ('记忆目录已按本机实际位置对齐：{0}（仓库值 {1} 不覆盖本机配置；来源 {2}）' -f $mnemonDirBefore.Path, $nowInfo.Path, $mnemonDirBefore.Source)
    } else {
      Warn ('记忆目录对齐失败：cordis.patch.yml 里没找到 mnemon 的 dataDir 行（本机实际 {0}）' -f $mnemonDirBefore.Path)
    }
  }
}

$pkgRaw = Expand-AppRoot (Read-TextPreserveBom (Join-Path $RepoRoot 'profile\package.json')) $appRootFwd


# 实验性 bundle：0.4.74 起不再剔除（用户要求：版本不一致也保留；缺失的从配置备份恢复）。
# 旧逻辑（0.4.10–0.4.73）：@deepseek-ai/dsh-experimental-* 按 app 版本强绑定，
#   版本不一致或本机找不到就从 package.json 删掉。现在整段门控停用，$pkgRaw 原样落地。
$bundlesInRepo = @()
try { $bundlesInRepo = @(($pkgRaw | ConvertFrom-Json).dsh.profile.bundles) }
catch { Die "仓库 profile\package.json 不是合法 JSON：$($_.Exception.Message)" }
# 0.4.19：仓库 package.json 对象供 link:/npm 版本推导复用（lock 改写、$cssFallback、landing 探测）。
$repoPkgObj = $null
try { $repoPkgObj = $pkgRaw | ConvertFrom-Json } catch { }

$dropped = @()
# 0.4.74：不再从 $pkgRaw 删除任何 experimental bundle（门控已停用，$dropped 恒为空）。

try { $finalBundles = @(($pkgRaw | ConvertFrom-Json).dsh.profile.bundles) }
catch { Die "解析 package.json 的 bundles 失败（请手动核对 profile\package.json）：$($_.Exception.Message)" }

# 0.4.19：link: 目录名映射不再手工维护（23 个硬编码目录名每次发版都要同步，漏一个就装不上）。
# 改为从仓库 package.json 的 dependencies 动态推导：任何 link:<…>/<leaf> 依赖，
# leaf 就是 AppRoot 下的源码目录名；唯一例外 dsh-config-sync-plugin 走下面的 npm 兜底。
# 已知包名 → 原始目录名的对照表只在「leaf 与包名不同」时才需要（如 dsh-our-free-model）。
$localPluginMap = [ordered]@{ }
try {
  $depNames = @()
  if ($repoPkgObj -and $repoPkgObj.dependencies) { $depNames = @($repoPkgObj.dependencies.PSObject.Properties.Name) }
  foreach ($dn in $depNames) {
    $dv = [string]$repoPkgObj.dependencies.$dn
    if (-not $dv) { continue }
    if ($dv -like 'link:*') {
      # 本机 package.json 里的 link: 写法（占位符已展开为本机路径）：leaf 是目录名
      $leaf = [IO.Path]::GetFileName(($dv -replace '^link:', '').TrimEnd('/', '\'))
      if ($leaf -and $leaf -ne $dn) { $localPluginMap[$leaf] = $dn }
    } elseif ($dv -match '(?i)^[^/"'']*[\\/]?([^/"''\\]+)\.(tgz|zip)$') {
      # 归档写法 file:…/dsh-xxx-1.2.3.tgz：解包后目录名是去掉版本号的包名
      $leaf = $Matches[1]
      if ($leaf -and $leaf -ne $dn) { $localPluginMap[$leaf] = $dn }
    }
  }
} catch { }
# 兼容兜底：老仓库既没有 link: 也没有归档写法时（package.json 里只有裸 link:{{APP_ROOT}}/dsh-xxx-1.2.3
# 已被上面的 link: 分支覆盖），保留一组历史遗留目录名，防止老仓库漏映射。
# 0.5.6-test.4：兜底名单只在「确有线索」时启用 —— 仓库 local-plugins\ 里出现过该名字，
# 或本机 AppRoot 下确实存在该目录。否则全新的干净仓库会把 20 多个早已不存在的历史版本
# 全报成「插件缺失」，把面板刷成一片红。
if ($localPluginMap.Count -eq 0) {
  $legacyAll = @('dsh-our-free-model-2.8.0', 'dsh-purge-1.4.0',
    'dsh-config-sync-plugin-0.3.56', 'dsh-config-sync-plugin-0.3.57', 'dsh-config-sync-plugin-0.3.58',
    'dsh-config-sync-plugin-0.3.59', 'dsh-config-sync-plugin-0.3.61', 'dsh-config-sync-plugin-0.3.62',
    'dsh-config-sync-plugin-0.3.63', 'dsh-config-sync-plugin-0.3.64', 'dsh-config-sync-plugin-0.3.65',
    'dsh-config-sync-plugin-0.3.66', 'dsh-config-sync-plugin-0.3.67', 'dsh-config-sync-plugin-0.3.68',
    'dsh-config-sync-plugin-0.3.69', 'dsh-config-sync-plugin-0.3.70', 'dsh-config-sync-plugin-0.3.73',
    'dsh-config-sync-plugin-0.3.74', 'dsh-config-sync-plugin-0.3.75', 'dsh-config-sync-plugin-0.3.76',
    'dsh-config-sync-plugin-0.3.77', 'dsh-config-sync-plugin-0.3.78', 'dsh-config-sync-plugin-0.3.79',
    'dsh-config-sync-plugin-0.3.80', 'dsh-config-sync-plugin-0.3.81')
  # 线索一：仓库 local-plugins\ 里出现过的目录名 / 归档名（去掉 .tgz/.zip 与版本号）
  $legacyClues = New-Object 'System.Collections.Generic.HashSet[string]'
  $lpRepoDir = Join-Path $RepoRoot 'local-plugins'
  if (Test-Path -LiteralPath $lpRepoDir) {
    foreach ($e in @(Get-ChildItem -LiteralPath $lpRepoDir -Force -ErrorAction SilentlyContinue)) {
      $nm = [string]$e.Name
      if ($nm -match '(?i)\.(tgz|zip)$') { [void]$legacyClues.Add(($nm -replace '(?i)\.(tgz|zip)$', '')) }
      [void]$legacyClues.Add($nm)
    }
  }
  # 线索二：本机 AppRoot 下真的存在这个目录
  $legacyMapped = 0
  foreach ($legacy in $legacyAll) {
    $inRepo = $legacyClues.Contains($legacy)
    $onDisk = $false
    if ($AppRoot) { $onDisk = Test-Path -LiteralPath (Join-Path $AppRoot $legacy) -PathType Container }
    if (-not ($inRepo -or $onDisk)) { continue }
    $localPluginMap[$legacy] = ($legacy -replace '-\d+\.\d+\.\d+$', '')
    $legacyMapped++
  }
  if ($legacyMapped -gt 0) { Warn ("兜底映射：按线索命中 {0} 个历史插件目录名（其余历史版本不再提示缺失）" -f $legacyMapped) }
}
foreach ($dirName in $localPluginMap.Keys) {
  $pattern = 'link:[^"]*' + [regex]::Escape($dirName)
  $pkgRaw = [regex]::Replace($pkgRaw, $pattern, ('link:' + $appRootFwd + '/' + $dirName), 'IgnoreCase')
}
# 兜底：老仓库里 dsh-config-sync-plugin 还是 link:{{APP_ROOT}}/dsh-config-sync-plugin-xxx，
# 目标机 AppRoot 下没有那个源码目录 → pnpm 装不上 → bundle "dsh-config-sync-plugin" 解析失败。
# 该插件已发布到 npm，统一改写成 npm 版本依赖（用仓库 package.json 的实际值，缺省 0.4.19），
# 让 pnpm install 从 registry 安装。新仓库 capture 已直接写 npm 版本，这里只兜底老仓库。
if ($pkgRaw -match '"dsh-config-sync-plugin"\s*:\s*"link:') {
  if (-not $cssNpmVersion) {
    $cssNpmVersion = $null
    try { $cssNpmVersion = [string]$repoPkgObj.dependencies.'dsh-config-sync-plugin' } catch { $cssNpmVersion = $null }
    if ($cssNpmVersion -like 'link:*' -or -not $cssNpmVersion) { $cssNpmVersion = '0.4.19' }
  }
  $cssFallback = $cssNpmVersion
  $pkgRaw = [regex]::Replace($pkgRaw, '"dsh-config-sync-plugin"\s*:\s*"link:[^"]*"', ('"dsh-config-sync-plugin": "' + $cssFallback + '"'))
  Warn "package.json 里 dsh-config-sync-plugin 是 link: 开发依赖，已改写为 npm 版本 $cssFallback（本地源码目录在目标机不存在，必须走 npm 安装）"
}
Write-TextPreserveBom (Join-Path $ProfileDir 'package.json') $pkgRaw
Ok "已写入 package.json（link 路径指向 $appRootFwd）"
} else { Warn '跳过（未勾选同步）：profile 配置（package.json / lock / cordis 保持本机现状）' }

# ---------- 4. 铺全局提示 ----------
if (Test-SyncGroupEnabled $Scope 'prompt') {
foreach ($f in @('AGENTS.md', 'prompt-inject.md')) {
  if (-not (Test-SyncItemEnabled $Scope 'prompt' $f)) { continue }
  $src = Join-Path $RepoRoot "prompt\$f"
  if (Test-Path -LiteralPath $src) { Copy-Item -LiteralPath $src -Destination (Join-Path $DshHome $f) -Force; Ok "已写入 $f" }
}
} else { Warn '跳过（未勾选同步）：全局提示（AGENTS.md / prompt-inject.md）' }

# ---------- 5. 铺 Skills ----------
if (Test-SyncGroupEnabled $Scope 'skills') {
$skillsSrc = Join-Path $RepoRoot 'skills'
$skillsDst = Join-Path $DshHome 'skills'
if (Test-Path -LiteralPath $skillsSrc) {
  New-Item -ItemType Directory -Path $skillsDst -Force | Out-Null
  $n = 0
  Get-ChildItem -LiteralPath $skillsSrc -Directory -Force | ForEach-Object {
    if (-not (Test-SyncItemEnabled $Scope 'skills' $_.Name)) { return }
    $dstDir = Join-Path $skillsDst $_.Name
    if (Test-Path -LiteralPath $dstDir) { Remove-Item -LiteralPath $dstDir -Recurse -Force }
    Copy-Item -LiteralPath $_.FullName -Destination $dstDir -Recurse -Force
    $n++
  }
  Ok "已铺 $n 个 Skill 到 $skillsDst"
  if ($PruneSkills) {
    Get-ChildItem -LiteralPath $skillsDst -Directory -Force | Where-Object {
      (-not (Test-Path -LiteralPath (Join-Path $skillsSrc $_.Name))) -and (Test-SyncItemEnabled $Scope 'skills' $_.Name)
    } | ForEach-Object {
      Remove-Item -LiteralPath $_.FullName -Recurse -Force
      Warn "已按 -PruneSkills 移除本机多余的 Skill：$($_.Name)"
    }
  } else {
    $extraSkills = @(Get-ChildItem -LiteralPath $skillsDst -Directory -Force | Where-Object {
        -not (Test-Path -LiteralPath (Join-Path $skillsSrc $_.Name))
      } | Select-Object -ExpandProperty Name)
    if ($extraSkills.Count -gt 0) {
      Warn ("本机另有 {0} 个仓库里没有的 Skill（未动，加 -PruneSkills 才删：{1}）" -f $extraSkills.Count, ($extraSkills -join ', '))
    }
  }
}
} else { Warn '跳过（未勾选同步）：Skills（本机 skills 目录保持现状）' }

# ---------- 6. 铺 Agent 预设 ----------
if (Test-SyncGroupEnabled $Scope 'presets') {
$presetSrc = Join-Path $RepoRoot 'presets'
$presetDst = Join-Path $DshHome '.agent-presets'
if (Test-Path -LiteralPath $presetSrc) {
  New-Item -ItemType Directory -Path $presetDst -Force | Out-Null
  Get-ChildItem -LiteralPath $presetSrc -Directory -Force | ForEach-Object {
    if (-not (Test-SyncItemEnabled $Scope 'presets' $_.Name)) { return }
    $dstDir = Join-Path $presetDst $_.Name
    if (Test-Path -LiteralPath $dstDir) { Remove-Item -LiteralPath $dstDir -Recurse -Force }
    Copy-Item -LiteralPath $_.FullName -Destination $dstDir -Recurse -Force
  }
  Ok "已铺 Agent 预设：$((Get-ChildItem -LiteralPath $presetSrc -Directory -Force | Select-Object -ExpandProperty Name) -join ', ')"
}
} else { Warn '跳过（未勾选同步）：Agent 预设' }

# ---------- 7. 还原技能市场台账 ----------
if (Test-SyncGroupEnabled $Scope 'storages-record') {
$ledgerSrc = Join-Path $RepoRoot 'storages-record\skill-market-installed.json'
$ledgerDir = Join-Path $DshHome 'storages\@montersy123\dsh-skill-market\data'
if ((Test-Path -LiteralPath $ledgerSrc) -and (Test-SyncItemEnabled $Scope 'storages-record' 'skill-market-installed.json')) {
  # 新机器上这个目录由插件首次运行时创建，apply 先跑就得自己建，否则台账会被静默丢掉
  if (-not (Test-Path -LiteralPath $ledgerDir)) { New-Item -ItemType Directory -Path $ledgerDir -Force | Out-Null }
  Copy-Item -LiteralPath $ledgerSrc -Destination (Join-Path $ledgerDir 'installed.json') -Force
  $panelSrc = Join-Path $RepoRoot 'storages-record\skill-market-panel.json'
  if ((Test-Path -LiteralPath $panelSrc) -and (Test-SyncItemEnabled $Scope 'storages-record' 'skill-market-panel.json')) {
    Copy-Item -LiteralPath $panelSrc -Destination (Join-Path $ledgerDir 'panel.json') -Force
  }
  Ok "已还原技能市场安装台账"
} else {
  Warn "仓库里没有技能市场台账，跳过"
}
} else { Warn '跳过（未勾选同步）：技能市场台账' }

# ---------- 7.6. 还原插件设置与工作流 ----------
# 仓库里存的是占位符（{{APP_ROOT}} / {{DSH_HOME}} / {{WORKSPACE_HOME}} / {{ROOT:<key>}}），
# 先展开成本机路径再写。展开完还剩占位符的，说明这台机器还没确认过那个根 —— 宁可不写：
# 把 {{ROOT:xxx}} 字面量写进配置，插件读到会当成真实路径，报错比不写更难查。
$roots = Get-SyncRoots $DshHome $AppRoot $WorkspaceHome
$pendingItems = New-Object System.Collections.ArrayList
# 覆盖前体检（0.3.36 起）：这一步是「整份覆盖」本机文件，本机若改了路径还没推送，改完会被盖回去。
# 所以覆盖前把「本机现状（归一化）」和「仓库版本」比一次，不同的记成清单 —— 备份早就有，
# 缺的一直是「告知」：不让人事后翻备份目录才发现自己刚改的东西没了。
$overwriteItems = New-Object System.Collections.ArrayList
if (Test-SyncGroupEnabled $Scope 'settings') {
foreach ($m in $settingsMap) {
  if (-not (Test-SyncItemEnabled $Scope 'settings' ($m.Repo -replace '^settings\\', ''))) { continue }
  if ($m.Repo -eq 'settings\dsh-workspaces.json' -and (Test-SyncGroupEnabled $Scope 'workspace')) { continue } # workspace registry merged by Sync-WorkspaceApply; do not overwrite with stale repo snapshot
  $srcRepo = Join-Path $RepoRoot $m.Repo
  if (-not (Test-Path -LiteralPath $srcRepo)) { Warn ("仓库里没有 " + $m.Repo + "，跳过"); continue }
  # 0.4.57：session-manager 工作区归档 JSON 校验。损坏（外部写坏/截断）时不覆盖本机，备份留证，
  # 避免坏 archives 让 session-manager 启动即抛 workspace-archives-corrupt、增强侧边栏异常。
  if ($m.Repo -eq 'settings\workspace-archives.json') {
    $smJv = Test-JsonFileParseable $srcRepo
    if (-not $smJv.Ok) {
      $smJDetail = if ($smJv.Line -gt 0) { "line $($smJv.Line) col $($smJv.Column) pos $($smJv.Position)" } else { [string]$smJv.Error }
      $smBadBak = Join-Path $BackupDir ('workspace-archives-bad-' + (Get-Date -Format 'yyyyMMdd-HHmmss') + '.json')
      try { Copy-FileSafe $srcRepo $smBadBak } catch { }
      Warn ("仓库 session-manager 工作区归档 JSON 损坏，跳过覆盖本机：{0}（{1}；坏文件备份 {2}）" -f $m.Repo, $smJDetail, $smBadBak)
      Add-SyncNotice -Kind 'invalid-json' -Path $m.Repo -Reason ("workspace-archives 还原前校验失败，未覆盖本机：" + $smJDetail)
      continue
    }
  }
  $txt = [IO.File]::ReadAllText($srcRepo)
  $expanded = Expand-TokenText $txt $roots
  $missing = @(Get-MissingTokens $expanded)
  if ($missing.Count -gt 0) {
    # 缺什么就别写什么：写进去的是占位符字面量，插件读到会当成真实路径
    foreach ($k in $missing) {
      $pendingItems.Add([pscustomobject][ordered]@{ token = $k; file = $m.Repo; label = $m.Label; hint = (Get-TokenHint $k) }) | Out-Null
    }
    Warn ("跳过 " + $m.Repo + "：需要先确认路径 " + ($missing -join '、'))
    continue
  }
  # 本机已有这份文件、且归一化后与仓库版本不同 → 本次会盖掉本机改动
  if (Test-Path -LiteralPath $m.Src) {
    $localRaw = ''
    try { $localRaw = [IO.File]::ReadAllText($m.Src) } catch { $localRaw = '' }
    if ($localRaw) {
      $localNorm = ConvertTo-TokenText $localRaw $roots
      if ($m.Repo -eq 'settings\our-free-model.json') {
        foreach ($k in @('catalogSyncedAt', 'reloadedAt', 'reloadCount')) {
          $localNorm = $localNorm -replace ('("' + $k + '"\s*:\s*)[0-9]+'), '${1}0'
        }
      }
      $localNorm = ($localNorm -replace "`r`n", "`n").TrimEnd()
      $repoNorm = ($txt -replace "`r`n", "`n").TrimEnd()
      if ($localNorm -ne $repoNorm) {
        $bkFile = Join-Path (Join-Path $BackupDir 'settings') (Split-Path -Leaf $m.Src)
        [void]$overwriteItems.Add([pscustomobject][ordered]@{ repo = $m.Repo; src = $m.Src; label = $m.Label; backup = $bkFile })
      }
    }
  }
  $dir = Split-Path -Parent $m.Src
  if (-not (Test-Path -LiteralPath $dir)) { New-Item -ItemType Directory -Path $dir -Force | Out-Null }
  [IO.File]::WriteAllText($m.Src, $expanded, (New-Object Text.UTF8Encoding($false)))
}
Ok "已还原插件设置 / 工作流 / 各插件配置"
} else { Warn '跳过（未勾选同步）：插件设置 / 工作流 / 各插件配置' }

# 5.6) 开关导入已在脚本开头统一完成（0.4.32）：整轮 apply 用同一份从仓库同步来的 $T。
# 5.5) MCP 连接器配置还原（0.4.24 补全：此前 apply 完全没有 mcp 相关代码）
if (Test-SyncGroupEnabled $Scope 'mcp-connectors') {
  $mcpSrcRepo = Join-Path $RepoRoot 'mcp-connectors\mcp_connector.json'
  $mcpDstLocal = Join-Path $DshHome 'storages\mcp_connector.json'
  if (-not (Test-Path -LiteralPath $mcpSrcRepo)) {
    Warn '仓库里没有 mcp-connectors\mcp_connector.json，跳过 MCP 连接器还原'
  } else {
    # 覆盖前备份本机现状（含机主自己的授权，翻车可还原）
    if (Test-Path -LiteralPath $mcpDstLocal) {
      $mcpBakDir = Join-Path $BackupDir 'mcp-connectors'
      if (-not (Test-Path -LiteralPath $mcpBakDir)) { New-Item -ItemType Directory -Path $mcpBakDir -Force | Out-Null }
      Copy-Item -LiteralPath $mcpDstLocal -Destination (Join-Path $mcpBakDir 'mcp_connector.json') -Force
    }
    $mcpTxt = [IO.File]::ReadAllText($mcpSrcRepo)
    $mcpExpanded = Expand-TokenText $mcpTxt $roots
    $mcpMissing = @(Get-MissingTokens $mcpExpanded)
    if ($mcpMissing.Count -gt 0) {
      foreach ($k in $mcpMissing) {
        $pendingItems.Add([pscustomobject][ordered]@{ token = $k; file = 'mcp-connectors\mcp_connector.json'; label = 'MCP 连接器配置'; hint = (Get-TokenHint $k) }) | Out-Null
      }
      Warn ("跳过 MCP 连接器还原：需要先确认路径 " + ($mcpMissing -join '、'))
    } else {
      $mcpDir = Split-Path -Parent $mcpDstLocal
      if (-not (Test-Path -LiteralPath $mcpDir)) { New-Item -ItemType Directory -Path $mcpDir -Force | Out-Null }
      [IO.File]::WriteAllText($mcpDstLocal, $mcpExpanded, (New-Object Text.UTF8Encoding($false)))
      Ok '已还原 MCP 连接器配置（含 OAuth/API Key 凭据，敏感文件）'
    }
  }
} else { Warn '跳过（未勾选同步）：MCP 连接器配置' }

# 5.7) 连接器账号凭据还原（0.4.51）：原样写回 DshHome 下的白名单路径，含明文 token。
# 只打印文件名/数量，不打印任何凭据内容；workbuddy-vault 目录与 accountId 文件名必须原样保留。
if (Test-SyncGroupEnabled $Scope 'connector-accounts') {
  $caRepoDir = Join-Path $RepoRoot 'connector-accounts'
  if (-not (Test-Path -LiteralPath $caRepoDir)) {
    Warn '仓库里没有 connector-accounts 目录，跳过连接器账号凭据还原'
  } else {
    $caFiles = @(Get-ChildItem -LiteralPath $caRepoDir -Recurse -File -Force)
    $caOk = 0
    foreach ($f in $caFiles) {
      $caRel = Get-RelPath $caRepoDir $f.FullName
      if (-not $caRel) { continue }
      if (-not (Test-SyncItemEnabled $Scope 'connector-accounts' $caRel)) {
        Skip-SyncItem $Scope $RepoRoot 'connector-accounts' $caRel ('connector-accounts\' + $caRel)
        continue
      }
      $caDst = Join-Path $DshHome $caRel
      try {
        if (Test-Path -LiteralPath $caDst -PathType Leaf) {
          $caBakDir = Join-Path $BackupDir 'connector-accounts'
          if (-not (Test-Path -LiteralPath $caBakDir)) { New-Item -ItemType Directory -Path $caBakDir -Force | Out-Null }
          $caBakDst = Join-Path $caBakDir $caRel
          $caBakParent = Split-Path -Parent $caBakDst
          if (-not (Test-Path -LiteralPath $caBakParent)) { New-Item -ItemType Directory -Path $caBakParent -Force | Out-Null }
          Copy-Item -LiteralPath $caDst -Destination $caBakDst -Force
        }
        $caRepoBytes = [IO.File]::ReadAllBytes($f.FullName)
        $caHasBom = ($caRepoBytes.Length -ge 3 -and $caRepoBytes[0] -eq 0xEF -and $caRepoBytes[1] -eq 0xBB -and $caRepoBytes[2] -eq 0xBF)
        $caText = [Text.Encoding]::UTF8.GetString($caRepoBytes)
        if ($caHasBom -and $caText.Length -gt 0 -and $caText[0] -eq [char]0xFEFF) { $caText = $caText.Substring(1) }
        $caExpanded = Expand-TokenText $caText $roots
        $caMissing = @(Get-MissingTokens $caExpanded)
        if ($caMissing.Count -gt 0) {
          foreach ($k in $caMissing) {
            $pendingItems.Add([pscustomobject][ordered]@{ token = $k; file = ('connector-accounts\' + $caRel); label = '连接器账号凭据'; hint = (Get-TokenHint $k) }) | Out-Null
          }
          Warn ('跳过连接器账号凭据（需先确认路径）：' + $caRel)
          continue
        }
        $caParent = Split-Path -Parent $caDst
        if (-not (Test-Path -LiteralPath $caParent)) {
          New-Item -ItemType Directory -Path $caParent -Force | Out-Null
          if ($caRel -like 'workbuddy-vault*') {
            try { & icacls.exe $caParent /grant "*S-1-1-0:(OI)(CI)(M)" /T /Q | Out-Null } catch { }
          }
        }
        [IO.File]::WriteAllText($caDst, $caExpanded, (New-Object Text.UTF8Encoding($caHasBom, $false)))
        $caOk++
      } catch {
        Warn ('跳过连接器账号凭据（写入失败）：' + $caRel)
      }
    }
    if ($caOk -gt 0) {
      Ok ('已还原连接器账号凭据 {0} 份；重启/重载 DSH 后生效（token 未输出）' -f $caOk)
    }
  }
} else { Warn '跳过（未勾选同步）：连接器账号凭据' }

if ($pendingItems.Count -gt 0) {
  $pf = Write-PendingPaths $DshHome $pendingItems
  Warn ("有 {0} 项配置等待确认路径，本次未写入。已记到 {1}，到面板「本机路径」选好目录，之后再拉取一次即可。" -f $pendingItems.Count, $pf)
} elseif (Test-SyncGroupEnabled $Scope 'settings') {
  Clear-PendingPaths $DshHome
}
# 覆盖报告：本机这些文件在本次拉取里被仓库版本整份盖掉了（备份路径一并写进去，方便回退）
$overwriteReport = Join-Path $DshHome 'config-sync-overwrite.json'
if ($overwriteItems.Count -gt 0) {
  $ovObj = [ordered]@{
    at    = (Get-Date -Format 'yyyy-MM-dd HH:mm:ss')
    total = $overwriteItems.Count
    items = @($overwriteItems)
  }
  [IO.File]::WriteAllText($overwriteReport, ($ovObj | ConvertTo-Json -Depth 5), (New-Object Text.UTF8Encoding($false)))
  Warn ("有 {0} 份配置被仓库版本覆盖（本机改动已先备份）：" -f $overwriteItems.Count)
  foreach ($it in @($overwriteItems | Select-Object -First 5)) { Warn ("  - " + $it.label + "：" + $it.repo + "（备份 " + $it.backup + "）") }
  if ($overwriteItems.Count -gt 5) { Warn ("  …还有 {0} 份，清单：{1}" -f ($overwriteItems.Count - 5), $overwriteReport) }
  Warn "  想保留本机改动就先「推送」再「拉取」，别反过来。"
} else {
  if (Test-Path -LiteralPath $overwriteReport) { try { Remove-Item -LiteralPath $overwriteReport -Force } catch { } }
}

# ---------- 7.5. 还原记忆插件数据目录 mnemon ----------
# 0.4.31：分区判定走通用 registry，结果必须与 0.4.29 完全一致。
$PluginReg = Get-PluginRegistry $AppRoot $DshHome
$mnemonSrc = Join-Path $RepoRoot 'mnemon'
# 0.5.02：记忆目录取本机配置（环境变量 → cordis.patch.yml dataDir → 默认 <APP_ROOT>\mnemon）
$mnemonDirInfo = Get-MnemonDataDirInfo $AppRoot $DshHome $ProfileName
$mnemonDst = [string]$mnemonDirInfo.Path
# 0.5.6-test.6 越界兜底：即使前面配置对齐失败，也不许把记忆数据写到本机根之外。
$skipMnemonOutOfRoot = $false
if ((Test-SyncToggle $T 'landing.refuseOutOfRoot') -and -not (Test-PathWithinRoots $mnemonDst $syncRootsSnapshot)) {
  $mnSafe = @($manifestLandings | Where-Object { $_.id -eq 'mnemon' -and $_.ok })
  if (@($mnSafe).Count -gt 0) {
    Warn ('记忆目录落点越界（{0}），已按落点清单改为：{1}' -f $mnemonDst, [string]$mnSafe[0].expanded)
    $mnemonDst = [string]$mnSafe[0].expanded
  } else {
    Warn ('记忆目录落点越界（{0}）且清单里没有可用落点：本轮跳过 mnemon 还原，避免写到别的盘。' -f $mnemonDst)
    Add-SyncNotice -Kind 'out-of-root' -Path $mnemonDst -Reason 'mnemon 落点越界，已拒写'
    $skipMnemonOutOfRoot = $true
  }
}
if ($mnemonDirInfo.Source -eq 'default') {
  if (Test-Path -LiteralPath $mnemonDst) {
    Warn ('记忆目录是默认位置（{0}）：它在客户端安装目录内，覆盖安装会清空。建议在面板把它改到数据根。' -f $mnemonDst)
    Add-SyncNotice -Kind 'in-app-root' -Path $mnemonDst -Reason '记忆数据在安装目录内，升级会清空'
  }
} else {
  Say ('  =  记忆目录：{0}（来源 {1}）' -f $mnemonDst, $mnemonDirInfo.Source)
}
if (-not (Test-SyncGroupEnabled $Scope 'mnemon')) {
  Warn '跳过（未勾选同步）：记忆数据（mnemon）'
} elseif ($SkipMnemon) {
  Warn "已指定 -SkipMnemon，跳过记忆数据（mnemon）还原"
} elseif ($skipMnemonOutOfRoot) {
  Warn '记忆目录落点越界已拒写，跳过记忆数据（mnemon）还原'
} elseif ((Test-Path -LiteralPath $mnemonSrc) -and ((@(Get-TreeFiles -Root $mnemonSrc -Quiet)).Count -gt 0)) {
  if (Test-Path -LiteralPath $mnemonDst) {
    # 目标不存在时 Copy-Item 才按目录名落地，不会再套一层 mnemon\mnemon
    $mnBackup = Join-Path $BackupDir 'mnemon-old'
    Copy-Item -LiteralPath $mnemonDst -Destination $mnBackup -Recurse -Force
    Ok "已备份现有 mnemon 到 $mnBackup"
  } else {
    New-Item -ItemType Directory -Path $mnemonDst -Force | Out-Null
  }
  # 0.4.29：按 4 个 mirror.mnemon* 开关分区还原；关闭的分区在本机留着、只提示不动。
  # 逐文件复制：-LiteralPath 不展开 '*' 万用符，且目标已有同名子目录时 -Recurse 会套娃。
  $mnRestored = 0
  $mnSkipped = 0
  $mnJsonBad = 0
  $mnBadStamp = Get-Date -Format 'yyyyMMdd-HHmmss'
  $mnTextExt = @('.json', '.jsonc', '.yaml', '.yml', '.md', '.txt')
  foreach ($mf in @(Get-TreeFiles -Root $mnemonSrc -Quiet)) {
    $rel = Get-RelPath $mnemonSrc $mf.FullName
    if (-not $rel) { Warn ("跳过（无法求相对路径）：{0}" -f $mf.FullName); continue }
    if (-not (Test-PluginRelEnabled $T $PluginReg 'mnemon' $rel)) {
      $mnSkipped++
      Warn ("跳过（对应 mirror.mnemon* 开关关闭）：mnemon\{0}" -f $rel)
      Add-SyncNotice -Kind 'skipped' -Path ("mnemon\" + $rel) -Reason 'mirror.mnemon* toggle disabled'
      continue
    }
    $dstFile = Join-Path $mnemonDst $rel
    $dstDir = Split-Path -Parent $dstFile
    if (-not (Test-Path -LiteralPath $dstDir)) { New-Item -ItemType Directory -Path $dstDir -Force | Out-Null }
    # 0.4.57：仓库 mnemon JSON 还原前校验。损坏则不覆盖本机：
    # 本机已有合法版 → 保留；本机缺失/也坏 → 把仓库坏文件备份到 backups\mnemon-bad-repo-<ts>\ 留证后跳过。
    if ((Test-MnemonJsonRel $rel) -and (Test-SyncToggle $T 'mnemon.validateJson')) {
      $mnJv = Test-JsonFileParseable $mf.FullName
      if (-not $mnJv.Ok) {
        $mnJsonBad++
        $mnJDetail = if ($mnJv.Line -gt 0) { "line $($mnJv.Line) col $($mnJv.Column) pos $($mnJv.Position)" } else { [string]$mnJv.Error }
        $mnDstValid = $false
        if (Test-Path -LiteralPath $dstFile) { $mnDstValid = [bool](Test-JsonFileParseable $dstFile).Ok }
        if ($mnDstValid) {
          Warn ("仓库记忆 JSON 损坏，保留本机合法版不覆盖：mnemon\{0} —— {1}" -f $rel, $mnJDetail)
        } else {
          $mnBadBakDir = Join-Path $BackupDir ('mnemon-bad-repo-' + $mnBadStamp)
          $mnBadBak = Join-Path $mnBadBakDir $rel
          $mnBadBakParent = Split-Path -Parent $mnBadBak
          if (-not (Test-Path -LiteralPath $mnBadBakParent)) { New-Item -ItemType Directory -Path $mnBadBakParent -Force | Out-Null }
          Copy-FileSafe $mf.FullName $mnBadBak
          Warn ("仓库记忆 JSON 损坏且本机无合法版，已跳过还原并备份坏文件：mnemon\{0} → {1}（{2}）" -f $rel, $mnBadBak, $mnJDetail)
        }
        Add-SyncNotice -Kind 'invalid-json' -Path ("mnemon\" + $rel) -Reason ("还原前 JSON 校验失败，未覆盖本机：" + $mnJDetail)
        $mnSkipped++
        continue
      }
    }
    try {
      Copy-Item -LiteralPath (Get-LongPathSafe $mf.FullName) -Destination (Get-LongPathSafe $dstFile) -Force -ErrorAction Stop
    } catch {
      if (-not (Test-BundleDefenderBlock $_)) { throw }
      Add-BundleApplySkip -Rel ("mnemon\" + $rel) -Target $mnemonDst -Why ([string]$_.Exception.Message)
      continue
    }
    # 记忆库里存着 holographic store 的绝对路径（D:\\DeepSeekHarness\\mnemon\\...），必须换成本机路径。
    # 只对本次实际还原的文件做，避免改动关闭分区的本机文件。
    if ($mf.Extension.ToLower() -in $mnTextExt) { Expand-AppRootFile (Get-LongPathSafe $dstFile) $appRootFwd | Out-Null }
    $mnRestored++
  }
  # 0.4.58：跨机进化建议降级。mnemon 台账里 project-dsh 更新建议带源机绝对
  # origin.path/workspace，目标机后端按 origin.workspace 加载 catalog 并要求路径精确匹配，
  # 盘符/工作区不同会在进化页报「原技能文件已删除、移动或无法读取」。还原+占位符展开后，
  # 对本机 origin.path 确实缺失的 pending 项目级建议自动 dismissed（记录/证据保留、可恢复）。
  if (Test-SyncToggle $T 'mnemon.crossMachineEvolution') {
    $mnLedger = Join-Path $mnemonDst 'skills\ledger.json'
    if (Test-Path -LiteralPath $mnLedger) {
      $adaptScript = Join-Path $PSScriptRoot '..\tools\adapt-mnemon-evolution.mjs'
      if (-not (Test-Path -LiteralPath $adaptScript)) { $adaptScript = Join-Path $PSScriptRoot 'tools\adapt-mnemon-evolution.mjs' }
      if (-not (Test-Path -LiteralPath $adaptScript)) { $adaptScript = Join-Path $RepoRoot 'tools\adapt-mnemon-evolution.mjs' }
      if (-not (Test-Path -LiteralPath $adaptScript)) { $adaptScript = Join-Path $RepoRoot 'runtime\tools\adapt-mnemon-evolution.mjs' }
      if ($adaptScript -and (Test-Path -LiteralPath $adaptScript)) {
        $mnNodeRunner = if ($nodeRunner) { $nodeRunner } else { Get-HostNodeRunner $AppRoot }
        if ($mnNodeRunner) {
          $mnAdaptOut = Join-Path $env:TEMP ('dsh-mnemon-adapt-{0}.json' -f (Get-Date -Format 'yyyyMMdd-HHmmss-fff'))
          $mnAdaptOldNode = $env:ELECTRON_RUN_AS_NODE
          try {
            if ($mnNodeRunner.Electron) { $env:ELECTRON_RUN_AS_NODE = '1' } else { Remove-Item Env:\ELECTRON_RUN_AS_NODE -ErrorAction SilentlyContinue }
            & $mnNodeRunner.Exe $adaptScript --ledger="$mnLedger" --dsh-home="$DshHome" --app-root="$AppRoot" --out="$mnAdaptOut" | Out-Null
            if (Test-Path -LiteralPath $mnAdaptOut) {
              $mnAdapt = ([IO.File]::ReadAllText($mnAdaptOut) | ConvertFrom-Json)
              if ($mnAdapt -and $mnAdapt.ok -and [int]$mnAdapt.adaptedCount -gt 0) {
                $mnAdaptNames = @($mnAdapt.adapted | ForEach-Object { [string]$_.skillName }) -join ', '
                Ok ("跨机进化建议已降级 {0} 条（项目级技能源路径在本机缺失，置为已忽略、证据保留；备份：{1}）：{2}" -f [int]$mnAdapt.adaptedCount, $mnAdapt.backup, $mnAdaptNames)
                Add-SyncNotice -Kind 'mnemon-cross-machine' -Path 'mnemon\skills\ledger.json' -Reason ("跨机悬空进化建议自动降级 {0} 条：{1}；备份 {2}" -f [int]$mnAdapt.adaptedCount, $mnAdaptNames, $mnAdapt.backup)
                if ([int]$mnAdapt.draftDiscardedCount -gt 0) {
                  Say ("  联动丢弃 {0} 个关联 ready 草案（与 mnemon 忽略行为一致）" -f [int]$mnAdapt.draftDiscardedCount)
                }
              }
            } else {
              Warn '跨机进化建议降级脚本未产出结果文件（可能 Node/Electron 执行失败），本次跳过，不影响 mnemon 还原'
            }
          } catch {
            Warn ("跨机进化建议降级执行失败（不影响 mnemon 还原）：{0}" -f $_.Exception.Message)
          } finally {
            if ($null -eq $mnAdaptOldNode) { Remove-Item Env:\ELECTRON_RUN_AS_NODE -ErrorAction SilentlyContinue } else { $env:ELECTRON_RUN_AS_NODE = $mnAdaptOldNode }
            Remove-Item -LiteralPath $mnAdaptOut -Force -ErrorAction SilentlyContinue
          }
        } else {
          Warn '未找到 Node/客户端执行器，跳过跨机进化建议降级（不影响 mnemon 还原）'
        }
      } else {
        Warn '缺少 adapt-mnemon-evolution.mjs，跳过跨机进化建议降级（请确认插件完整安装）'
      }
    }
  }
  # 本机有、仓库没有的记忆文件：默认保留并提示（它可能是本机新写的、还没 capture 的记忆）。
  # 关闭分区的本机文件不参与判断，避免被 -PruneMnemon 误删。
  $extra = @()
  foreach ($mf in @(Get-TreeFiles -Root $mnemonDst -Quiet)) {
    $rel = Get-RelPath $mnemonDst $mf.FullName
    if (-not $rel) { continue }
    if (-not (Test-PluginRelEnabled $T $PluginReg 'mnemon' $rel)) { continue }
    if (-not (Test-Path -LiteralPath (Join-Path $mnemonSrc $rel))) { $extra += $rel }
  }
  if ($extra.Count -gt 0) {
    if ($PruneMnemon) {
      $extra | ForEach-Object { Remove-Item -LiteralPath (Get-LongPathSafe (Join-Path $mnemonDst $_)) -Force }
      Warn ("已按 -PruneMnemon 删除本机多出的 {0} 个记忆文件：{1}" -f $extra.Count, ($extra -join ', '))
    } else {
      Warn ("本机另有 {0} 个仓库里没有的记忆文件（未动，建议稍后在主力机 capture：{1}）" -f $extra.Count, ($extra -join ', '))
    }
  }
  Ok ("已还原记忆数据（mnemon）：还原 {0} 个、跳过 {1} 个到 {2}" -f $mnRestored, $mnSkipped, $mnemonDst)
  if ($mnJsonBad -gt 0) { Warn ("有 {0} 个仓库记忆 JSON 损坏被跳过（未覆盖本机，坏文件已备份，详见同步提示）" -f $mnJsonBad) }
} else {
  Warn "仓库里没有 mnemon 数据，跳过记忆目录还原"
}

# ---------- 7.5.1 通用插件数据目录还原（0.4.31） ----------
$pdRootsForPlugins = Get-SyncRoots $DshHome $AppRoot $WorkspaceHome
$pluginDataDirsApply = @(Resolve-PluginDataDirs $PluginReg $AppRoot $DshHome $WorkspaceHome -AllowMissing)
foreach ($pd in $pluginDataDirsApply) {
  if ($pd.id -eq 'mnemon') { continue }
  if (-not (Test-SyncGroupEnabled $Scope $pd.group)) { Warn ('跳过（未勾选同步）：插件数据 ' + $pd.group); continue }
  $srcRoot = Join-Path $RepoRoot $pd.group
  if (-not (Test-Path -LiteralPath $srcRoot)) { continue }
  $dstRoot = $pd.src
  if (-not (Test-Path -LiteralPath $dstRoot)) { New-Item -ItemType Directory -Path $dstRoot -Force | Out-Null }
  $done = 0; $skip = 0
  foreach ($f in @(Get-TreeFiles -Root $srcRoot -Quiet)) {
    $rel = Get-RelPath $srcRoot $f.FullName
    if (-not $rel) { continue }
    if (-not (Test-PluginRelEnabled $T $PluginReg $pd.id $rel)) {
      $skip++
      Warn ("跳过（对应插件分区开关关闭）：{0}\{1}" -f $pd.group, $rel)
      Add-SyncNotice -Kind 'skipped' -Path ($pd.group + '\' + $rel) -Reason 'plugin partition toggle disabled'
      continue
    }
    $dst = Join-Path $dstRoot $rel
    $dstDir = Split-Path -Parent $dst
    if (-not (Test-Path -LiteralPath $dstDir)) { New-Item -ItemType Directory -Path $dstDir -Force | Out-Null }
    if (Test-Path -LiteralPath $dst) {
      $bk = Join-Path $BackupDir ($pd.group + '-' + $rel)
      $bkParent = Split-Path -Parent $bk
      if (-not (Test-Path -LiteralPath $bkParent)) { New-Item -ItemType Directory -Path $bkParent -Force | Out-Null }
      Copy-FileSafe $dst $bk
    }
    Copy-FileSafe $f.FullName $dst
    $binExt = @('.tgz', '.zip', '.png', '.jpg', '.jpeg', '.gif', '.ico', '.bmp', '.webp', '.exe', '.dll', '.wasm', '.pdf', '.dat', '.woff', '.woff2', '.ttf', '.otf')
    if ([IO.Path]::GetExtension($dst).ToLower() -notin $binExt) {
      $raw = Read-TextPreserveBom $dst
      if ($raw -match '\{\{(APP_ROOT|DSH_HOME|WORKSPACE_HOME|ROOT:[A-Za-z0-9_.\-]+)\}\}') {
        $raw = Protect-LiteralTokens $raw
        $raw = Expand-TokenText $raw $pdRootsForPlugins
        $raw = Restore-LiteralTokens $raw
        Write-TextPreserveBom $dst $raw
      }
    }
    $done++
  }
  Ok ("已还原通用插件数据（{0}）：{1} 个文件、跳过 {2} 个 → {3}" -f $pd.id, $done, $skip, $dstRoot)
}

# ---------- 7.6. 还原插件数据（plugin-data）与额外路径（extra） ----------
# capture 时文本已经占位符化，写回前统一展开成本机路径；落盘前把目标侧旧文件留底，
# 万一拉错了还能从 $BackupDir 里捞回来。
function Expand-TokenTree([string]$dir, $roots) {
  if (-not (Test-Path -LiteralPath $dir)) { return }
  $binExt = @('.tgz', '.zip', '.png', '.jpg', '.jpeg', '.gif', '.ico', '.bmp', '.webp', '.exe', '.dll', '.wasm', '.pdf', '.dat', '.woff', '.woff2', '.ttf', '.otf', '.zst', '.zstd', '.pyc', '.enc', '.pak', '.pyd', '.msg', '.tcl', '.pyi', '.h', '.py')
  foreach ($fi in @(Get-TreeFiles -Root $dir -Quiet)) {
    if ($fi.Extension.ToLower() -in $binExt) { continue }
    $safe = Get-LongPathSafe $fi.FullName
    # 0.4.107：无扩展名/魔数二进制绝不进文本展开与回写（原 corruption 根因）
    if (Test-SyncBinaryBytes ([IO.File]::ReadAllBytes($safe))) { continue }
    $raw = Read-TextPreserveBom $safe
    if ($raw -match '\{\{(APP_ROOT|DSH_HOME|WORKSPACE_HOME|ROOT:[A-Za-z0-9_.\-]+)\}\}') {
      $raw = Protect-LiteralTokens $raw
      $raw = Expand-TokenText $raw $roots
      $raw = Restore-LiteralTokens $raw
      Write-TextPreserveBom $safe $raw
    }
  }
}

function Copy-TreeInto([string]$srcRoot, [string]$dstRoot, [string]$backupRoot) {
  # 逐文件合并：目标已有同名文件先备份到 backupRoot，再覆盖（-Recurse 到已存在目录会套娃，所以不用它）
  $n = 0
  if (-not (Test-Path -LiteralPath $srcRoot)) { return 0 }
  foreach ($fi in @(Get-TreeFiles -Root $srcRoot -Quiet)) {
    $rel = Get-RelPath $srcRoot $fi.FullName
    if (-not $rel) { continue }
    $dst = Join-Path $dstRoot $rel
    $dstParent = Split-Path -Parent $dst
    if (-not (Test-Path -LiteralPath $dstParent)) { New-Item -ItemType Directory -Path $dstParent -Force | Out-Null }
    if (Test-Path -LiteralPath $dst) {
      $bk = Join-Path $backupRoot $rel
      $bkParent = Split-Path -Parent $bk
      if (-not (Test-Path -LiteralPath $bkParent)) { New-Item -ItemType Directory -Path $bkParent -Force | Out-Null }
      Copy-FileSafe $dst $bk
    }
    Copy-FileSafe $fi.FullName $dst
    $n++
  }
  return $n
}

$pdRoots = Get-SyncRoots $DshHome $AppRoot $WorkspaceHome

if (-not (Test-SyncGroupEnabled $Scope 'plugin-data')) {
  Warn '跳过（未勾选同步）：插件数据（plugin-data）'
} else {
  $pdSrc = Join-Path $RepoRoot 'plugin-data'
  $pdMf = Join-Path $pdSrc 'manifest.json'
  if (-not (Test-Path -LiteralPath $pdMf)) {
    Warn '仓库里没有 plugin-data\manifest.json，跳过插件数据还原'
  } else {
    $pdManifest = Get-Content -LiteralPath $pdMf -Raw -Encoding utf8 | ConvertFrom-Json
    $pdDone = 0
    foreach ($slot in @($pdManifest.slots)) {
      if (-not $slot.id -or -not $slot.src) { continue }
      # 0.4.91：历史脏 manifest 里可能还留着 sessions.bak-* 备份槽。还原端也挡一道，
      # 否则只改 capture 不改 apply，旧仓库拉取时仍会把备份铺回本机（双保险）。
      if ([string]$slot.id -like '*.bak-*' -or [string]$slot.id -like '*.bak') { Warn ('跳过（备份槽，不还原）：' + $slot.id); continue }
      if (-not (Test-SyncItemEnabled $Scope 'plugin-data' $slot.id)) { Warn ('跳过（已排除）：插件数据 ' + $slot.id); continue }
      $expanded = Expand-TokenText ([string]$slot.src) $pdRoots
      $miss = @(Get-MissingTokens $expanded)
      if ($miss.Count -gt 0) { Warn ('插件数据 ' + $slot.id + ' 的目标路径展开后仍有未配置占位符：' + ($miss -join ',')); continue }
      $dst = $expanded.Replace('/', $BS)
      if (-not $dst) { continue }
      # 0.5.6-test.6 越界保护：落点必须落在本机根内。老仓库 plugin-data\manifest.json 里可能留着源机
      # 绝对路径，展开出来就是别人的盘；先用落点清单 / 源根映射纠正，纠正不了就跳过（绝不写到别处）。
      if (-not (Test-PathWithinRoots $dst $syncRootsSnapshot)) {
        $localized = $null
        $mfItem = @($manifestLandings | Where-Object { $_.id -eq ('plugin-data/' + [string]$slot.id) -and $_.ok })
        if (@($mfItem).Count -gt 0) { $localized = [string]$mfItem[0].expanded }
        if (-not $localized) {
          $mfObj = Get-SyncManifest $RepoRoot
          if ($mfObj -and $mfObj.sourceRoots) { $localized = Resolve-SourcePathToLocal $dst $mfObj.sourceRoots $syncRootsSnapshot }
        }
        if ($localized) {
          Warn ('插件数据 {0} 落点越界（{1}），按清单改为 {2}' -f $slot.id, $dst, $localized)
          Add-SyncNotice -Kind 'landing-override' -Path $dst -Reason ('按落点清单改为 ' + $localized)
          $dst = $localized
        }
        if (-not (Test-PathWithinRoots $dst $syncRootsSnapshot)) {
          Warn ('插件数据 {0} 落点仍在本机根之外（{1}）：跳过该项，不写到别的盘。' -f $slot.id, $dst)
          Add-SyncNotice -Kind 'out-of-root' -Path $dst -Reason 'plugin-data 落点越界，已拒写'
          continue
        }
      }
      if (-not (Test-Path -LiteralPath $dst)) { New-Item -ItemType Directory -Path $dst -Force | Out-Null }
      # 0.5.6-test.6（issue #11 根因）：storages 槽里的工作区登记表不能当普通文件还原。
      # 上面已经按 ID 合并过登记表，这里再整份铺回来就会把它覆盖成推送端版本（路径还是源机的、隐藏集合也是源机的）。
      # 做法：还原前记下合并后的字节，还原后原样写回，不让源机内容留在本机。
      $regKeep = [ordered]@{}
      if (([string]$slot.id -ieq 'storages') -and (Test-SyncToggle $T 'pluginData.storagesRegistryExclude')) {
        foreach ($rn in @('workspace.json', 'workspace-archives.json')) {
          $rp = Join-Path $dst $rn
          if (Test-Path -LiteralPath $rp) { $regKeep[$rn] = [IO.File]::ReadAllBytes($rp) }
        }
      }
      $bk = Join-Path $BackupDir ('plugin-data-' + $slot.id)
      # 0.4.46：优先从 bundle 还原（autoRelease 打开后仓库逐文件副本已删，必须走这里）
      $bundleRes = Expand-BundlePartition $RepoRoot 'plugin-data' $slot.id $dst $T
      if ($null -ne $bundleRes) {
        Expand-TokenTree $dst $pdRoots
        $pdDone++
        Ok ('已还原插件数据 ' + $slot.id + '：' + $bundleRes.Files + ' 个文件（' + $bundleRes.Packages + ' 个 bundle 包，校验失败 ' + $bundleRes.Bad + '）→ ' + $dst)
        if ($regKeep.Count -gt 0) {
          $keptNames = @()
          foreach ($rn in @($regKeep.Keys)) {
            try { [IO.File]::WriteAllBytes((Join-Path $dst $rn), $regKeep[$rn]); $keptNames += $rn }
            catch { Warn ('登记表保护写回失败：' + $rn + '（' + $_.Exception.Message + '）') }
          }
          if ($keptNames.Count -gt 0) { Ok ('登记表已保护：不采用推送端整份登记表（' + ($keptNames -join ', ') + '），保留本机按 ID 合并结果') }
        }
        continue
      }
      $slotSrc = Join-Path $pdSrc $slot.id
      if (-not (Test-Path -LiteralPath $slotSrc)) { continue }
      $n = Copy-TreeInto $slotSrc $dst $bk
      Expand-TokenTree $dst $pdRoots
      $pdDone++
      Ok ('已还原插件数据 ' + $slot.id + '：' + $n + ' 个文件 → ' + $dst)
      if ($regKeep.Count -gt 0) {
        $keptNames = @()
        foreach ($rn in @($regKeep.Keys)) {
          try { [IO.File]::WriteAllBytes((Join-Path $dst $rn), $regKeep[$rn]); $keptNames += $rn }
          catch { Warn ('登记表保护写回失败：' + $rn + '（' + $_.Exception.Message + '）') }
        }
        if ($keptNames.Count -gt 0) { Ok ('登记表已保护：不采用推送端整份登记表（' + ($keptNames -join ', ') + '），保留本机按 ID 合并结果') }
      }
    }
    # 0.4.109 P2：runtime 槽由 bundle/逐文件还原后，复核引导三件套再发启动就绪提示
    if (@($pdManifest.slots | Where-Object { $_.id -eq 'dsh-runtimes' }).Count -gt 0) {
      $rtBoot = Test-PrimaryRuntimeBootstrap $DshHome
      $script:PrimaryRuntimeBootstrapState = $rtBoot
      if ($rtBoot.Ready) {
        Ok '内置运行时引导三件套齐备（node.exe / python.exe / python312.dll）'
      } else {
        Warn ('内置运行时引导不完整，缺少：' + ($rtBoot.Missing -join ', '))
        Add-SyncNotice -Kind 'landing' -Path 'plugin-data/dsh-runtimes' -Reason ('运行时引导缺文件：' + ($rtBoot.Missing -join ', '))
      }
    }
    if ($pdDone -eq 0) { Warn '插件数据：没有可还原的槽（仓库里没有内容或都被排除）' }
  }
}

# 0.5.6-test.4：额外路径落点解析（还原与内容核对共用同一套规则）。
# 仓库 manifest 里的 src 是「源机」的绝对路径，换机后不能直接照抄：
#   1) 本机 config-sync-extra.json 里有同 id → 用本机配的路径（权威）
#   2) 没有同 id，但该路径在本机确实存在 → 沿用它
#   3) 都没有 → 视为未映射，跳过（还原时不落盘、核对时不计缺失），由调用方写通知
function Resolve-ExtraTarget([string]$Id, [string]$RepoSrc, $Roots) {
  $probe = $null
  try { $probe = Expand-TokenText $RepoSrc $Roots } catch { $probe = $null }
  $localHit = $null
  try {
    $exCfg = Get-SyncExtraConfig $DshHome
    foreach ($lp in @($exCfg.extra.paths)) {
      if ($lp -and [string]$lp.id -eq [string]$Id) { $localHit = $lp; break }
    }
  } catch { $localHit = $null }
  if ($localHit) {
    $src = [string]$localHit.src
    return [pscustomobject]@{ Ok = $true; Src = $(if ($src) { $src } else { $RepoSrc }); Probe = $probe; From = '本机配置' }
  }
  if ($probe -and (Test-Path -LiteralPath $probe)) {
    return [pscustomobject]@{ Ok = $true; Src = $RepoSrc; Probe = $probe; From = '仓库路径（本机已存在）' }
  }
  return [pscustomobject]@{ Ok = $false; Src = $null; Probe = $probe; From = '' }
}

if (-not (Test-SyncGroupEnabled $Scope 'extra')) {
  Warn '跳过（未勾选同步）：额外路径（extra）'
} else {
  $exSrc = Join-Path $RepoRoot 'extra'
  $exMf = Join-Path $exSrc 'manifest.json'
  if (-not (Test-Path -LiteralPath $exMf)) {
    Warn '仓库里没有 extra\manifest.json，跳过额外路径还原'
  } else {
    $exManifest = Get-Content -LiteralPath $exMf -Raw -Encoding utf8 | ConvertFrom-Json
    foreach ($it in @($exManifest.items)) {
      if (-not $it.id -or -not $it.src) { continue }
      if (-not (Test-SyncItemEnabled $Scope 'extra' $it.id)) { Warn ('跳过（已排除）：额外路径 ' + $it.id); continue }
      # 0.5.6-test.4：落点按「本机同 id」解析（见 Resolve-ExtraTarget）
      $exTgt = Resolve-ExtraTarget ([string]$it.id) ([string]$it.src) $pdRoots
      if (-not $exTgt.Ok) {
        $msg = ('本机没有配置这个额外路径（id={0}）。仓库里记的是源机路径 {1}，为避免写到错误位置已跳过：请在同步面板「额外路径」里添加同一个 id 的本机目录，然后重新拉取。' -f $it.id, $exTgt.Probe)
        Warn ('额外路径 ' + $it.id + '：' + $msg)
        Add-SyncNotice -Kind 'outside-roots' -Path ([string]$it.id) -Reason $msg
        continue
      }
      $useSrc = [string]$exTgt.Src
      $srcFrom = [string]$exTgt.From
      $expanded = Expand-TokenText $useSrc $pdRoots
      $miss = @(Get-MissingTokens $expanded)
      if ($miss.Count -gt 0) { Warn ('额外路径 ' + $it.id + ' 的目标路径展开后仍有未配置占位符：' + ($miss -join ',')); continue }
      $dst = $expanded.Replace('/', $BS)
      if (-not $dst) { continue }
      if ($it.kind -eq 'dir') {
        # 0.4.46：优先从 bundle 还原（autoRelease 打开后仓库逐文件副本已删）
        $bundleRes = Expand-BundlePartition $RepoRoot 'extra' $it.id $dst $T
        if ($null -ne $bundleRes) {
          Expand-TokenTree $dst $pdRoots
          Ok ('已还原额外路径 ' + $it.id + '：' + $bundleRes.Files + ' 个文件（' + $bundleRes.Packages + ' 个 bundle 包，校验失败 ' + $bundleRes.Bad + '）→ ' + $dst + '（路径来源：' + $srcFrom + '）')
          continue
        }
        $itemSrc = Join-Path $exSrc $it.id
        if (-not (Test-Path -LiteralPath $itemSrc)) { continue }
        if (-not (Test-Path -LiteralPath $dst)) { New-Item -ItemType Directory -Path $dst -Force | Out-Null }
        $bk = Join-Path $BackupDir ('extra-' + $it.id)
        $n = Copy-TreeInto $itemSrc $dst $bk
        Expand-TokenTree $dst $pdRoots
        Ok ('已还原额外路径 ' + $it.id + '：' + $n + ' 个文件 → ' + $dst + '（路径来源：' + $srcFrom + '）')
      } else {
        $leaf = Split-Path -Leaf ([string]$useSrc)
        $itemSrc = Join-Path $exSrc ($it.id + ([IO.Path]::GetExtension([string]$dst)))
        if (-not (Test-Path -LiteralPath $itemSrc)) {
          $itemSrc = Join-Path $exSrc $it.id
          if (-not (Test-Path -LiteralPath $itemSrc)) { continue }
        }
        $dstParent = Split-Path -Parent $dst
        if ($dstParent -and -not (Test-Path -LiteralPath $dstParent)) { New-Item -ItemType Directory -Path $dstParent -Force | Out-Null }
        if (Test-Path -LiteralPath $dst) {
          $bk = Join-Path $BackupDir ('extra-' + $leaf)
          $bkParent = Split-Path -Parent $bk
          if ($bkParent -and -not (Test-Path -LiteralPath $bkParent)) { New-Item -ItemType Directory -Path $bkParent -Force | Out-Null }
          Copy-Item -LiteralPath $dst -Destination $bk -Force
        }
        Copy-Item -LiteralPath $itemSrc -Destination $dst -Force
        # 只展开这一个文件（整目录展开会改到用户同目录下的其他文件）
        if (([IO.Path]::GetExtension([string]$dst)).ToLower() -notin @('.tgz', '.zip', '.png', '.jpg', '.jpeg', '.gif', '.ico', '.bmp', '.webp', '.exe', '.dll', '.wasm', '.pdf', '.dat', '.woff', '.woff2', '.ttf', '.otf', '.zst', '.zstd', '.pyc', '.enc', '.pak', '.pyd', '.msg', '.tcl', '.pyi', '.h', '.py')) {
          # 0.4.107：二进制字节级门控，防 U+FFFD 回写
          if (Test-SyncBinaryBytes ([IO.File]::ReadAllBytes($dst))) { continue }
          $raw = Read-TextPreserveBom $dst
          if ($raw -match '\{\{(APP_ROOT|DSH_HOME|WORKSPACE_HOME|ROOT:[A-Za-z0-9_.\-]+)\}\}') {
            $raw = Protect-LiteralTokens $raw
            $raw = Expand-TokenText $raw $pdRoots
            $raw = Restore-LiteralTokens $raw
            Write-TextPreserveBom $dst $raw
          }
        }
        Ok ('已还原额外路径 ' + $it.id + '：单个文件 → ' + $dst + '（路径来源：' + $srcFrom + '）')
      }
    }
  }
}


# 读归档里的插件版本：tgz 里是 package/package.json，zip 里是 <目录名>/package.json 或根 package.json。
# 读不出来返回 $null，调用方回退到 mtime 判据（不因为读不到就盲目重铺）。
function Compare-PluginVersion([string]$a, [string]$b) {
  $pa = $null; $pb = $null
  if ($a -match '^v?(\d+)\.(\d+)\.(\d+)') { $pa = @([int]$matches[1], [int]$matches[2], [int]$matches[3]) }
  if ($b -match '^v?(\d+)\.(\d+)\.(\d+)') { $pb = @([int]$matches[1], [int]$matches[2], [int]$matches[3]) }
  if ((-not $pa) -or (-not $pb)) { return $null }
  for ($i = 0; $i -lt 3; $i++) { if ($pa[$i] -gt $pb[$i]) { return 1 }; if ($pa[$i] -lt $pb[$i]) { return -1 } }
  return 0
}

function Get-ArchivePluginVersion([string]$archPath, [string]$dirName) {
  try {
    if ($archPath -like '*.tgz' -or $archPath -like '*.tar.gz') {
      $tar = Join-Path $env:SystemRoot 'System32\tar.exe'
      if (-not (Test-Path -LiteralPath $tar)) { return $null }
      # 0.4.61（issue #4）：EAP=Stop 下 `2>$null` 仍可能把 stderr 变成终止错误，这里同样临时放回 Continue。
      $eapPrev0 = $ErrorActionPreference
      $ErrorActionPreference = 'Continue'
      try { $json = & $tar -xzf $archPath -O package/package.json 2>$null }
      finally { $ErrorActionPreference = $eapPrev0 }
      if ($LASTEXITCODE -ne 0 -or -not $json) { return $null }
      return [string]((($json -join "`n")) | ConvertFrom-Json).version
    }
    if ($archPath -like '*.zip') {
      try { Add-Type -AssemblyName System.IO.Compression.FileSystem -ErrorAction Stop } catch { }
      $zip = [IO.Compression.ZipFile]::OpenRead($archPath)
      try {
        $entry = $zip.Entries | Where-Object { $_.FullName -match ("(^|[\\/])" + [regex]::Escape($dirName) + "[\\/]package\.json$") } | Select-Object -First 1
        if (-not $entry) { $entry = $zip.Entries | Where-Object { $_.FullName -match '^(package[\\/])?package\.json$' } | Select-Object -First 1 }
        if (-not $entry) { return $null }
        $sr = New-Object IO.StreamReader($entry.Open())
        try { return [string](($sr.ReadToEnd()) | ConvertFrom-Json).version } finally { $sr.Dispose() }
      } finally { $zip.Dispose() }
    }
  } catch { return $null }
  return $null
}

# ---------- 8. 就位本地插件（link: 依赖） ----------
if (Test-SyncGroupEnabled $Scope 'local-plugins') {
$needExtract = @()

# 新增：预先扫描本机已部署的插件基础名，避免同一插件的不同历史版本号重复报「没装」。
# 例如本机已装 dsh-config-sync-plugin-0.3.70，就不再为 0.3.57~0.3.69 各发一次 plugin-missing。
$installedBaseNames = @{}
Get-ChildItem -LiteralPath $AppRoot -Directory -Force -ErrorAction SilentlyContinue | ForEach-Object {
    $dName = $_.Name
    if ($dName -match '^(.+?)(-\d+\.\d+.*)$') {
        $installedBaseNames[$matches[1]] = $true
    }
}

foreach ($dirName in $localPluginMap.Keys) {
  if (-not (Test-SyncItemEnabled $Scope 'local-plugins' $dirName)) { continue }
  $target = Join-Path $AppRoot $dirName

  # 新增：若目录不存在，但同一插件的其他版本已装，跳过旧版本号的缺失检查
  if (-not (Test-Path -LiteralPath $target)) {
    $baseName = $localPluginMap[$dirName]
    if ($installedBaseNames.ContainsKey($baseName)) {
      continue
    }
  }

  if (Test-Path -LiteralPath $target) {
    # 已部署的目录不会被覆盖，否则插件升级永远到不了本机（仓库里的 tgz 更新了也没用）。
    # 判据改成比版本号：归档里的 package.json version vs 已部署目录的 version，不同才算新版本。
    # 以前比 mtime，而 git checkout/fetch 会把归档的 mtime 刷成当前时间 → 每轮同步都误判「有新版本」，
    # 于是反复改名备份 + 重新解压（实测 dsh-purge-1.1.92 与 .bak-时间戳 并存、每轮多搬一次目录就是这么来的）。
    $arch = Join-Path $RepoRoot "local-plugins\$dirName.tgz"
    if (-not (Test-Path -LiteralPath $arch)) { $arch = Join-Path $RepoRoot "local-plugins\$dirName.zip" }
    $archVer = if (Test-Path -LiteralPath $arch) { Get-ArchivePluginVersion $arch $dirName } else { $null }
    $depVer = $null
    $depPkgFile = Join-Path $target 'package.json'
    if (Test-Path -LiteralPath $depPkgFile) {
      try { $depVer = [string]((Get-Content -LiteralPath $depPkgFile -Raw -Encoding utf8 | ConvertFrom-Json).version) } catch { $depVer = $null }
    }
    $hasNewVersion = $false
    if ((Test-Path -LiteralPath $arch) -and $archVer -and $depVer) {
      $cmpVer = Compare-PluginVersion $archVer $depVer
      if ($null -ne $cmpVer) { $hasNewVersion = ($cmpVer -gt 0) } else { $hasNewVersion = ($archVer -ne $depVer) }
    } elseif (Test-Path -LiteralPath $arch) {
      # 读不到版本（老归档、结构异常）时退回 mtime，但要求比已部署目录新 10 秒以上，避免每轮误判
      $depTime = (@(Get-TreeFiles -Root $target -Quiet) | Sort-Object LastWriteTimeUtc -Descending | Select-Object -First 1).LastWriteTimeUtc
      if (-not $depTime) { $depTime = [datetime]::MinValue }
      $archTime = (Get-Item -LiteralPath $arch).LastWriteTimeUtc
      $hasNewVersion = $archTime -gt $depTime.AddSeconds(10)
    }
    if ($hasNewVersion) {
      Warn "本地插件有新版本，将重新部署：$target（$depVer → $archVer，旧目录先改名备份）"
      $bak = "$target.bak-" + (Get-Date -Format 'yyyyMMddHHmmss')
      Move-Item -LiteralPath $target -Destination $bak
      Ok "旧版本已备份为：$bak"
      # 同一插件只留刚生成的这一份备份：这些目录动辄几十兆，攒几次会把小盘塞满
      Get-ChildItem -LiteralPath $AppRoot -Directory -Force -ErrorAction SilentlyContinue |
        Where-Object { $_.Name -like "$dirName.bak-*" -and $_.FullName -ne $bak } |
        ForEach-Object {
          Remove-Item -LiteralPath $_.FullName -Recurse -Force -ErrorAction SilentlyContinue
          Warn ("已清理更旧的插件备份：" + $_.Name)
        }
      $needExtract += $dirName
    } else {
      Ok "本地插件已存在：$target"
    }
  } else {
    $needExtract += $dirName
  }
}
if ($needExtract.Count -gt 0) {
  # tar 在部分机器（精简 PATH、服务账户、非交互进程）里不在 PATH，必须用绝对路径
  $tarExe = Join-Path $env:SystemRoot 'System32\tar.exe'
  if (-not (Test-Path -LiteralPath $tarExe)) {
    $alt = Join-Path $env:SystemRoot 'System32\bsdtar.exe'
    if (Test-Path -LiteralPath $alt) { $tarExe = $alt } else { $tarExe = '' }
  }
  $staging = Join-Path $env:TEMP ("dshcfg-" + [guid]::NewGuid().ToString('N').Substring(0, 8))
  New-Item -ItemType Directory -Path $staging -Force | Out-Null
  foreach ($dirName in $needExtract) {
    $tgz = Join-Path $RepoRoot "local-plugins\$dirName.tgz"
    $zip = Join-Path $RepoRoot "local-plugins\$dirName.zip"
    $out = Join-Path $staging $dirName
    if (Test-Path -LiteralPath $tgz) {
      if ([string]::IsNullOrEmpty($tarExe)) { Die "找不到 tar.exe（$env:SystemRoot\System32\tar.exe），无法解压 $tgz" }
      New-Item -ItemType Directory -Path $out -Force | Out-Null
      # 0.4.61（issue #4）：tar 在 Windows 上会往 stderr 写提示（"Removing leading drive letter…"），
      # 本脚本 $ErrorActionPreference='Stop' 时它会被提升成终止错误。解包期间临时放回 Continue。
      $eapPrev = $ErrorActionPreference
      $ErrorActionPreference = 'Continue'
      try { & $tarExe -xzf $tgz -C $out 2>&1 | ForEach-Object { if ($_ -is [System.Management.Automation.ErrorRecord]) { Write-Verbose ([string]$_.Exception.Message) } } }
      finally { $ErrorActionPreference = $eapPrev }
      if ($LASTEXITCODE -ne 0) { Die "解压失败：$tgz（tar 退出码 $LASTEXITCODE）" }
      # npm tgz 的根目录是 package/；pnpm publish 重打包的根目录是 包名/ —— 两种都摊平（0.4.21）
      $pkgDir = Join-Path $out 'package'
      if (-not (Test-Path -LiteralPath $pkgDir)) {
        $altDir = Get-ChildItem -LiteralPath $out -Directory | Where-Object { Test-Path -LiteralPath (Join-Path $_.FullName 'package.json') } | Select-Object -First 1
        if ($altDir) { $pkgDir = $altDir.FullName }
      }
      if (Test-Path -LiteralPath $pkgDir) {
        $final = Join-Path $AppRoot $dirName
        if (Test-Path -LiteralPath $final) { Remove-Item -LiteralPath $final -Recurse -Force }
        Move-Item -LiteralPath $pkgDir -Destination $final
      }
      Ok "已解压并部署：$final"
    } elseif (Test-Path -LiteralPath $zip) {
      Expand-Archive -LiteralPath $zip -DestinationPath $out -Force
      $inner = Join-Path $out $dirName
      if (-not (Test-Path -LiteralPath $inner)) { $inner = $out }
      $final = Join-Path $AppRoot $dirName
      if (Test-Path -LiteralPath $final) { Remove-Item -LiteralPath $final -Recurse -Force }
      Move-Item -LiteralPath $inner -Destination $final
      Ok "已解压并部署：$final"
    } else {
      Warn "仓库里没有 $dirName 的归档，跳过（该插件会装不上）"
      Add-SyncNotice -Kind 'plugin-missing' -Path $dirName -Reason ('仓库的 local-plugins\ 里没有这个源码插件包的归档（.tgz/.zip），本机装不上。在主力机跑 capture.ps1 -PackLocalPlugins 打包并推送，然后在本机重新拉取一次。')
    }
  }
  Remove-Item -LiteralPath $staging -Recurse -Force -ErrorAction SilentlyContinue
}
} else { Warn '跳过（未勾选同步）：本地源码插件包（local-plugins）' }

# ---------- 9. pnpm install ----------
if ($SkipInstall) {
  Warn "已指定 -SkipInstall，跳过依赖安装。插件需要手动处理后再启动。"
} else {
  $nodeExe = Join-Path $AppRoot 'resources\runtime\primary-runtime\dependencies\node\bin\node.exe'
  $pnpmCjs = Join-Path $AppRoot 'resources\runtime\primary-runtime\dependencies\pnpm\bin\pnpm.cjs'
  Push-Location $ProfileDir
  try {
    $installed = $false
    $skipBecauseReady = $false
    if ((Test-Path -LiteralPath $nodeExe) -and (Test-Path -LiteralPath $pnpmCjs)) {
      Say "  使用客户端内置 pnpm 安装依赖（严格按 lockfile）..."
      & $nodeExe $pnpmCjs install --frozen-lockfile
      $code = $LASTEXITCODE
      if ($code -ne 0) {
        # 严格模式失败最常见的原因是 lockfile 与 package.json 的 specifier 对不上（老仓库的盘符残留、
        # 或捕获机和本机的依赖清单本来就有差异）。这时按 package.json 重新解析一次并重写 lockfile。
        Warn "pnpm install --frozen-lockfile 返回 $code，改为 --no-frozen-lockfile 重试（会就地重写 pnpm-lock.yaml）..."
        & $nodeExe $pnpmCjs install --no-frozen-lockfile
        $code = $LASTEXITCODE
        if ($code -eq 0) { Warn "已用 --no-frozen-lockfile 装好；记得回主力机跑 capture，把新 lockfile 提交回仓库" }
      }
      $installed = ($code -eq 0)
    } elseif (Get-Command pnpm -ErrorAction SilentlyContinue) {
      Say "  使用系统 pnpm 安装依赖..."
      & pnpm install --frozen-lockfile
      if ($LASTEXITCODE -ne 0) { & pnpm install --no-frozen-lockfile }
      $installed = ($LASTEXITCODE -eq 0)
    } else {
      # 找不到 pnpm（客户端内置路径随版本变、系统也可能没装）时不能一律 exit 1：
      # post-exit 会把 apply 的非零退出码当成「拉取失败」，接着自动回滚仓库和配置，
      # 于是拉取明明成功了却被打回原状（真实故障：18 项全选云端、快进完成后又被回滚）。
      # 只要 profile 里 node_modules 已经存在，依赖就是可用的，按成功处理。
      $nodeModules = Join-Path $ProfileDir 'node_modules'
      if (Test-Path -LiteralPath $nodeModules) {
        $installed = $true
        $skipBecauseReady = $true
      } else {
        Warn "找不到 pnpm，且 $nodeModules 不存在，跳过安装。请手动在 $ProfileDir 执行 pnpm install --frozen-lockfile"
        Pop-Location
        exit 1
      }
    }
    if ($installed) {
      if ($skipBecauseReady) { Ok '依赖已就绪（profile 里已有 node_modules），无需 pnpm 安装' }
      else { Ok '依赖安装完成' }
    }
    else { Warn "pnpm install 仍未成功，依赖没装上（下面的自检会把缺的插件列出来）" }
  } finally {
    Pop-Location
  }
}

# ---------- 9.5 内置运行时链接修复 ----------
# 客户端升级会清空 resources\runtime，装卸插件所依赖的 pnpm 路径随之失效
# （报错形如 Cannot find module ...\dependencies\pnpm\bin\pnpm.mjs）。
# 每次落地都幂等补回一次链接；已在就别动，是真实目录也别动。
Repair-PrimaryRuntimeLink $AppRoot $DshHome
if ($null -eq $script:PrimaryRuntimeBootstrapState) {
  $script:PrimaryRuntimeBootstrapState = Test-PrimaryRuntimeBootstrap $DshHome
}
if (-not $script:PrimaryRuntimeBootstrapState.Ready) {
  Warn ('内置运行时引导不完整（缺 ' + ($script:PrimaryRuntimeBootstrapState.Missing -join ', ') + '），不发出启动就绪提示')
}

# ---------- 9.6 清理卸载残留：孤儿链接 + 冗余插件备份 ----------
# 插件卸载会删安装目录、package.json 依赖、cordis 段，却常常漏掉 profile\node_modules 里那条
# junction（实测 dsh-image-search：目标目录删了、链接还指着它）。这类断链 pnpm 管不着——平铺布局下
# 它只按 lockfile 重装，而链接不是它建的；同步过去也从来不清理，于是一直挂到下次重装。
# 判据只认同时成立的三种情况，宁可漏删也不误删正常依赖：
#   ① 是链接（Junction / SymbolicLink）
#   ② 所有 Target 都不存在
#   ③ 不在 package.json 的 dependencies 里
if (Test-SyncGroupEnabled $Scope 'profile') {
  $nmDir = Join-Path $ProfileDir 'node_modules'
  if (Test-Path -LiteralPath $nmDir) {
    $depNames = @()
    try { $depNames = @((Get-Content -LiteralPath (Join-Path $ProfileDir 'package.json') -Raw -Encoding utf8 | ConvertFrom-Json).dependencies.PSObject.Properties.Name) } catch { $depNames = @() }

    $candidates = New-Object System.Collections.ArrayList
    Get-ChildItem -LiteralPath $nmDir -Force -ErrorAction SilentlyContinue | ForEach-Object {
      [void]$candidates.Add([pscustomobject]@{ Rel = $_.Name; Item = $_ })
    }
    foreach ($sc in (Get-ChildItem -LiteralPath $nmDir -Force -Directory -ErrorAction SilentlyContinue | Where-Object { $_.Name -like '@*' -and -not $_.LinkType })) {
      Get-ChildItem -LiteralPath $sc.FullName -Force -ErrorAction SilentlyContinue | ForEach-Object {
        [void]$candidates.Add([pscustomobject]@{ Rel = ($sc.Name + '/' + $_.Name); Item = $_ })
      }
    }

    $pruned = 0
    foreach ($c in $candidates) {
      $it = $c.Item
      if (-not $it.LinkType) { continue }
      if ($depNames -contains $c.Rel) { continue }
      $alive = $false
      foreach ($tg in @($it.Target)) { if ($tg -and (Test-Path -LiteralPath $tg)) { $alive = $true; break } }
      if ($alive) { continue }
      try {
        # junction 必须用 Directory.Delete 删链接本身；Remove-Item -Recurse 在旧实现里可能顺着链接删到目标
        if ($it.PSIsContainer) { [IO.Directory]::Delete($it.FullName, $false) }
        else { [IO.File]::Delete($it.FullName) }
        $pruned++
        Warn ("已清理孤儿链接（卸载残留）：{0} → 目标不存在 {1}" -f $c.Rel, ($it.Target -join ','))
      } catch {
        Warn ("孤儿链接删不掉（可能被占用）：{0} → {1}" -f $c.Rel, $_.Exception.Message)
      }
    }
    if ($pruned -gt 0) { Ok "已清理 $pruned 个孤儿链接" } else { Ok '没有孤儿链接' }
  }

  # 插件备份：<目录>.bak-<时间戳> 是「旧目录先改名备份」留下的。同版本备份毫无价值（内容就是刚
  # 铺上去的那一份），直接清掉；版本不同的只留最新一份。主目录已不存在的备份保留（可能是唯一回滚点）。
  $bakDirs = @(Get-ChildItem -LiteralPath $AppRoot -Directory -Force -ErrorAction SilentlyContinue | Where-Object { $_.Name -match '^(.+)\.bak-\d{14}$' })
  if ($bakDirs.Count -gt 0) {
    $bm = 0
    foreach ($g in ($bakDirs | Group-Object { [regex]::Match($_.Name, '^(.+)\.bak-\d{14}$').Groups[1].Value })) {
      $livePkg = Join-Path (Join-Path $AppRoot $g.Name) 'package.json'
      $liveVer = $null
      if (Test-Path -LiteralPath $livePkg) { try { $liveVer = [string]((Get-Content -LiteralPath $livePkg -Raw -Encoding utf8 | ConvertFrom-Json).version) } catch { } }
      if (-not $liveVer) { continue }
      $keep = ($g.Group | Sort-Object Name -Descending | Select-Object -First 1)
      foreach ($b in $g.Group) {
        $bPkg = Join-Path $b.FullName 'package.json'
        $bVer = $null
        if (Test-Path -LiteralPath $bPkg) { try { $bVer = [string]((Get-Content -LiteralPath $bPkg -Raw -Encoding utf8 | ConvertFrom-Json).version) } catch { } }
        $same = ($bVer -and ($bVer -eq $liveVer))
        $latest = ($b.FullName -eq $keep.FullName)
        if ($same -or (-not $latest)) {
          Remove-Item -LiteralPath $b.FullName -Recurse -Force -ErrorAction SilentlyContinue
          $bm++
          Warn ("已清理插件备份：{0}（{1}）" -f $b.Name, $(if ($same) { '与在用版本相同，冗余' } else { '只保留最新一份' }))
        }
      }
    }
    if ($bm -eq 0) { Ok '插件备份无需清理' }
  }
}
# 0.4.107：判断「仓库文本含 {{APP_ROOT}} 等占位符、落地文本已展开为本机路径」
# 是否属于设计内差异。两边统一经 Expand-TokenText → ConvertTo-TokenText 归一到
# 占位符空间（并统一 LF）再比；非文本、过大或仓库端不含占位符时返回 $false。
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
function Invoke-PullContentVerify {
  # 0.4.28：逐文件核对「仓库 → 本机」的内容一致性。
  # 0.4.27 的落地检查只有结构判据，没有一条能发现「文件没落地 / 落地了但内容不同」。
  # 这里对四个数据区（settings / skills / presets / plugin-data / extra / workspace / conversations）
  # 枚举仓库侧文件，逐个确认本机存在且哈希相同；并做总量比对。
  # 只读：不修、不删、不覆盖，结果进 pull-landing-check.json。
  $stat = [ordered]@{ checked = 0; missing = 0; diff = 0; skipped = 0; byteSampled = 0; byteSampleSkipped = 0; byteDiff = 0; conversationSampled = 0; conversationPolluted = 0; issues = [System.Collections.Generic.List[string]]::new() }
  # 0.4.55：pull 落地核对性能。阈值/工作区哈希开关来自 config-sync-toggles（随仓库跨机同步）。
  $cvMaxFiles = Get-SyncToggleNum $T 'landing.contentVerifyMaxFiles'
  $cvWsHash   = Test-SyncToggle $T 'landing.contentVerifyWorkspace'
  $cvProcessed = 0
  $cvSw = [System.Diagnostics.Stopwatch]::StartNew()
  # 0.4.111 P3-5：落地核对开始时刻；用于识别核对期间被外部（运行中的 DSH）改写的文件
  $cvStartedAt = Get-Date
  $cvDiffTargets = [System.Collections.Generic.List[string]]::new()
  $cvProgressEvery = 500
  $cvDegradedZones = [System.Collections.Generic.List[string]]::new()
  $pairs = @(
    @{ Repo = 'skills';        Dst = (Join-Path $DshHome 'skills');         Label = 'skills' },
    @{ Repo = 'presets';       Dst = (Join-Path $DshHome '.agent-presets'); Label = 'presets' },
    @{ Repo = 'settings';      Dst = $DshHome;                              Label = 'settings' },
    @{ Repo = 'plugin-data';   Dst = $DshHome;                              Label = 'plugin-data' },
    @{ Repo = 'extra';         Dst = $DshHome;                              Label = 'extra' },
    # 0.4.29：mnemon 也纳入内容核对，直映目录，但因为 apply 会展开里面的绝对路径，
    # 仓库文本与本机文本天然不同 → 只核「文件是否落地」（missing-only），不做哈希比较。
    @{ Repo = 'mnemon';        Dst = (Join-Path $AppRoot 'mnemon');          Label = 'mnemon'; Direct = $true; MissingOnly = $true }
  )
  $maxReport = 12
  $cvIssueOmitted = 0
  $verifyRoots = Get-SyncRoots $DshHome $AppRoot $WorkspaceHome
  foreach ($p in $pairs) {
    $srcRoot = Join-Path $RepoRoot $p.Repo
    if (-not (Test-Path -LiteralPath $srcRoot)) { continue }
    # settings 的仓库结构带一层「逻辑路径」，本机落点由固定映射决定，这里不做通用核对。
    if ($p.Label -eq 'settings') { continue }
    $missingOnly = [bool]$p.MissingOnly
    if ($p.Label -eq 'plugin-data' -or $p.Label -eq 'extra') {
      # manifest 决定本机落点；0.4.108 起除「仓库有、本机缺」外再做长度/哈希/抽样字节核对，
      # 设计内 token 展开先由 Test-SyncTokenNormalizedEqual 归一豁免，归一后仍不同才计 diff。
      $mf = Join-Path $srcRoot 'manifest.json'
      if (-not (Test-Path -LiteralPath $mf)) { continue }
      try { $mfObj = Get-Content -LiteralPath $mf -Raw -Encoding UTF8 | ConvertFrom-Json } catch { $mfObj = $null }
      if (-not $mfObj) { continue }
      $items = if ($p.Label -eq 'plugin-data') { @($mfObj.slots) } else { @($mfObj.items) }
      foreach ($it in $items) {
        if (-not $it -or -not $it.id -or -not $it.src) { continue }
        $slotSrc = Join-Path $srcRoot ([string]$it.id)
        if (-not (Test-Path -LiteralPath $slotSrc)) {
          $slotSrc = Join-Path $srcRoot (([string]$it.id) + ([IO.Path]::GetExtension([string]$it.src)))
          if (-not (Test-Path -LiteralPath $slotSrc)) { continue }
        }
        $expanded = $null
        if ($p.Label -eq 'extra') {
          # 0.5.6-test.4：与还原同一套解析规则；本机没映射就不计缺失（否则会误报「仓库里 2 个文件本机没有」）
          $exTgtV = Resolve-ExtraTarget ([string]$it.id) ([string]$it.src) $verifyRoots
          if (-not $exTgtV.Ok) { $stat.skipped++; continue }
          $expanded = Expand-TokenText ([string]$exTgtV.Src) $verifyRoots
        } else {
          $expanded = Expand-TokenText ([string]$it.src) $verifyRoots
        }
        $miss = @(Get-MissingTokens $expanded)
        if ($miss.Count -gt 0) { $stat.skipped++; continue }
        $dst = $expanded.Replace('/', $BS)
        foreach ($f in @(Get-TreeFiles -Root $slotSrc -Quiet)) {
          $rel = Get-RelPath $slotSrc $f.FullName
          if (-not $rel) { continue }
          # 0.5.6-test.6：storages 里的登记表按设计不采用推送端版本（本机按 ID 合并后受保护），
          # 核对时不能再报成 diff —— 否则每次拉取都会刷一条「落地后验证未通过」。
          if (([string]$it.id -ieq 'storages') -and ($slotSrc -match '(?i)\\plugin-data\\[^\\]+$') -and (Test-SyncToggle $T 'pluginData.storagesRegistryExclude')) {
            $topR = ($rel -split '\\')[0]
            if ($topR -match '^(?i)(workspace\.json(\..*)?|workspace-archives.*\.json|session_projcache)$') { $stat.skipped++; continue }
          }
          $target = if ((Get-Item -LiteralPath $slotSrc -Force).PSIsContainer) { Join-Path $dst $rel } else { $dst }
          if (-not (Test-Path -LiteralPath $target)) {
            $stat.missing++
            if ($stat.issues.Count -lt $maxReport) { $stat.issues.Add(('missing:' + $p.Label + '/' + $it.id + '/' + $rel)) | Out-Null }
            else { $cvIssueOmitted++ }
            continue
          }
          $stat.checked++
          try {
            $srcLen = [long]$f.Length
            $dstLen = [long](Get-Item -LiteralPath $target -Force).Length
            $isDiff = $false
            if ($srcLen -ne $dstLen) {
              if (-not (Test-SyncTokenNormalizedEqual $f.FullName $target $verifyRoots)) { $isDiff = $true }
            } elseif ((Get-FileHashFast $f.FullName) -ne (Get-FileHashFast $target)) {
              if (-not (Test-SyncTokenNormalizedEqual $f.FullName $target $verifyRoots)) { $isDiff = $true }
            }
            if ($isDiff) {
              $stat.byteDiff++
              $stat.diff++
              if ($target) { $cvDiffTargets.Add($target) | Out-Null }
              if ($stat.issues.Count -lt $maxReport) { $stat.issues.Add(('diff:' + $p.Label + '/' + $it.id + '/' + $rel)) | Out-Null }
              else { $cvIssueOmitted++ }
            } else {
              $stat.byteSampled++
            }
          } catch {
            $stat.byteSampleSkipped++
          }
        }
      }
      continue
    }
    $zoneFiles = @(Get-TreeFiles -Root $srcRoot -Quiet)
    $zoneDegraded = ($cvMaxFiles -gt 0 -and $zoneFiles.Count -gt $cvMaxFiles)
    if ($zoneDegraded) {
      $cvDegradedZones.Add(($p.Label + '(' + $zoneFiles.Count + ')')) | Out-Null
      Say ("  落地核对：{0} 区 {1} 个文件超过阈值 {2}，本轮只核缺失、不逐文件哈希（可调高 landing.contentVerifyMaxFiles）" -f $p.Label, $zoneFiles.Count, $cvMaxFiles)
    }
    foreach ($f in $zoneFiles) {
      $cvProcessed++
      if (($cvProcessed % $cvProgressEvery) -eq 0) {
        Say ("  落地核对进度：已处理 {0} 个（核 {1} / 缺 {2} / 异 {3}），用时 {4:N0}s" -f $cvProcessed, $stat.checked, $stat.missing, $stat.diff, $cvSw.Elapsed.TotalSeconds)
      }
      $rel = Get-RelPath $srcRoot $f.FullName
      if (-not $rel) { continue }
      # mnemon 的开关分区：关闭的分区不核对落地（本机不该有、也不该被要求有）
      if ($p.Label -eq 'mnemon' -and -not (Test-MnemonRelEnabled $T $rel $AppRoot $DshHome)) { $stat.skipped++; continue }
      $dst = Join-Path $p.Dst $rel
      if (-not (Test-Path -LiteralPath $dst)) {
        $stat.missing++
        if ($stat.issues.Count -lt $maxReport) { $stat.issues.Add(('missing:' + $p.Label + '/' + $rel)) | Out-Null }
        else { $cvIssueOmitted++ }
        continue
      }
      $stat.checked++
      # mnemon 只查落地、不比哈希：apply 会把仓库里的 token 展开成本机路径，内容本就不同。
      if ($missingOnly) { continue }
      # 0.4.55：大目录降级时只确认存在，不做 SHA256（避免收尾长时间满载）。
      if ($zoneDegraded) { continue }
      # 0.4.55：size 不同必为内容不同，先比长度，省掉双端全量哈希。
      $dstItem = Get-Item -LiteralPath $dst -Force
      if ($f.Length -ne [long]$dstItem.Length) {
        # 0.4.107：仓库侧含 {{APP_ROOT}} 等占位符、落地侧已展开为本机路径时，
        # 统一归一到占位符空间再比，避免把设计内展开误报成 diff。
        if (Test-SyncTokenNormalizedEqual $f.FullName $dst $verifyRoots) { continue }
        $stat.diff++
        if ($dst) { $cvDiffTargets.Add($dst) | Out-Null }
        if ($stat.issues.Count -lt $maxReport) { $stat.issues.Add(('diff:' + $p.Label + '/' + $rel)) | Out-Null }
        else { $cvIssueOmitted++ }
        continue
      }
      if ((Get-FileHashFast $f.FullName) -ne (Get-FileHashFast $dst)) {
        if (Test-SyncTokenNormalizedEqual $f.FullName $dst $verifyRoots) { continue }
        $stat.diff++
        if ($dst) { $cvDiffTargets.Add($dst) | Out-Null }
        if ($stat.issues.Count -lt $maxReport) { $stat.issues.Add(('diff:' + $p.Label + '/' + $rel)) | Out-Null }
        else { $cvIssueOmitted++ }
      }
    }
  }
  # 工作区：仓库 workspace\<slot>\ ↔ 本机登记表里的 path（自己从 workspace-registry.json 复算落点，
  # 不复用 Sync-WorkspaceApply 的局部 $plan —— 那是函数内作用域）
  $wsRoot = Join-Path $RepoRoot 'workspace'
  $wsRegPath = Join-Path $wsRoot 'workspace-registry.json'
  if ((Test-Path -LiteralPath $wsRoot) -and (Test-Path -LiteralPath $wsRegPath)) {
    $appRootFwd = $AppRoot.Replace($BS, '/').TrimEnd('/')
    $wsHomeFwd = $WorkspaceHome.Replace($BS, '/').TrimEnd('/')
    $wreg = $null
    try { $wreg = Get-Content -LiteralPath $wsRegPath -Raw -Encoding UTF8 | ConvertFrom-Json } catch { $wreg = $null }
    foreach ($w in @(if ($wreg) { $wreg.workspaces } else { @() })) {
      if (-not $w) { continue }
      if (-not (Test-SyncItemEnabled $Scope 'workspace' ([string]$w.id))) { continue }
      $slot = [string]$w.slot
      if (-not $slot) { continue }
      $slotRoot = Join-Path $wsRoot $slot
      if (-not (Test-Path -LiteralPath $slotRoot)) { continue }
      $lp = ([string]$w.path).Replace($BS, '/').Replace($AppRootToken, $appRootFwd).Replace($WorkspaceHomeToken, $wsHomeFwd)
      $localPath = $lp.TrimEnd('/').Replace('/', $BS)
      if (-not $localPath) { continue }
      $wsAll = @(Get-TreeFiles -Root $slotRoot -Quiet)
      $wsEligible = 0
      foreach ($f0 in $wsAll) {
        $rel0 = Get-RelPath $slotRoot $f0.FullName
        if ($rel0 -and -not (Test-WorkspaceIgnored $rel0) -and [long]$f0.Length -le $wsMaxFileBytes) { $wsEligible++ }
      }
      # 0.4.109：与还原段（246）和计数段（2595）一致，limits.defaultWorkspaceFiles=false 时
      # 默认工作区内容本就不还原，落地核对不能把该槽文件报 missing/degraded。
      if ($slot -ieq 'default-workspace' -and -not (Test-SyncToggle $T 'limits.defaultWorkspaceFiles')) {
        $stat.skipped += $wsEligible
        continue
      }
      # 0.4.55：工作区槽位默认不逐文件哈希（跨机运行时改写/换行/构建产物会造成大量噪音 diff），
      # 或候选文件数超过 landing.contentVerifyMaxFiles 时降级为只核缺失/计数。
      $wsDegraded = (-not $cvWsHash) -or ($cvMaxFiles -gt 0 -and $wsEligible -gt $cvMaxFiles)
      if ($wsDegraded) {
        $wsReason = if (-not $cvWsHash) { '工作区逐文件哈希默认关闭（landing.contentVerifyWorkspace=false）' } else { ("候选 {0} 个超过阈值 {1}" -f $wsEligible, $cvMaxFiles) }
        $cvDegradedZones.Add(('workspace/' + $slot + '(' + $wsEligible + ')')) | Out-Null
        Say ("  落地核对：工作区槽位 {0} 候选 {1} 个，{2}，本轮只核缺失/计数、不逐文件哈希" -f $slot, $wsEligible, $wsReason)
      }
      foreach ($f in $wsAll) {
        $cvProcessed++
        if (($cvProcessed % $cvProgressEvery) -eq 0) {
          Say ("  落地核对进度：已处理 {0} 个（核 {1} / 缺 {2} / 异 {3}），用时 {4:N0}s" -f $cvProcessed, $stat.checked, $stat.missing, $stat.diff, $cvSw.Elapsed.TotalSeconds)
        }
        $rel = Get-RelPath $slotRoot $f.FullName
        if (-not $rel) { continue }
        if (Test-WorkspaceIgnored $rel) { $stat.skipped++; continue }
        if ($f.Length -gt $wsMaxFileBytes) { $stat.skipped++; continue }
        $dst = Join-Path $localPath $rel
        if (-not (Test-Path -LiteralPath $dst)) {
          $stat.missing++
          if ($stat.issues.Count -lt $maxReport) { $stat.issues.Add(('missing:workspace/' + $slot + '/' + $rel)) | Out-Null } else { $cvIssueOmitted++ }
          continue
        }
        $stat.checked++
        if ($wsDegraded) { continue }
        $dstItem = Get-Item -LiteralPath $dst -Force
        if ($f.Length -ne [long]$dstItem.Length) {
          $stat.diff++
          if ($dst) { $cvDiffTargets.Add($dst) | Out-Null }
          if ($stat.issues.Count -lt $maxReport) { $stat.issues.Add(('diff:workspace/' + $slot + '/' + $rel)) | Out-Null } else { $cvIssueOmitted++ }
          continue
        }
        if ((Get-FileHashFast $f.FullName) -ne (Get-FileHashFast $dst)) {
          $stat.diff++
          if ($dst) { $cvDiffTargets.Add($dst) | Out-Null }
          if ($stat.issues.Count -lt $maxReport) { $stat.issues.Add(('diff:workspace/' + $slot + '/' + $rel)) | Out-Null } else { $cvIssueOmitted++ }
        }
      }
    }
  }
  # 0.4.108：conversations 语义抽样核对（防止「整文件字节一致但会话事件重复两遍」被落地核对掩盖）。
  # 用 session-log-guard.mjs check 解码首帧与全部事件行，检测 frame0HasBody / 重复 seq /
  # 仓库与本机 seq 集合差异；首帧含正文即 0.4.106 历史污染的标志。
  $cvConvSample = Get-SyncToggleNum $T 'landing.contentVerifyConversationSample'
  if ($cvConvSample -le 0) { $cvConvSample = 12 }
  $convRoot = Join-Path $RepoRoot 'conversations\sessions'
  # 0.4.109：包内 ..\tools\session-log-guard.mjs 优先，旧 runtime\tools 残留须经 frame0HasBody 鉴权
  $guardMjs = Join-Path $PSScriptRoot '..\tools\session-log-guard.mjs'
  $convNode = Join-Path $AppRoot 'resources\runtime\primary-runtime\dependencies\node\bin\node.exe'
  if (-not (Test-Path -LiteralPath $guardMjs)) { $guardMjs = Get-SessionLogGuardPath $PSScriptRoot $RepoRoot }
  if (-not (Test-Path -LiteralPath $convNode)) { $nd = Get-Command node -ErrorAction SilentlyContinue; if ($nd) { $convNode = $nd.Source } }
  if ((Test-Path -LiteralPath $convRoot) -and (Test-Path -LiteralPath $guardMjs) -and (Test-Path -LiteralPath $convNode)) {
    $convFiles = @(Get-TreeFiles -Root $convRoot -Quiet | Where-Object { $_.Name -eq 'session.v4.jsonl.zstd' })
    $convN = $convFiles.Count
    if ($convN -gt 0) {
      $step = [math]::Max(1, [int][math]::Floor($convN / $cvConvSample))
      $picked = @()
      for ($i = 0; $i -lt $convN -and $picked.Count -lt $cvConvSample; $i += $step) { $picked += $convFiles[$i] }
      foreach ($cf in $picked) {
        $cvProcessed++
        $rel = Get-RelPath $convRoot $cf.FullName
        $stat.conversationSampled++
        try {
          $sid = Split-Path -Leaf (Split-Path -Parent $cf.FullName)
          $sessionsLocal = Join-Path $DshHome 'sessions'
          $localConv = $null
          if (Test-Path -LiteralPath $sessionsLocal) {
            $localConv = @(Get-ChildItem -LiteralPath $sessionsLocal -Directory -Filter ('*' + $sid + '*') -ErrorAction SilentlyContinue |
              ForEach-Object { Join-Path $_.FullName 'session.v4.jsonl.zstd' } |
              Where-Object { Test-Path -LiteralPath $_ } | Select-Object -First 1)
          }
          $argsGuard = @($guardMjs, 'check', $cf.FullName)
          if ($localConv) { $argsGuard += ([string]$localConv) }
          $gOut = (& $convNode @argsGuard 2>$null) -join "`n"
          $gObj = $gOut | ConvertFrom-Json
          $self = $gObj.self
          $bad = (-not [bool]$self.ok) -or [bool]$self.frame0HasBody -or ([int]$self.duplicates -gt 0)
          if (-not $bad -and $gObj.other) {
            $bad = (-not [bool]$gObj.other.ok) -or ($gObj.compare.seqs.relation -ne 'equal')
          }
          if ($bad) {
            $stat.conversationPolluted++
            $stat.byteDiff++
            $stat.diff++
            if ($localConv) { $cvDiffTargets.Add([string]$localConv) | Out-Null }
            if ($stat.issues.Count -lt $maxReport) { $stat.issues.Add(('diff:conversations/' + $rel + '(frame0HasBody/duplicateSeq/seqMismatch)')) | Out-Null }
            else { $cvIssueOmitted++ }
          } else {
            $stat.byteSampled++
          }
        } catch {
          $stat.byteSampleSkipped++
        }
      }
    }
  }
  # 总量比对（landing.countCompare，默认开）：0.4.27 唯一的计数比对是「会话目录数 > 0」，
  # 一个目录里少一半文件完全看不出来。这里按区统计「仓库文件数 vs 本机应有文件数」，
  # 差额写进 pull-landing-check.json 的 counts 段。只报告，不阻断。
  $counts = [ordered]@{}
  if (Test-SyncToggle $T 'landing.countCompare') {
    foreach ($p in @(
        @{ Key = 'skills'; Repo = 'skills'; Dst = (Join-Path $DshHome 'skills') },
        @{ Key = 'presets'; Repo = 'presets'; Dst = (Join-Path $DshHome '.agent-presets') },
        # 0.4.29：mnemon 只统计「已开启分区」的仓库文件数，避免关闭分区的本机文件造成假差额
        @{ Key = 'mnemon'; Repo = 'mnemon'; Dst = (Join-Path $AppRoot 'mnemon'); Mnemon = $true }
      )) {
      $cSrc = Join-Path $RepoRoot $p.Repo
      if (-not (Test-Path -LiteralPath $cSrc)) { continue }
      $repoFiles = @(Get-TreeFiles -Root $cSrc -Quiet)
      if ([bool]$p.Mnemon) { $repoFiles = @($repoFiles | Where-Object { Test-MnemonRelEnabled $T (Get-RelPath $cSrc $_.FullName) $AppRoot $DshHome }) }
      $repoN = $repoFiles.Count
      $localN = 0
      if (Test-Path -LiteralPath $p.Dst) {
        $lf = @(Get-TreeFiles -Root $p.Dst -Quiet)
        # 本机侧的关闭分区文件也排除，保持口径一致
        if ([bool]$p.Mnemon) { $lf = @($lf | Where-Object { Test-MnemonRelEnabled $T (Get-RelPath $p.Dst $_.FullName) $AppRoot $DshHome }) }
        $localN = $lf.Count
      }
      $counts[$p.Key] = [ordered]@{ repo = $repoN; local = $localN; delta = ($repoN - $localN) }
      if ($repoN -gt $localN) {
        $stat.issues.Add(('count-short:' + $p.Key)) | Out-Null
        Add-SyncNotice -Kind 'landing' -Path ('count/' + $p.Key) -Reason ('仓库 {0} 个文件，本机只有 {1} 个（差 {2} 个）' -f $repoN, $localN, ($repoN - $localN))
      }
    }
    # 0.4.31：plugin-data 按槽核对「仓库文件数 vs 本机应有文件数」，差额写 count-short:plugin-data/<slot>。
    $pdCountSrc = Join-Path $RepoRoot 'plugin-data'
    $pdCountMf = Join-Path $pdCountSrc 'manifest.json'
    if (Test-Path -LiteralPath $pdCountMf) {
      try { $pdCountObj = Get-Content -LiteralPath $pdCountMf -Raw -Encoding UTF8 | ConvertFrom-Json } catch { $pdCountObj = $null }
      foreach ($slot in @(if ($pdCountObj) { $pdCountObj.slots } else { @() })) {
        if (-not $slot -or -not $slot.id -or -not $slot.src) { continue }
        $slotRepo = Join-Path $pdCountSrc ([string]$slot.id)
        if (-not (Test-Path -LiteralPath $slotRepo)) { continue }
        $expanded = Expand-TokenText ([string]$slot.src) $verifyRoots
        if (@(Get-MissingTokens $expanded).Count -gt 0) { continue }
        $repoN = @(Get-TreeFiles -Root $slotRepo -Quiet).Count
        $localPath = $expanded.Replace('/', $BS)
        $localN = if (Test-Path -LiteralPath $localPath) { @(Get-TreeFiles -Root $localPath -Quiet).Count } else { 0 }
        $key = ('plugin-data/' + $slot.id)
        $counts[$key] = [ordered]@{ repo = $repoN; local = $localN; delta = ($repoN - $localN) }
        if ($repoN -gt $localN) {
          $stat.issues.Add(('count-short:' + $key)) | Out-Null
          Add-SyncNotice -Kind 'landing' -Path ('count/' + $key) -Reason ('仓库 {0} 个文件，本机只有 {1} 个（差 {2} 个）' -f $repoN, $localN, ($repoN - $localN))
        }
      }
    }
    # 工作区：按 slot 逐个比（本机落点由登记表算）
    $cWsRoot = Join-Path $RepoRoot 'workspace'
    $cWsReg = Join-Path $cWsRoot 'workspace-registry.json'
    if ((Test-Path -LiteralPath $cWsRoot) -and (Test-Path -LiteralPath $cWsReg)) {
      $cReg = $null
      try { $cReg = Get-Content -LiteralPath $cWsReg -Raw -Encoding UTF8 | ConvertFrom-Json } catch { $cReg = $null }
      $cAppFwd = $AppRoot.Replace($BS, '/').TrimEnd('/')
      $cHomeFwd = $WorkspaceHome.Replace($BS, '/').TrimEnd('/')
      foreach ($w in @(if ($cReg) { $cReg.workspaces } else { @() })) {
        if (-not $w) { continue }
        $slot = [string]$w.slot
        if (-not $slot) { continue }
        $slotRoot = Join-Path $cWsRoot $slot
        if (-not (Test-Path -LiteralPath $slotRoot)) { continue }
        $lp = ([string]$w.path).Replace($BS, '/').Replace($AppRootToken, $cAppFwd).Replace($WorkspaceHomeToken, $cHomeFwd)
        $localPath = $lp.TrimEnd('/').Replace('/', $BS)
        if (-not $localPath) { continue }
        $repoN = @(Get-TreeFiles -Root $slotRoot -Quiet | Where-Object { -not (Test-WorkspaceIgnored (Get-RelPath $slotRoot $_.FullName)) }).Count
        $localN = 0
        if (Test-Path -LiteralPath $localPath) {
          $localN = @(Get-TreeFiles -Root $localPath -Quiet | Where-Object { -not (Test-WorkspaceIgnored (Get-RelPath $localPath $_.FullName)) }).Count
        }
        $counts[('workspace/' + $slot)] = [ordered]@{ repo = $repoN; local = $localN; delta = ($repoN - $localN) }
        # 0.4.107：limits.defaultWorkspaceFiles=false 时 apply 主动跳过该槽内容还原
        # （见 Sync-WorkspaceApply 同开关分支），落地核对不能再报 count-short。
        if ($slot -ieq 'default-workspace' -and -not (Test-SyncToggle $T 'limits.defaultWorkspaceFiles')) {
          $stat.skipped++
          continue
        }
        if ($repoN -gt $localN) {
          $stat.issues.Add(('count-short:workspace/' + $slot)) | Out-Null
          Add-SyncNotice -Kind 'landing' -Path ('count/workspace/' + $slot) -Reason ('仓库 {0} 个文件，本机只有 {1} 个（差 {2} 个）' -f $repoN, $localN, ($repoN - $localN))
        }
      }
    }
  }
  $stat['counts'] = $counts
  $stat['issuesTruncated'] = [bool]($cvIssueOmitted -gt 0)
  $stat['issuesOmitted'] = [int]$cvIssueOmitted
  $cvSw.Stop()
  # 0.4.111 P3-5：diff 目标文件 mtime 晚于核对开始时刻 → 属于核对期间被外部改写的时点差，
  # 单列 externalModified；无此类文件时不新增字段、不输出，保持 verify 结构与零噪音。
  $extModified = @()
  foreach ($dp in @($cvDiffTargets | Select-Object -Unique)) {
    try {
      $di = Get-Item -LiteralPath $dp -Force -ErrorAction Stop
      if ($di.LastWriteTime -gt $cvStartedAt) {
        $extModified += [ordered]@{ path = ([string]$di.FullName); modifiedAt = $di.LastWriteTime.ToString('o') }
      }
    } catch { }
  }
  if ($extModified.Count -gt 0) { $stat['externalModified'] = $extModified }
  $stat['degraded'] = [ordered]@{
    workspaceHash = [bool]$cvWsHash
    maxFiles      = [int]$cvMaxFiles
    zones         = @($cvDegradedZones)
    elapsedSec    = [math]::Round($cvSw.Elapsed.TotalSeconds, 1)
  }
  if ($cvDegradedZones.Count -gt 0) {
    Say ("  落地核对：{0} 个大区/槽位按阈值降级为缺失/计数核对：{1}" -f $cvDegradedZones.Count, ($cvDegradedZones -join '、'))
  }
  Say ("  落地核对完成：核 {0} / 缺 {1} / 异 {2} / 跳过 {3}，用时 {4:N1}s" -f $stat.checked, $stat.missing, $stat.diff, $stat.skipped, $cvSw.Elapsed.TotalSeconds)
  if ($extModified.Count -gt 0) {
    Warn ("{0} 个文件在落地核对期间被外部改写（时点差，非同步缺陷）；详见 {1}\pull-landing-check.json 的 externalModified" -f $extModified.Count, $DshHome)
  }
  if ($stat.missing -gt 0 -or $stat.diff -gt 0) {
    Add-SyncNotice -Kind 'landing' -Path 'content-verify' -Reason ('内容核对：仓库里 {0} 个文件本机没有、{1} 个内容不同（已核 {2} 个，跳过 {3} 个）' -f $stat.missing, $stat.diff, $stat.checked, $stat.skipped)
  } else {
    Ok ('内容核对通过：已核 {0} 个文件与仓库完全一致（跳过 {1} 个按规则不同步的）' -f $stat.checked, $stat.skipped)
  }
  return $stat
}

function Normalize-ExclusionDir([string]$p) {
  # 0.4.111 P2-3：排除目录路径归一（斜杠统一、去尾分隔符，盘符根原样保留）
  if (-not $p) { return '' }
  $p = $p.Replace('/', '\')
  $root = [IO.Path]::GetPathRoot($p)
  if ($root -and $p -eq $root) { return $root }
  $t = $p.TrimEnd('\')
  if (-not $t) { return $root }
  if ($root -and $t.Length -lt $root.Length) { return $root.TrimEnd('\') }
  return $t
}

function Get-DefenderExclusionPlan {
  # 0.4.111 P2-3：从 Defender StillMissing 记录收敛最小排除目录集并生成可复制的一键命令。
  # 纯函数：只读入参；绝不调用 Add-MpPreference 修改系统 Defender 配置。
  param(
    [object[]]$Records,
    [string[]]$StopDirs = @(),
    [int]$MaxShow = 20,
    [int]$MaxCommandLen = 4000
  )
  $plan = [ordered]@{ dirs = @(); count = 0; total = 0; command = ''; commands = @(); tooMany = $false; tooLong = $false }
  $raw = [System.Collections.Generic.HashSet[string]]::new([StringComparer]::OrdinalIgnoreCase)
  foreach ($sk in @($Records)) {
    if (-not $sk) { continue }
    $props = $sk.PSObject.Properties
    if ($props['StillMissing'] -and -not [bool]$sk.StillMissing) { continue }
    $cand = ''
    if ($props['TargetFile'] -and [string]$sk.TargetFile) { $cand = [string]$sk.TargetFile }
    elseif ($props['FullPath'] -and [string]$sk.FullPath) { $cand = [string]$sk.FullPath }
    elseif ($props['Target'] -and [string]$sk.Target) {
      $t = [string]$sk.Target
      $rel = if ($props['Rel']) { [string]$sk.Rel } else { '' }
      if ($rel -and $rel -ne (Split-Path -Leaf $t) -and $rel -notlike '*\*' -and $rel -notlike '*/*') {
        $cand = Join-Path $t $rel
      } else { $cand = $t }
    }
    if (-not $cand) { continue }
    try { $cand = [IO.Path]::GetFullPath($cand.Replace('/', '\')) } catch { continue }
    $dir = Split-Path -Parent $cand
    if (-not $dir -or $dir -eq $cand) { $dir = $cand }
    $dir = Normalize-ExclusionDir $dir
    if ($dir) { [void]$raw.Add($dir) }
  }
  if ($raw.Count -eq 0) { return $plan }
  # 上界：不把排除目录合并到 StopDirs 的上级（例如用户主目录或盘符根）
  $stopSet = [System.Collections.Generic.HashSet[string]]::new([StringComparer]::OrdinalIgnoreCase)
  foreach ($s in @($StopDirs)) {
    if (-not $s) { continue }
    $sn = Normalize-ExclusionDir ([string]$s)
    # 允许收敛到 StopDirs 自身（如 .dsh），不越过其父级（如用户主目录）
    $sp = Split-Path -Parent $sn
    if ($sp) { [void]$stopSet.Add((Normalize-ExclusionDir $sp)) }
  }
  $list = @($raw | Sort-Object)
  for ($pass = 0; $pass -lt 12; $pass++) {
    $groups = @{}
    foreach ($d in $list) {
      $p = Split-Path -Parent $d
      if (-not $p -or $p -eq $d) { continue }
      $pn = Normalize-ExclusionDir $p
      if (-not $groups.ContainsKey($pn)) { $groups[$pn] = [System.Collections.Generic.List[string]]::new() }
      $groups[$pn].Add($d)
    }
    $next = [System.Collections.Generic.HashSet[string]]::new([StringComparer]::OrdinalIgnoreCase)
    $changed = $false
    foreach ($kv in $groups.GetEnumerator()) {
      $p = [string]$kv.Key
      $root = [IO.Path]::GetPathRoot($p)
      $tooBroad = ($stopSet.Contains($p)) -or ($p -eq $root) -or ($root -and $p.Length -le $root.Length + 1)
      if ($kv.Value.Count -ge 2 -and -not $tooBroad) {
        [void]$next.Add($p)
        $changed = $true
      } else {
        foreach ($d in $kv.Value) { [void]$next.Add($d) }
      }
    }
    foreach ($d in $list) {
      $p = Split-Path -Parent $d
      if (-not $p -or $p -eq $d) { [void]$next.Add($d) }
    }
    $list = @($next | Sort-Object)
    if (-not $changed) { break }
  }
  # 去掉已被集合中某条祖先覆盖的后代
  $final = [System.Collections.Generic.List[string]]::new()
  foreach ($d in $list) {
    $covered = $false
    foreach ($a in $list) {
      if ($a -ieq $d) { continue }
      if ($d.StartsWith(($a.TrimEnd('\') + '\'), [StringComparison]::OrdinalIgnoreCase)) { $covered = $true; break }
    }
    if (-not $covered) { $final.Add($d) }
  }
  $dirs = @($final | Sort-Object)
  $quote = { param([string]$s) "'" + ($s -replace "'", "''") + "'" }
  $allArgs = (($dirs | ForEach-Object { & $quote $_ }) -join ',')
  $allCmd = if ($allArgs) { 'Add-MpPreference -ExclusionPath ' + $allArgs } else { '' }
  $batches = [System.Collections.Generic.List[string]]::new()
  $batch = [System.Collections.Generic.List[string]]::new()
  $batchLen = 38
  foreach ($d in $dirs) {
    $q = & $quote $d
    if ($batch.Count -ge $MaxShow -or ($batch.Count -gt 0 -and $batchLen + $q.Length + 2 -gt $MaxCommandLen)) {
      $batches.Add('Add-MpPreference -ExclusionPath ' + ($batch -join ',')) | Out-Null
      $batch = [System.Collections.Generic.List[string]]::new()
      $batchLen = 38
    }
    $batch.Add($q) | Out-Null
    $batchLen += $q.Length + 2
  }
  if ($batch.Count -gt 0) { $batches.Add('Add-MpPreference -ExclusionPath ' + ($batch -join ',')) | Out-Null }
  $plan.dirs = $dirs
  $plan.count = $dirs.Count
  $plan.total = $dirs.Count
  $plan.command = $allCmd
  $plan.commands = @($batches)
  $plan.tooMany = ($dirs.Count -gt $MaxShow)
  $plan.tooLong = ($allCmd.Length -gt $MaxCommandLen)
  return $plan
}

function Test-PullLanding {
  # 0.4.17 落地后验证：「同步成功」和「DSH 真能读出来」之间还差最后一步。按 DSH 的登记表
  # 判据逐条核对，任何一条不过都写 pull-landing-check.json + notice，把"上层取不到数据"的
  # 原因摆到明面，而不是让用户对着空工作区/空会话列表瞎猜。本函数只提示、不回滚。
  $issues = @()
  $ids = @()
  $def = ''
  $localDirs = 0
  $reg = Join-Path $DshHome 'storages\workspace.json'
  $o = $null
  if (-not (Test-Path -LiteralPath $reg)) {
    $issues += 'workspace.json-missing'
    Add-SyncNotice -Kind 'landing' -Path 'storages/workspace.json' -Reason '本机工作区登记表不存在。'
  } else {
    try { $o = Get-Content -LiteralPath $reg -Raw -Encoding UTF8 | ConvertFrom-Json }
    catch {
      $issues += 'workspace.json-invalid'
      Add-SyncNotice -Kind 'landing' -Path 'storages/workspace.json' -Reason '工作区登记表不是合法 JSON。'
    }
  }
  if ($o) {
    # 1) global.workspaceIds 非空
    if ($o.global -and $o.global.workspaceIds) { $ids = @($o.global.workspaceIds | Where-Object { $_ }) }
    if ($ids.Count -eq 0) {
      $issues += 'workspaceIds-empty'
      Add-SyncNotice -Kind 'landing' -Path 'global.workspaceIds' -Reason '工作区登记表 global.workspaceIds 为空，DSH 工作台会显示空列表。'
    }
    # 2) defaultWorkspaceId 不悬空（悬空会让 DSH 校验整张表失败）
    if ($o.global) { $def = [string]$o.global.defaultWorkspaceId }
    $hasDef = $false
    if ($def -and $o.tables -and $o.tables.workspaces) {
      $hasDef = ($null -ne $o.tables.workspaces.PSObject.Properties[$def])
    }
    if (-not $hasDef) {
      $issues += 'defaultWorkspaceId-dangling'
      Add-SyncNotice -Kind 'landing' -Path 'global.defaultWorkspaceId' -Reason '默认工作区 ID 悬空，DSH 校验整张登记表失败。'
    }
    # 3) 无 duplicate path：DSH 启动校验 duplicate paths，同路径两条会整表判坏 → 列表全空
    # 0.5.03：路径必须按登记表结构取（v3 在 tables.environments），只读 workspaces[*].path
    # 在 v3 上恒为空，这条检查就成了永远通过的假绿灯。
    $seen = @{}
    $dup = @()
    if ($o.tables -and $o.tables.workspaces) {
      foreach ($p in $o.tables.workspaces.PSObject.Properties) {
        $np = ([string](Get-WorkspacePathFromRegistry $o ([string]$p.Name))).Replace('/', '\').TrimEnd('\').ToLowerInvariant()
        if (-not $np) { continue }
        if ($seen.ContainsKey($np)) { $dup += $np } else { $seen[$np] = $true }
      }
    }
    if ($dup.Count -gt 0) {
      $issues += 'duplicate-path'
      Add-SyncNotice -Kind 'landing' -Path 'tables.workspaces' -Reason ("登记表里有 {0} 条重复路径，DSH 会整表判坏。" -f $dup.Count)
    }
  }
  # 4) 会话目录：仓库有、本机 0 个 → 上层读不出会话
  $repoSess = Join-Path $RepoRoot 'conversations\sessions'
  $localSess = Join-Path $DshHome 'sessions'
  $repoDirs = if (Test-Path -LiteralPath $repoSess) { @(Get-ChildItem -LiteralPath $repoSess -Directory -Force).Count } else { 0 }
  $localDirs = if (Test-Path -LiteralPath $localSess) { @(Get-ChildItem -LiteralPath $localSess -Directory -Force).Count } else { 0 }
  if ($repoDirs -gt 0 -and $localDirs -eq 0) {
    $issues += 'session-dirs-0'
    Add-SyncNotice -Kind 'landing' -Path 'sessions' -Reason ("仓库有 {0} 个会话目录，本机 sessions 为 0 个。" -f $repoDirs)
  }
  # 5) projcache 占位符残留：apply 故意不同步 projcache（让 DSH 从 session log 重建），
  #    但本机若留着带占位符的旧缓存，投影同样取不到数据 —— 只提示、不阻断。
  # 0.4.27：只认 record.identity.cwd 里的占位符，不再扫整个文件正文。
  # 原实现拿 '\{\{(APP_ROOT|WORKSPACE_HOME|DSH_HOME)\}\}' 匹配全文，可 projcache 里存的是
  # **会话对话内容** —— 用户贴的日志、apply.ps1 的注释、selftest 的输出里都带着 {{APP_ROOT}} 字样。
  # 于是每台有这类会话的机器都会常驻一条「落地检查」提示，而且永远清不掉
  # （真实故障：拉取后提示「上次同步有 1 项没处理完 / [落地检查] storages/session_projcache/sessions」）。
  $pc = Join-Path $DshHome 'storages\session_projcache\sessions'
  if (Test-Path -LiteralPath $pc) {
    $bad = 0
    foreach ($f in @(Get-TreeFiles -Root $pc -Quiet | Where-Object { $_.Extension -eq '.json' })) {
      $raw = Get-Content -LiteralPath (Get-LongPathSafe $f.FullName) -Raw
      if ($raw -match '"cwd"\s*:\s*"[^"]*\{\{(APP_ROOT|WORKSPACE_HOME|DSH_HOME|ROOT:)') { $bad++ }
    }
    if ($bad -gt 0) {
      $issues += 'projcache-token'
      # 0.4.20：$bad 是 int，int+string 拼接在本机 PTC/StrictMode 场景会抛终止错误
      # （"无法将值…转换为类型 System.Int32"），把整个 pull 收尾打成失败。一律 -f 格式化。
      Add-SyncNotice -Kind 'landing' -Path 'storages/session_projcache/sessions' -Reason ("{0} 个会话投影缓存的 cwd 仍是占位符，DSH 启动时会重建。" -f $bad)
    }
  }
  # 6) bundle / link：复用刚才自检段算出的 $unresolved
  foreach ($ub in @($unresolved)) {
    Add-SyncNotice -Kind 'landing' -Path $ub -Reason 'bundle 本机不可解析，工作区/会话已落地但相关功能不可用。'
  }
  # 6.4) 0.4.109：落地后存在性复核。skip 台账逐条按归一化路径核实是否仍未落地，
  # 并遍历 BundleApplyLanded 找出 Copy-Item 成功返回后被 Defender 异步删除的文件；
  # 两份产物（pull-landing-check.json / defender-skipped.json）共用 $landingRecheck。
  function Resolve-BundleApplySkipFile($sk) {
    $tf = [string]$sk.TargetFile
    $t = [string]$sk.Target
    $rel = [string]$sk.Rel
    $leafT = if ($t) { Split-Path -Leaf $t } else { '' }
    $leafR = if ($rel) { Split-Path -Leaf $rel } else { '' }
    if ($tf) { $cand = $tf }
    elseif ($t -and ($leafT -ieq $rel -or ($leafR -and $leafT -ieq $leafR))) { $cand = $t }
    elseif ($t -and $rel) { $cand = Join-Path $t $rel }
    elseif ($t) { $cand = $t }
    elseif ($rel) { $cand = $rel }
    else { $cand = '' }
    if (-not $cand) { return '' }
    return (Get-LongPathSafe $cand)
  }
  $landingRecheck = @()
  foreach ($sk in @($script:BundleApplySkipped)) {
    $full = Resolve-BundleApplySkipFile $sk
    $present = [bool]($full -and (Test-Path -LiteralPath $full))
    $landingRecheck += [pscustomobject]@{
      Rel = [string]$sk.Rel; Target = [string]$sk.Target; TargetFile = [string]$sk.TargetFile
      Reason = [string]$sk.Reason; FullPath = $full; PresentAtCheck = $present
      StillMissing = (-not $present); Detected = 'defender-block'
    }
  }
  foreach ($landed in @($script:BundleApplyLanded)) {
    $full = Get-LongPathSafe ([string]$landed)
    if (-not $full -or (Test-Path -LiteralPath $full)) { continue }
    $relL = Get-RelPath $DshHome ([string]$landed)
    if (-not $relL) { $relL = Get-RelPath $AppRoot ([string]$landed) }
    if (-not $relL) { $relL = Get-RelPath $WorkspaceHome ([string]$landed) }
    if (-not $relL) { $relL = [string]$landed }
    $landingRecheck += [pscustomobject]@{
      Rel = $relL; Target = (Split-Path -Parent ([string]$landed)); TargetFile = ([string]$landed)
      Reason = '复制成功返回后文件消失（Defender 事后删除）'; FullPath = $full
      PresentAtCheck = $false; StillMissing = $true; Detected = 'post-landing-recheck'
    }
  }
  # 6.4b) 0.4.110：内容核对完成后延迟复核 BundleApplyLanded 一次，
  # 捕获「复制成功返回 → 内容核对通过 → Defender 异步删除」窗口内的文件消失。
  $deferredDetected = 0
  if (@($script:BundleApplyLanded).Count -gt 0) {
    Start-Sleep -Seconds 8
    $knownMissing = @{}
    foreach ($sk in @($landingRecheck | Where-Object { $_.StillMissing })) {
      $k = if ($sk.FullPath) { [string]$sk.FullPath } elseif ($sk.TargetFile) { [string]$sk.TargetFile } else { '' }
      if ($k) { $knownMissing[$k] = $true }
    }
    foreach ($landed in @($script:BundleApplyLanded)) {
      $full = Get-LongPathSafe ([string]$landed)
      if (-not $full -or (Test-Path -LiteralPath $full)) { continue }
      if ($knownMissing.ContainsKey($full) -or $knownMissing.ContainsKey([string]$landed)) { continue }
      $relL = Get-RelPath $DshHome ([string]$landed)
      if (-not $relL) { $relL = Get-RelPath $AppRoot ([string]$landed) }
      if (-not $relL) { $relL = Get-RelPath $WorkspaceHome ([string]$landed) }
      if (-not $relL) { $relL = [string]$landed }
      $landingRecheck += [pscustomobject]@{
        Rel = $relL; Target = (Split-Path -Parent ([string]$landed)); TargetFile = ([string]$landed)
        Reason = '内容核对后延迟复核发现文件消失（Defender 异步删除）'; FullPath = $full
        PresentAtCheck = $false; StillMissing = $true; Detected = 'post-verify-recheck'
      }
      $deferredDetected++
    }
  }
  # 6.5) 0.4.110：修复 0.4.109 的 $_ 误用（循环变量是 $sk，$_.Rel 恒空）；
  # Defender 跳过单独记 $defenderIssues，不混入 $issues（后者只保留真正的内容/结构失败）。
  $defenderIssues = [System.Collections.Generic.List[string]]::new()
  foreach ($sk in @($landingRecheck | Where-Object { $_.StillMissing })) {
    $skRel = if ($sk.Rel) { [string]$sk.Rel } else { [string]$sk.TargetFile }
    $postDelete = ($sk.Detected -eq 'post-landing-recheck' -or $sk.Detected -eq 'post-verify-recheck')
    $prefix = if ($postDelete) { 'defender-post-delete:' } else { 'defender-skipped:' }
    $defenderIssues.Add(($prefix + $skRel)) | Out-Null
    $reason = if ($postDelete) { 'Windows Defender 事后删除，文件未落地：' } else { 'Windows Defender 拦截，文件未落地：' }
    Add-SyncNotice -Kind 'landing' -Path $skRel -Reason ($reason + [string]$sk.Reason)
  }
  # 7) 本机 profile 若仍用 link: 指向 AppRoot 下的本地源码目录，那目录必须存在。
  #    0.4.19：不再写死两个插件名——遍历 profile\package.json 全部 link: 依赖，leaf 缺目录就报。
  $localProfilePkg = Join-Path $ProfileDir 'package.json'
  if (Test-Path -LiteralPath $localProfilePkg) {
    try {
      $lp = Get-Content -LiteralPath $localProfilePkg -Raw -Encoding UTF8 | ConvertFrom-Json
      if ($lp.dependencies) {
        foreach ($depProp in $lp.dependencies.PSObject.Properties) {
          $depName = [string]$depProp.Name
          $depVal = [string]$depProp.Value
          if ($depVal -notlike 'link:*') { continue }
          $leaf = [IO.Path]::GetFileName(($depVal -replace '^link:', '').TrimEnd('/', '\'))
          if (-not $leaf) { continue }
          if (-not (Test-Path -LiteralPath (Join-Path $AppRoot $leaf))) {
            $issues += "link:$leaf"
            Add-SyncNotice -Kind 'landing' -Path $leaf -Reason ("本机 profile 用 link: 依赖 " + $depName + "，但 AppRoot 下缺少 " + $leaf + " 目录。")
          }
        }
      }
    } catch { }
  }
  # 8) 内容一致性（0.4.28 新增）：0.4.27 的落地检查只验结构（7 类判据），
  #    "仓库 N 个文件、本机只落地 M 个"这类内容丢失完全看不见。
  #    这里按「仓库有 → 本机也有 → 哈希相同」逐文件核对，并做总量比对。
  $verifyStat = $null
  if (Test-SyncToggle $T 'landing.contentVerify') {
    $verifyStat = Invoke-PullContentVerify
    foreach ($v in @($verifyStat.issues)) { $issues += $v }
    # 0.4.110：checked/skipped 按同一次复核结果修正；Defender 跳过单列 defenderMissing，
    # 不再混入 missing 与 verify.issues，避免与日志「缺 0」口径冲突。
    $presentCnt = @($landingRecheck | Where-Object { $_.PresentAtCheck }).Count
    $stillCnt = @($landingRecheck | Where-Object { $_.StillMissing }).Count
    $verifyStat.checked = [int]$verifyStat.checked + [int]$presentCnt
    $verifyStat.skipped = [int]$verifyStat.skipped - [int]$presentCnt
    if ($verifyStat.skipped -lt 0) { $verifyStat.skipped = 0 }
    $verifyStat['defenderMissing'] = [int]$stillCnt
  }
  $out = [ordered]@{
    at                 = (Get-Date).ToString('o')
    ok                 = ($issues.Count -eq 0)
    workspaceIds       = $ids.Count
    defaultWorkspaceId = $def
    sessionDirs        = $localDirs
    issues             = @($issues)
    defenderIssues     = @($defenderIssues)
  }
  if ($verifyStat) {
    $out['verify'] = [ordered]@{
      checked  = $verifyStat.checked
      missing  = $verifyStat.missing
      diff     = $verifyStat.diff
      skipped  = $verifyStat.skipped
      ok       = ($verifyStat.issues.Count -eq 0)
    }
    if ($verifyStat.Contains('defenderMissing')) { $out['verify']['defenderMissing'] = [int]$verifyStat.defenderMissing }
    $out['verify']['byteSampled'] = [int]$verifyStat.byteSampled
    $out['verify']['byteSampleSkipped'] = [int]$verifyStat.byteSampleSkipped
    $out['verify']['byteDiff'] = [int]$verifyStat.byteDiff
    $out['verify']['conversationSampled'] = [int]$verifyStat.conversationSampled
    $out['verify']['conversationPolluted'] = [int]$verifyStat.conversationPolluted
    if ($verifyStat.Contains('counts')) { $out['verify']['counts'] = $verifyStat.counts }
    if ($verifyStat.Contains('degraded')) { $out['verify']['degraded'] = $verifyStat.degraded }
    $out['verify']['issuesTruncated'] = [bool]$verifyStat.issuesTruncated
    $out['verify']['issuesOmitted'] = [int]$verifyStat.issuesOmitted
    if ($verifyStat.Contains('externalModified')) { $out['externalModified'] = @($verifyStat.externalModified) }
  }
  try {
    [IO.File]::WriteAllText((Join-Path $DshHome 'pull-landing-check.json'), ($out | ConvertTo-Json -Depth 6), (New-Object Text.UTF8Encoding($false)))
  } catch { Warn ('写 pull-landing-check.json 失败：' + $_.Exception.Message) }
  # 0.4.109：与 6.4/6.5 存在性复核同源导出；保留 PresentAtCheck/StillMissing/Detected 证据
  $defenderSkipped = @($landingRecheck | ForEach-Object {
    $relS = [string]$_.Rel
    $tgtS = [string]$_.Target
    $stage = 'config'
    if ($_.Detected -eq 'post-landing-recheck' -or $_.Detected -eq 'post-verify-recheck') { $stage = 'post-delete' }
    elseif ($relS -like 'mnemon\*' -or $tgtS -ieq [string]$mnemonDst) { $stage = 'mnemon' }
    elseif ($relS -like 'workspace\*' -or $tgtS -like (Join-Path $WorkspaceHome '*')) { $stage = 'workspace' }
    elseif ($relS -like 'plugin-data\*' -or $relS -like 'extra\*') { $stage = 'plugin-data' }
    elseif ($tgtS -like (Join-Path $AppRoot '*')) { $stage = 'app-root' }
    [pscustomobject]@{
      Rel = $relS; Target = $tgtS; TargetFile = ([string]$_.TargetFile); Reason = ([string]$_.Reason)
      Stage = $stage; Detected = ([string]$_.Detected)
      PresentAtCheck = ([bool]$_.PresentAtCheck); StillMissing = ([bool]$_.StillMissing)
    }
  })
  try {
    [IO.File]::WriteAllText((Join-Path $DshHome 'defender-skipped.json'), (ConvertTo-Json -InputObject $defenderSkipped -Depth 4 -Compress), (New-Object Text.UTF8Encoding($false)))
  } catch { Warn ('写 defender-skipped.json 失败：' + $_.Exception.Message) }
  # 0.4.110：P3 记录最后确认时间与建议复查命令，便于隔一段时间核对异步删除
  $recheckList = Join-Path $DshHome 'defender-skipped.json'
  $recheckCmd = 'Get-Content -LiteralPath ''' + $recheckList + ''' -Raw -Encoding UTF8 | ConvertFrom-Json | Where-Object { $_.StillMissing } | ForEach-Object { if (Test-Path -LiteralPath $_.TargetFile) { "RECOVERED: " + $_.Rel } else { "STILL_MISSING: " + $_.Rel } }'
  $recheckOut = [ordered]@{
    at                = (Get-Date).ToString('o')
    lastConfirmedAt   = (Get-Date).ToString('o')
    checked           = @($script:BundleApplyLanded).Count
    stillMissing      = @($defenderSkipped | Where-Object { $_.StillMissing }).Count
    deferredDetected  = [int]$deferredDetected
    recheckCommand    = $recheckCmd
    note              = 'Defender 异步删除可能发生在自检之后；按 recheckCommand 复查清单中 StillMissing 的条目。'
  }
  # 0.4.111 P2-3：仅当确有 StillMissing 时才计算排除目录/一键命令，defenderMissing=0 零噪音
  $exclusionPlan = $null
  if (@($landingRecheck | Where-Object { $_.StillMissing }).Count -gt 0) {
    $exclusionPlan = Get-DefenderExclusionPlan -Records $landingRecheck -StopDirs @($DshHome, $AppRoot, $WorkspaceHome, $env:USERPROFILE) -MaxShow 20 -MaxCommandLen 4000
    if ($exclusionPlan.count -gt 0) {
      $recheckOut['exclusionDirs'] = @($exclusionPlan.dirs)
      $recheckOut['exclusionCommand'] = [string]$exclusionPlan.command
      $recheckOut['exclusionCommands'] = @($exclusionPlan.commands)
      $recheckOut['exclusionTotal'] = [int]$exclusionPlan.total
    }
  }
  try {
    [IO.File]::WriteAllText((Join-Path $DshHome 'defender-recheck.json'), ($recheckOut | ConvertTo-Json -Depth 4), (New-Object Text.UTF8Encoding($false)))
  } catch { Warn ('写 defender-recheck.json 失败：' + $_.Exception.Message) }
  if ($defenderIssues.Count -gt 0) {
    Warn ("defender-skipped: " + $defenderIssues.Count + " 条 Defender 拦截/事后删除（" + $deferredDetected + " 条为延迟复核新发现；清单：" + $DshHome + "\defender-skipped.json，复查：" + $DshHome + "\defender-recheck.json）")
    if ($exclusionPlan -and $exclusionPlan.count -gt 0) {
      # 只输出建议命令与目录清单，绝不自行调用 Add-MpPreference
      if ($exclusionPlan.tooMany -or $exclusionPlan.tooLong) {
        Warn ("Defender 排除项引导：共 {0} 个落地目录（已向上收敛去重），超过终端展示上限 20 条 / 4000 字符；完整清单与一键命令见 {1}\defender-recheck.json 的 exclusionDirs / exclusionCommand（可分批复制 exclusionCommands）。" -f $exclusionPlan.total, $DshHome)
        $exclReason = ('共 {0} 个落地目录需加入 Windows Defender 排除项（完整清单与一键命令见 defender-recheck.json 的 exclusionDirs / exclusionCommand）。放行后重跑 sync.ps1 pull 补拉未落地文件。' -f $exclusionPlan.total)
      } else {
        Warn ("Defender 排除项引导：共 {0} 个落地目录（已向上收敛去重）；建议以管理员权限执行以下一键命令加入排除项：" -f $exclusionPlan.total)
        foreach ($d in @($exclusionPlan.dirs)) { Warn ("  - " + $d) }
        Warn ("  " + [string]$exclusionPlan.command)
        Warn ("  加入排除项后重跑 sync.ps1 pull 补拉未落地文件；完整清单见 " + $DshHome + "\defender-recheck.json 的 exclusionDirs / exclusionCommand。")
        $exclReason = ('共 {0} 个落地目录需加入 Windows Defender 排除项，建议命令：{1}；放行后重跑 sync.ps1 pull 补拉。' -f $exclusionPlan.total, [string]$exclusionPlan.command)
      }
      Add-SyncNotice -Kind 'landing' -Path 'defender/exclusion' -Reason $exclReason
    }
  }
  if ($issues.Count -gt 0) {
    $omitHint = if ($verifyStat -and $verifyStat.issuesTruncated) { "（另省略 $($verifyStat.issuesOmitted) 条同类明细，verify.issuesTruncated=true）" } else { '' }
    Warn ("落地后验证未通过：" + ($issues -join '、') + $omitHint + "（详见 " + $DshHome + "\pull-landing-check.json）")
    if (Test-SyncToggle $T 'landing.blockOnFail') {
      Die ("落地后验证未通过，已按 landing.blockOnFail 中止（备份点仍在 " + $BackupDir + "）：" + ($issues -join '、'))
    }
  }
  elseif ($script:PrimaryRuntimeBootstrapState -and -not $script:PrimaryRuntimeBootstrapState.Ready) {
    Warn '落地后验证通过，但内置运行时引导不完整，DSH 启动前需补齐 dsh-runtimes'
  }
  else { Ok '落地后验证通过：工作区/会话/登记表齐备，DSH 可读取' }
  return $issues
}

# ---------- 10. 自检 ----------
Say ""
Say "== 自检 =="
$deps = (Get-Content -LiteralPath (Join-Path $ProfileDir 'package.json') -Raw -Encoding utf8 | ConvertFrom-Json).dependencies
$missing = @()
foreach ($name in $deps.PSObject.Properties.Name) {
  # 包名里的 / 要换成 \ 才是真实的 node_modules 路径（@scope/name → @scope\name）
  $probe = Join-Path $ProfileDir ("node_modules\" + ($name -replace '/', '\'))
  if (-not (Test-Path -LiteralPath $probe)) { $missing += $name }
}
if ($missing.Count -eq 0) {
  Ok "全部 $(@($deps.PSObject.Properties).Count) 个插件依赖已就位"
} else {
  Warn ("缺少 $($missing.Count) 个插件：" + ($missing -join ', '))
  # 拉取只还原配置文件，不会替本机安装依赖：仓库里没有这些插件的实体（它们该由 pnpm install 从
  # registry 装，或从 local-plugins 的归档解压）。把每一个都记进未同步清单，面板会常驻提示
  # 「装好插件后再拉取一次」，否则用户只看到插件页少几项、不知道下一步做什么。
  foreach ($nm in $missing) {
    $why = '插件未安装到本机：拉取不会替你装依赖。'
    if ($SkipInstall) { $why += '本次带了 -SkipInstall，pnpm install 被跳过；' }
    $why += '在 profile 目录执行一次 pnpm install（或去掉 -SkipInstall 重跑本脚本），装好后重新拉取一次。'
    Add-SyncNotice -Kind 'plugin-missing' -Path $nm -Reason $why
  }
  Warn '已把这些插件记进未同步清单（sync-notices.json），面板会一直提示到装好并重新拉取为止。'
}

# bundle 可解析性检查：清单里写了、本机却没有 → 启动期 entry loading 必挂（整个应用起不来，不是功能不可用）
# 解析顺序与 DSH 一致：先 profile\node_modules（pnpm 装的），再 <AppRoot>\resources\app\dsh\node_modules（宿主自带）
$bundles = @((Get-Content -LiteralPath (Join-Path $ProfileDir 'package.json') -Raw -Encoding utf8 | ConvertFrom-Json).dsh.profile.bundles)
$unresolved = @()
foreach ($b in $bundles) {
  $rel = ($b -replace '/', '\')
  if (Test-Path -LiteralPath (Join-Path (Join-Path $ProfileDir 'node_modules') ($rel + '\package.json'))) { continue }
  if (Test-HostBundle $AppRoot $b) { continue }
  $unresolved += $b
}
if ($unresolved.Count -eq 0) {
  Ok "bundle 清单 $($bundles.Count) 项，全部可解析"
} else {
  Warn "以下 $($unresolved.Count) 个 bundle 在本机找不到，启动会在 entry loading 阶段失败："
  $unresolved | ForEach-Object { Warn "  - $_" }
  foreach ($ub in $unresolved) {
    Add-SyncNotice -Kind 'plugin-missing' -Path $ub -Reason ('bundle 在本机解析不到：插件没装好（pnpm install 没成功，或仓库里没有这个插件的归档）。装好后重新拉取一次；若它是宿主绑定的实验性 bundle，删掉本机 profile\package.json 里那一行。')
  }
  if (-not $ForceBundles) {
    # 0.4.17：bundle 未全解析不再 Die —— 工作区/会话此刻已经落地，为缺一个 bundle 就让
    # 脚本非零退出，会让 post-exit.ps1 把已落地的数据整段回滚，用户看到的就是"拉完还是空的"。
    # 改为记 notice + 继续；-ForceBundles 保留为严格模式（当前语义）。
    Warn "bundle 未全解析，但工作区/会话已落地：不阻断（0.4.17）；已记入 sync-notices.json，装好插件后重新拉取。"
    foreach ($ub in $unresolved) {
      Add-SyncNotice -Kind 'landing' -Path $ub -Reason 'bundle 在本机解析不到：工作区/会话已落地，装好后重新拉取即可。'
    }
  } else {
    Warn "已加 -ForceBundles（严格检查仍不阻断落地）"
  }
}
$null = Test-PullLanding
Ok "Skill 目录：$((Get-ChildItem -LiteralPath $skillsDst -Directory -Force -ErrorAction SilentlyContinue | Measure-Object).Count) 个"
Say ""
if ($script:PrimaryRuntimeBootstrapState -and -not $script:PrimaryRuntimeBootstrapState.Ready) {
  Warn "下一步：内置运行时引导不完整（缺 $($script:PrimaryRuntimeBootstrapState.Missing -join ', ')），补齐 dsh-runtimes 后再完全启动 DSH。"
} else {
  Say "下一步：完全启动 DSH（不是重启窗口，要确认进程全部退出后再开）。"
}
if ($hostAppVersion) { Say "版本：本机 app = $hostAppVersion（仓库契约 $contractVersion）" }
Say "验证：插件页看 20 项是否齐全、按要求检查 cordis.patch.yml 里的开关是否生效、Skill 列表能列出。"
Say "如需回滚：把 $BackupDir 里的文件拷回原位置（工作区资料在 workspace\ 子目录、登记表备份为 workspace-registry-before.json）。"

exit 0
