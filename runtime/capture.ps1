<#
DSH 配置同步 —— 抓取脚本（把当前电脑的 DSH 配置收进仓库）

方向与 apply.ps1 相反：apply 是「仓库 → 本机」，capture 是「本机 → 仓库」。
改完插件/技能/预设后，先在本机跑一次 capture，再把仓库同步到另一台机器跑 apply。

用法
  pwsh -File capture.ps1                                  # 默认抓取（配置 + 全部工作区）
  pwsh -File capture.ps1 -AppRoot D:\DSH                  # 客户端不在 D:\DeepSeekHarness 时必须显式传
  pwsh -File capture.ps1 -PackLocalPlugins                # 同时把本地源码插件重新打包进 local-plugins
  pwsh -File capture.ps1 -NoMirrorSkills                  # 不删除仓库里本机已没有的 Skill（默认会镜像）
  pwsh -File capture.ps1 -WorkspaceOnly                   # 只抓工作区资料与登记表（不碰配置/插件/预设，无需本机装 DSH）
  pwsh -File capture.ps1 -SkipWorkspace                   # 跳过工作区同步（应急；默认全量同步所有工作区）
  pwsh -File capture.ps1 -NoMirrorWorkspace               # 不删除仓库里本机已没有的工作区/文件（默认镜像删除）
  pwsh -File capture.ps1 -WorkspaceHome "D:\其它\根"     # 非客户端目录下工作区根；capture 用它把这类路径归一成 {{WORKSPACE_HOME}}

工作区同步（默认开、全量）
  读 $DshHome\storages\workspace.json，把里面登记的**每一个**工作区都收进仓库的 workspace\<title>\ 分槽，
  同时写一份归一化登记表 workspace\workspace-registry.json：路径用 {{APP_ROOT}} / {{WORKSPACE_HOME}} 占位符，
  会话信息（sessionIds / 时间戳 / 归档与置顶会话）一并保留，ID/title 保留。资料用 Copy-Item 字节保真拷贝，
  绝不做 CRLF→LF 归一或 {{APP_ROOT}} 文本替换；工作区里的会话/日志/缓存目录按忽略清单过滤。
  B 机 apply 时按登记表把资料还原到展开后的路径，并按 ID 合并进本机 workspace.json（保留本机自建工作区）。

对话/会话数据同步（默认开、全量，随工作区一起；-SkipWorkspace 会连会话一起跳过）
  真正的工作区对话并不在工作区目录里，而在 $DshHome\sessions\、attachments\、
  storages\session_projcache\sessions\、storages\vision_router_session_policy\policies\ 四块，
  收进仓库的 conversations\ 下，全部字节保真（会话日志是 zstd 压缩流，绝不做文本替换）。
  sessions\ 的一级目录名原本是「工作区绝对路径」的编码（如 --D-DeepSeekHarness-Gitee~540C~6B65--），
  两台机器互推就会来回改名，所以仓库里改用**稳定名**：--ws-<工作区ID>--（ID 跨机不变）、im 固定 --im--，
  会话头 header 的 cwd 也归一成 {{APP_ROOT}} / {{WORKSPACE_HOME}} / {{DSH_HOME}} 占位符；
  换机器 apply 时按本机路径重新编码目录名并展开 cwd。目录名 ↔ 工作区ID 的对照仍记在
  conversations\session-index.json 里，旧的路径式目录名会在下次抓取时自动淘汰。

建议在 DSH 退出后执行，避免抓到写了一半的配置文件（-WorkspaceOnly 只碰工作区/会话，DSH 开着也能跑）。
#>
param(
  [string]$RepoRoot,
  [string]$DshHome = $(Join-Path $env:USERPROFILE '.dsh'),
  [string]$ProfileName = 'desktop',
  [string]$AppRoot = '',
  [switch]$PackLocalPlugins,
  [switch]$NoMirrorSkills,
  [switch]$WorkspaceOnly,
  [switch]$SkipWorkspace,
  [switch]$NoMirrorWorkspace,
  # 文件比较默认走「大小 + mtime 快筛，只在可疑时算哈希」；怀疑仓库有内容漂移时加这个强制全量算哈希
  [switch]$DeepVerify,
  [string]$WorkspaceHome = $(Join-Path $env:USERPROFILE 'Documents\deepseek-harness'),
  # sync.ps1 调起本脚本时必须传：否则本脚本的 Reset 会抹掉父进程已攒下的未同步清单
  [switch]$NoResetNotices
)

$ErrorActionPreference = 'Stop'
if (-not $RepoRoot) { $RepoRoot = $PSScriptRoot }
. (Join-Path $PSScriptRoot 'dsh-sync-common.ps1')
# 0.4.40：静态大目录分包核心（缓存索引 + 内容寻址包）。函数定义在 dsh-bundle.ps1。
# 0.4.53：与 apply.ps1 同款自检——仓库骨架副本停在旧版时先从插件 runtime 刷新，缺副本才报错。
$bundlePs1 = Join-Path $PSScriptRoot 'dsh-bundle.ps1'
$bundleOk = $false
if (Test-Path -LiteralPath $bundlePs1) {
  try { $bundleOk = [bool](Select-String -LiteralPath $bundlePs1 -Pattern 'function Expand-BundlePartition' -Quiet) } catch { $bundleOk = $false }
}
if (-not $bundleOk) {
  $pluginRuntimeDir = Join-Path $DshHome ('profiles\' + $ProfileName + '\node_modules\dsh-config-sync-plugin\runtime')
  $pluginBundle = Join-Path $pluginRuntimeDir 'dsh-bundle.ps1'
  $pluginHas = $false
  if (Test-Path -LiteralPath $pluginBundle) {
    try { $pluginHas = [bool](Select-String -LiteralPath $pluginBundle -Pattern 'function Expand-BundlePartition' -Quiet) } catch { $pluginHas = $false }
  }
  if ($pluginHas) {
    Copy-Item -LiteralPath $pluginBundle -Destination $bundlePs1 -Force
    Warn ('仓库里的 dsh-bundle.ps1 缺 Expand-BundlePartition（旧版骨架），已用插件 runtime 副本覆盖：' + $pluginBundle)
  } else {
    Die ("仓库的 dsh-bundle.ps1 过旧（缺 Expand-BundlePartition），插件 runtime 里也没有可用副本（$pluginRuntimeDir）。升级 dsh-config-sync 插件后重跑。")
  }
}
. $bundlePs1

# ---------- 高级开关（0.4.28） ----------
# 默认值就是「不丢内容」那一侧：深校验开、镜像删除全关、二进制按原始字节。
# 想换回 0.4.27 的快筛/镜像行为，改 <DshHome>\config-sync-toggles.json，或加 -DeepVerify / -NoMirror*。
$T = Get-SyncToggles $DshHome

# 0.5.6：隐藏/归档状态默认不跨机同步（workspace.syncHiddenState=false，见 apply.ps1 同段说明）。
# 关着的时候：manifest 的归档集合只写「后台会话确定性隐藏」（mnemon-*/子代理），个人隐藏偏好不出本机。
$script:SyncHiddenToRepo = [bool](Test-SyncToggle $T 'workspace.syncHiddenState')

# 0.4.106 阻断式一致性门禁：记录本轮会话日志护栏结果；本轮无日志变更时视作空护栏（0 个作业、0 失败）。
$script:LastSessionLogGuard = [ordered]@{ Ok = $true; Total = 0; Take = 0; Merge = 0; Keep = 0; Failed = 0; Skipped = $false; Reason = '本轮无会话日志变更' }

# 0.4.40 性能：静态 SHA256 实例，逐文件复用（apply.ps1 的 Get-FileHashFast 已验证同构写法快约 6 倍；
# 这里基准实测 4105 文件从正则+每次 Create 的 803ms 降到字面 Replace+静态实例的 691ms，哈希值 100% 一致）。
# 实例非线程安全，但 capture 是串行逐文件比对，无并发调用。
$script:NormalizedHashSha = [Security.Cryptography.SHA256]::Create()
# 0.4.111：capture 侧 Defender 拦截降级计数与明细（与 apply 侧 BundleApplySkipped 对齐）
$script:DefenderCaptureSkipped = New-Object System.Collections.ArrayList
function Remove-UrlUserInfoForRepo([string]$text) {
  # 0.4.111：只脱敏 URL userinfo（scheme://user:pass@host → scheme://***:***@host），
  # 不改本机源文件、不动其它凭据字段，保留 JSON 缩进/换行/BOM。
  return [regex]::Replace($text, '(?<scheme>[A-Za-z][A-Za-z0-9+.-]*:(?://|\\/\\/))[^/\s@\\]+:[^/\s@\\]*@', '${scheme}***:***@')
}

function Get-NormalizedHash($path) {
  # 文本文件按"去掉 CRLF/LF 差异后的内容"比较，避免换行转换制造假变更。
  # 二进制（含 .zst/.zstd 会话日志、归档、图片、可执行）一律按原始字节：
  # UTF8 解码会把非法字节替换成 U+FFFD，两个内容不同的文件会算出同一个哈希（实测碰撞）。
  if ((Test-SyncBinaryPath $path $T) -and (Test-SyncToggle $T 'compare.binaryRawHash')) {
    return (Get-FileHash -LiteralPath $path -Algorithm SHA256).Hash
  }
  $bytes = [IO.File]::ReadAllBytes($path)
  # 0.4.107：严格 UTF-8 解码，非法字节一律按原始字节哈希，避免 U+FFFD 替换造成哈希碰撞
  $strictUtf8 = New-Object System.Text.UTF8Encoding -ArgumentList $false, $true
  try { $text = $strictUtf8.GetString($bytes) }
  catch [System.Text.DecoderFallbackException] { return (Get-FileHash -LiteralPath $path -Algorithm SHA256).Hash }
  # 字面 Replace 代替正则 -replace：\r\n→\n 是固定串替换，语义逐字节等价、哈希值不变，省掉正则引擎。
  $norm = $text.Replace("`r`n", "`n")
  return [BitConverter]::ToString($script:NormalizedHashSha.ComputeHash([Text.Encoding]::UTF8.GetBytes($norm)))
}

# ---------- 大目录文件比较（性能关键路径） ----------
# 0.4.27 的写法只在「大小不同」或「源比仓库新」时算哈希，其余一律判为未变更。
# 实测：同大小 + 源 mtime 不比仓库新（git checkout / robocopy /COPY:DAT / rsync -t / 还原备份
# 都会保留旧时间戳）时，内容不同的文件被静默判为未变更、永不入库。
# 0.4.28 起：compare.fastPath 默认关（全量算哈希），compare.deepVerify 默认开。
# 两者都关（= 回到旧行为）才会走快筛分支，且仍可用 -DeepVerify 强制打开。
$script:CmpDeep = [bool]$DeepVerify -or (Test-SyncToggle $T 'compare.deepVerify')
$script:CmpFast = (Test-SyncToggle $T 'compare.fastPath') -and -not [bool]$DeepVerify
$script:CmpFileCount = 0
$script:CmpHashCount = 0
# 0.4.32：混合快筛——低风险大文件按 mtime 快筛，小文本仍全量哈希
$script:CmpHybrid = (Test-SyncToggle $T 'compare.hybridMode') -and -not [bool]$DeepVerify
$script:CmpFastExts = @(Get-SyncToggleList $T 'compare.fastPathExts')
$script:CmpFastSkipped = 0

function Test-TreeFileChanged($srcInfo, $dstInfo) {
  # 0.4.32：三级判定——size → 低风险大文件快筛 → 全量哈希。
  # 丢内容风险集中在小文本配置（必须全量哈希），慢的根源是二进制/会话日志/大归档（mtime 随内容变，快筛够用）。
  $script:CmpFileCount++
  if ($null -eq $dstInfo) { return $true }
  if ($srcInfo.Length -ne $dstInfo.Length) { return $true }
  # ① 旧全局快筛（仅显式 compare.fastPath 打开时生效，保留向后兼容）
  if ($script:CmpFast -and -not $script:CmpDeep) {
    if ($srcInfo.LastWriteTimeUtc -le $dstInfo.LastWriteTimeUtc) { return $false }
  }
  # ② 混合快筛（compare.hybridMode）：作为 deepVerify 的替代模式，开启即真正生效，不再被 deepVerify 阻断；
  #    低风险大文件（扩展名在 fastPathExts 里）且 mtime 未变 → 跳过哈希；关闭时行为与旧版完全一致。
  if ($script:CmpHybrid) {
    $ext = ([IO.Path]::GetExtension($srcInfo.FullName)).ToLowerInvariant()
    if ($script:CmpFastExts -contains $ext -and $srcInfo.LastWriteTimeUtc -le $dstInfo.LastWriteTimeUtc) {
      $script:CmpFastSkipped++
      return $false
    }
  }
  # ③ 其余（关键文本/配置/脚本 + 大小相同的普通文件）→ 全量哈希
  $script:CmpHashCount++
  return ((Get-NormalizedHash $srcInfo.FullName) -ne (Get-NormalizedHash $dstInfo.FullName))
}

function Get-TreeCmpSummary {
  $deep = if ($script:CmpFast) { '快筛（compare.fastPath 已开）' } else { '全量哈希' }
  return ('文件比较（{0}）：比对 {1} 个，深哈希 {2} 个，快筛跳过 {3} 个' -f $deep, $script:CmpFileCount, $script:CmpHashCount, $script:CmpFastSkipped)
}

if (-not $NoResetNotices) { Reset-SyncNotices $DshHome 'capture' } else { Set-SyncNoticeContext $DshHome 'capture' }
# 本轮「路径过长/枚举失败」跳过清单（0.4.28，issue #3）：先清空，末尾统一写 notice
Reset-SyncLongPathSkips

# 客户端可能被卸载重装到别的盘：-AppRoot 先校验，对不上就自动定位（注册表 → 常见位置）。
$resolvedRoot = Resolve-DshAppRoot $AppRoot
if (-not $resolvedRoot) {
  Die ("找不到 DSH 客户端目录（传进来的 -AppRoot 对不上，注册表与常见位置也没有）。" +
       "装好客户端后重跑，或显式传 -AppRoot `<客户端根>`（目录里有 resources\app.asar 或 resources\app\package.json）。")
}
if ($AppRoot -and ($resolvedRoot -ne $AppRoot.TrimEnd('\', '/'))) { Warn "参数里的 -AppRoot（$AppRoot）对不上，已自动改用：$resolvedRoot" }
$AppRoot = $resolvedRoot

# ---------- 0.5.02 数据根（工作区 + 记忆） ----------
# 本机工作区可能已经搬出安装目录（覆盖安装不会清空），也可能仍在安装目录内。
# 取值优先级见 Resolve-DataRoot：面板 dataRoot → 工作区父目录众数 → roots.json → 派生 → %LOCALAPPDATA%。
# 注意：派生值只是最后手段，绝不能盖掉「本机工作区实际所在目录」——否则老用户的路径会被整体改写。
$compatFlags = Get-CompatFlags $DshHome
$dataRootInfo = Resolve-DataRoot $DshHome $AppRoot $WorkspaceHome
if ($dataRootInfo.Path) {
  if ($dataRootInfo.Path -ne $WorkspaceHome) {
    Say ('  =  数据根：{0}（来源 {1}；传入参数 {2}）' -f $dataRootInfo.Path, $dataRootInfo.Source, $WorkspaceHome)
  }
  $WorkspaceHome = $dataRootInfo.Path
  if (-not (Test-Path -LiteralPath $WorkspaceHome)) {
    try { New-Item -ItemType Directory -Path $WorkspaceHome -Force | Out-Null; Ok ('已建立数据根目录：' + $WorkspaceHome) }
    catch { Warn ('数据根目录不存在且建立失败：{0}（{1}）' -f $WorkspaceHome, $_.Exception.Message) }
  }
  if ($dataRootInfo.Source -ne 'panel') {
    try { [void](Save-DataRoot $DshHome $WorkspaceHome $dataRootInfo.Source -Force:$([bool]$dataRootInfo.PanelRejected)) } catch { Warn ('写 roots.json 失败：' + $_.Exception.Message) }
  }
} else {
  Warn ('解析数据根失败（{0}），沿用 -WorkspaceHome={1}' -f (@($dataRootInfo.Rejected) -join '；'), $WorkspaceHome)
}

# ---------- 工作区资料同步 ----------
# 用户资料必须字节保真：绝不走 NormalizeTree(CRLF→LF) 或 CopyTracked(占位符文本替换)，
# 一律 Copy-Item -LiteralPath 原样拷；.gitattributes 的 workspace/** -text 让 git 也别改字节。
# （$BS / $WorkspaceHomeToken / $wsSkip* / Test-WorkspaceIgnored 都在 dsh-sync-common.ps1 里，两个脚本共用）

function Get-SlotName([string]$title, [string]$id) {
  $s = $title
  if ([string]::IsNullOrWhiteSpace($s)) { $s = $id }
  $s = ($s -replace '[\\/:*?<>|]', '_').Trim().TrimEnd('.')
  if ([string]::IsNullOrWhiteSpace($s)) { $s = $id }
  return $s
}

function ConvertTo-WorkspaceToken([string]$path) {
  # 把本机绝对路径换成占位符前缀：数据根下→{{WORKSPACE_HOME}}（保留完整子层级），
  # 客户端目录下→{{APP_ROOT}}（历史遗留，仅兼容用），都不在则兜底 + 明确告警。
  $p = $path.Replace($BS,'/').TrimEnd('/')
  # ① 数据根优先：多层嵌套（D:\WS\proj\app）也要原样保留层级，不能只留末段
  $wh = $WorkspaceHome.Replace($BS,'/').TrimEnd('/')
  if ($wh -and ($p -ieq $wh -or $p.StartsWith($wh + '/', [System.StringComparison]::OrdinalIgnoreCase))) {
    $rel = $p.Substring($wh.Length).TrimStart('/')
    if (-not $rel) { return $WorkspaceHomeToken }
    return ($WorkspaceHomeToken + '/' + $rel)
  }
  # ② 安装目录下：能归一，但这是「下次覆盖安装会清空」的高风险位置，必须在面板上看得见
  $ar = $AppRoot.Replace($BS,'/').TrimEnd('/')
  if ($p -ieq $ar -or $p.StartsWith($ar + '/', [System.StringComparison]::OrdinalIgnoreCase)) {
    Warn ('工作区位于客户端安装目录内（覆盖安装会清空，请在面板「工作区存储」里迁移到数据根）：{0}' -f $path)
    Add-SyncNotice -Kind 'in-app-root' -Path $path -Reason '工作区在安装目录内，升级/覆盖安装会清空，建议迁移到数据根'
    return ($AppRootToken + '/' + $p.Substring($ar.Length).TrimStart('/'))
  }
  # ③ 兜底：不在任何已确认根下。保留末段是历史行为，但必须让用户看到这条提示
  $leaf = @($p -split '/')[-1]
  Warn ('工作区路径不在数据根 / 安装目录下，按数据根末段归一：{0} → {1}/{2}（如需保留完整层级，请在面板把它所在的盘加为自选目录）' -f $path, $WorkspaceHomeToken, $leaf)
  Add-SyncNotice -Kind 'outside-roots' -Path $path -Reason ('工作区不在数据根 {0} 下，跨机会被归一为末段目录名' -f $WorkspaceHome)
  return ($WorkspaceHomeToken + '/' + $leaf)
}

function Sync-WorkspaceCapture {
  $wsDir = Join-Path $RepoRoot 'workspace'
  if (-not (Test-Path -LiteralPath $wsDir)) { New-Item -ItemType Directory -Path $wsDir -Force | Out-Null }
  $registrySrc = Join-Path $DshHome 'storages/workspace.json'
  if (-not (Test-Path -LiteralPath $registrySrc)) {
    Warn ('本机没有 {0}，跳过工作区枚举（仓库里已有的 workspace/ 保持不动）' -f $registrySrc)
    return
  }
  $reg = Read-WorkspaceRegistryFile $registrySrc
  $table = $reg.tables.workspaces
  # 0.5.02：DSH 44.11.5 起 workspace.json 是 v3——路径在 tables.environments[*].resources[dir].path，
  # workspaces[*].path 已经不存在。只读 path 会读到空串，把全部工作区撞成一条（历史事故）。
  $wsPathMap = Get-WorkspacePathMap $reg
  $wsProfile = Get-WorkspaceStorageProfile $DshHome
  Say ('  =  工作区登记表结构：v{0}（environments {1} 条{2}）' -f $wsProfile.Schema, $wsProfile.EnvCount, $(if (@($wsProfile.Gaps).Count -gt 0) { '，缺口 ' + @($wsProfile.Gaps).Count + ' 项' } else { '' }))
  foreach ($g in @($wsProfile.Gaps)) { Warn ('工作区登记表缺口：' + $g) }
  $entries = @()
  if ($table) {
    foreach ($prop in $table.PSObject.Properties) {
      $w = $prop.Value
      $title = if ($w.title) { [string]$w.title } else { $prop.Name }
      $entries += [pscustomobject]@{
        Id                 = $prop.Name
        Title              = $title
        LocalPath          = [string]$wsPathMap[[string]$prop.Name]
        Slot               = ''
        SessionIds         = @($w.sessionIds         | ForEach-Object { [string]$_ } | Where-Object { $_ -ne '' })
        ArchivedSessionIds = @($w.archivedSessionIds | ForEach-Object { [string]$_ } | Where-Object { $_ -ne '' })
        PinnedSessionIds   = @($w.pinnedSessionIds   | ForEach-Object { [string]$_ } | Where-Object { $_ -ne '' })
        CreatedAt          = [string]$w.createdAt
        UpdatedAt          = [string]$w.updatedAt
      }
    }
  }
  # 按 ID 排序，保证登记表稳定（反复 capture 不产生假 diff）
  $entries = @($entries | Sort-Object Id)
  # 0.5.6-test.6：函数外的「落点清单」段要用工作区列表算占位符落点，这里暴露到脚本作用域
  $script:CssWorkspaceEntries = @($entries)
  $used = @{}
  # 0.5.6-test.3：默认工作区用**跨机稳定槽** default-workspace。
  # 它的 ID 和标题各机都不同（中文版叫「默认工作区」、英文版叫 default-workspace），
  # 按标题取槽会导致「A 机的资料进了 默认工作区/，B 机去找 default-workspace/ 找不到」。
  # apply.ps1 侧本来就按 slot -ieq 'default-workspace' 认这个槽，并铺回**本机**默认工作区。
  $regDefaultWsId = ''
  if ($reg -and $reg.global) { $regDefaultWsId = [string]$reg.global.defaultWorkspaceId }
  foreach ($e in $entries) {
    $isDefaultWs = ($regDefaultWsId -and $e.Id -eq $regDefaultWsId)
    $slot = Get-SlotName $e.Title $e.Id
    # 稳定槽被普通工作区占了名（这个工作区自己就叫 default-workspace）→ 普通工作区改用 ID 命名
    if (-not $isDefaultWs -and ($slot -ieq 'default-workspace')) { $slot = Get-SlotName $e.Id $e.Id }
    if ($isDefaultWs) { $slot = 'default-workspace' }
    elseif ($used.ContainsKey($slot) -and $used[$slot]) { $slot = Get-SlotName $e.Id $e.Id }
    $n = 1
    while ($used.ContainsKey($slot) -and $used[$slot]) { $slot = (Get-SlotName $e.Title $e.Id) + '-' + $n; $n++ }
    $used[$slot] = $true
    $e.Slot = $slot
  }

  # 同步内容勾选：未勾选的工作区不抓资料，但仍写进登记表 —— 目标机要保留工作区条目与会话归属，
  # 只是没有目录内容。deleteCloud 打开时顺手把仓库里那一槽删掉；默认什么都不做，留着随时能勾回来。
  $skipWs = @($entries | Where-Object { -not (Test-SyncItemEnabled $Scope 'workspace' $_.Id) })
  foreach ($s in $skipWs) {
    Warn ('跳过资料抓取（未勾选同步）工作区：{0}（登记条目仍保留）' -f $s.Title)
    if (Test-SyncDeleteCloud $Scope) {
      $t = Join-Path $wsDir $s.Slot
      if (Test-Path -LiteralPath $t) {
        Remove-Item -LiteralPath $t -Recurse -Force
        $changed.Add(('workspace/{0}（不同步，已删除云端副本）' -f $s.Slot)) | Out-Null
      }
    }
  }
  # 0.4.61（issue #6）：不再就地过滤 $entries。被排除的工作区必须继续参与下面的
  # workspace-registry.json 与 manifest.global.workspaceIds，否则目标机会丢掉该工作区条目
  # 与会话归属。文件抓取由 $skipWsIds 在资料循环里跳过（与默认工作区同一范式）。
  $skipWsIds = @{}
  foreach ($s in $skipWs) { $skipWsIds[$s.Id] = $true }

  # 归一化登记表：路径用占位符；会话信息与时间戳一并保留（B 机工作台要能看到历史对话）
  $wsList = @()
  foreach ($e in $entries) {
    $wsList += [ordered]@{
      id                 = $e.Id
      title              = $e.Title
      slot               = $e.Slot
      path               = (ConvertTo-WorkspaceToken $e.LocalPath)
      sessionIds         = @($e.SessionIds)
      archivedSessionIds = $(if ($script:SyncHiddenToRepo) { @($e.ArchivedSessionIds) } else { @() })
      pinnedSessionIds   = @($e.PinnedSessionIds)
      createdAt          = $e.CreatedAt
      updatedAt          = $e.UpdatedAt
    }
  }
  $g = $reg.global
  $gDefault = if ($g) { [string]$g.defaultWorkspaceId } else { '' }
  $allIds = @($entries | ForEach-Object { $_.Id })
  # 0.4.57：capture 端把 Mnemon/子代理后台会话（非 session- 前缀：mnemon-* / 纯 uuid）的确定性
  # 隐藏状态回传仓库 manifest，与 apply 端 autoHide（apply.ps1「跨机隐藏对齐」）同语义，
  # 避免只在拉取机本地兜底、源机快照不含该状态导致跨机不一致。只写仓库 manifest，不改源机 live
  # workspace.json；普通 session-* 会话的手动归档/取消仍走下面的 live global.archived 采集，可正常传播。
  $autoHideCapture = $true
  try { $autoHideCapture = [bool](Test-SyncToggle $T 'sessions.autoHideCapture') } catch { $autoHideCapture = $true }
  $autoHideSids = @()
  if ($autoHideCapture) {
    $autoHidePool = @()
    foreach ($eAH in $entries) {
      $autoHidePool += @($eAH.SessionIds)
      $autoHidePool += @($eAH.ArchivedSessionIds)
    }
    if ($g) { $autoHidePool += @($g.archivedSessionIds | ForEach-Object { [string]$_ }) }
    $autoHideSids = @($autoHidePool | ForEach-Object { [string]$_ } | Where-Object { $_ -ne '' -and $_ -notlike 'session-*' } | Sort-Object -Unique)
  }
  $repoGlobalArchived = @()
  # 0.5.6：隐藏状态默认不跨机同步（workspace.syncHiddenState=false）。
  # 只在仓库里记「后台会话自动隐藏」这一确定性集合，用户自己的隐藏/归档偏好留在本机 ——
  # 否则一台机器的归档列表会被另一台整份吞下，对端侧边栏直接空掉（会话全进"已归档"）。
  if ($script:SyncHiddenToRepo -and $g) {
    $repoGlobalArchived += @($g.archivedSessionIds | ForEach-Object { [string]$_ } | Where-Object { $_ -ne '' })
  }
  $repoGlobalArchived += $autoHideSids
  $repoGlobalArchived = @($repoGlobalArchived | Sort-Object -Unique)
  if (-not $script:SyncHiddenToRepo) {
    Say ('  =  隐藏/归档状态不跨机同步（workspace.syncHiddenState=false）：仓库只保留 {0} 条后台会话确定性隐藏' -f @($autoHideSids).Count)
  }
  $manifest = [ordered]@{}
  $manifest['unit'] = [ordered]@{ name = 'dsh-workspace-sync'; version = 1 }
  $manifest['workspaces'] = @($wsList)
  # 会话 id 集合里不能留 ""：$null 过管道会被 [string] 化成空串，DSH 那边不是合法会话 id
  # 0.5.03：空集合也要写成 []，不能 `$(if …)` 包一层（空数组会被展开成 $null，落成 "pinnedSessionIds": null）
  $repoPinned = @()
  if ($g) { $repoPinned = @($g.pinnedSessionIds | ForEach-Object { [string]$_ } | Where-Object { $_ -ne '' }) }
  $manifest['global'] = [ordered]@{
    initialized        = $true
    defaultWorkspaceId = $gDefault
    workspaceIds       = $allIds
    archivedSessionIds = $repoGlobalArchived
    pinnedSessionIds   = @($repoPinned)
  }
  $manifestText = (($manifest | ConvertTo-Json -Depth 12) -replace "`r`n", "`n") + "`n"
  $manifestPath = Join-Path $wsDir 'workspace-registry.json'
  $old = $null
  if (Test-Path -LiteralPath $manifestPath) { $old = [IO.File]::ReadAllText($manifestPath) -replace "`r`n", "`n" }
  if ($old -cne $manifestText) {
    [IO.File]::WriteAllText($manifestPath, $manifestText, (New-Object Text.UTF8Encoding($false, $false)))
    $changed.Add('workspace/workspace-registry.json') | Out-Null
  }

  # 逐个同步资料（字节保真）
  $slotSet = @{}
  # 被跳过的工作区，其仓库槽也要占位，避免下面「镜像删除」把它当成“本机已不存在”删掉
  foreach ($s in $skipWs) { $slotSet[$s.Slot] = $true }
  $nAdd = 0; $nDel = 0; $nDefenderSkip = 0
  # 默认工作区资料：0.4.27 一律不同步（各机独立）；0.4.28 起由 limits.defaultWorkspaceFiles 决定
  $includeDefaultWs = Test-SyncToggle $T 'limits.defaultWorkspaceFiles'
  # 镜像删除总闸：mirror.workspace（默认关 = 仓库里多出来的副本一律保留，绝不因本机删除而丢云端内容）
  $mirrorWs = Test-SyncToggle $T 'mirror.workspace' -and -not [bool]$NoMirrorWorkspace
  foreach ($e in $entries) {
    # 默认工作区：登记条目已在上面的 workspace-registry.json 里保留（会话归属/sessionIds 合并需要它）
    if ($e.Id -eq $gDefault -and -not $includeDefaultWs) { continue }
    # 0.4.61（issue #6）：被排除的工作区同理 —— 条目已在登记表，仅跳过目录内容抓取
    if ($skipWsIds.ContainsKey($e.Id)) { continue }
    $slotSet[$e.Slot] = $true
    $srcRoot = $e.LocalPath
    $dstRoot = Join-Path $wsDir $e.Slot
    if (-not (Test-Path -LiteralPath $srcRoot)) {
      Warn ('工作区「{0}」目录不存在，跳过资料拷贝：{1}' -f $e.Title, $srcRoot)
      continue
    }
    # 0.4.40：静态大目录分包快路径。已被 bundle 接管且目录指纹未变 → 整槽跳过逐文件比对，
    # 只算一次缓存索引（size+mtime 全命中时 0 次深哈希），把 5 万文件扫描从分钟级降到秒级。
    $bundleState = Test-BundleSlotCaptured $RepoRoot $e.Slot $srcRoot $DshHome $T
    # 0.4.108：除指纹外还须 codecVersion 一致，旧编解码时代的损坏 bundle 必须重抓重建。
    if ($bundleState.IsBundle -and -not $bundleState.Changed -and ($bundleState.CodecVersion -eq $script:BundleCodecVersion)) {
      Say ('  工作区「{0}」走 bundle 包（指纹未变，{1} 个文件跳过逐文件比对）' -f $e.Title, $bundleState.Packages.Count)
      continue
    }
    # 首次迁移：候选静态大目录且尚无 bundle → 先照常逐文件入库一遍（双写），再打包并写 manifest。
    $bundleFirst = (Test-BundleEnabled $T) -and (-not $bundleState.IsBundle) -and (Test-BundleCandidatePath $srcRoot $T $e.Slot)
    if (-not (Test-Path -LiteralPath $dstRoot)) { New-Item -ItemType Directory -Path $dstRoot -Force | Out-Null }
    # $blockedRels 记录「被规则/体积挡掉」的 rel：它们不是“本机没有”，镜像删除时必须放过
    $blockedRels = @{}
    $srcFiles = @(Get-TreeFiles -Root $srcRoot -Label ('工作区资料 ' + $e.Title) | Where-Object {
      $rel = Get-RelPath $srcRoot $_.FullName
      if (-not $rel) { return $false }
      if (Test-WorkspaceIgnored $rel) { $blockedRels[$rel] = $true; return $false }
      # 0.4.111 双击保险：额外跳过历史 .bundle-expand-* 展开临时目录（主排除在 dsh-sync-common.ps1）
      if ($rel -match '(^|[\\/])\.bundle-expand-[^\\/]+([\\/]|$)') { $blockedRels[$rel] = $true; return $false }
      # 超过 100MB 的（模型权重 / whl 安装包等）不进仓库：留在本机，同步只搬配置与资料
      if ($_.Length -gt $wsMaxFileBytes) {
        Warn ('文件过大（{0:N1} MB > 100 MB），不参与同步：{1}' -f ($_.Length / 1MB), $rel)
        Add-SyncNotice -Kind 'too-large' -Path $rel -Bytes ([long]$_.Length) -Reason ('{0:N1} MB > 单文件上限 100 MB，未进仓库' -f ($_.Length / 1MB))
        $blockedRels[$rel] = $true
        return $false
      }
      return $true
    })
    $srcRels = @{}
    foreach ($f in $srcFiles) { $srcRels[(Get-RelPath $srcRoot $f.FullName)] = $f }
    # 仓库侧也枚举一次：拿 FileInfo 在内存里比对（旧写法每文件两次 Get-FileHash，5 万文件要 2 分钟）
    $dstRels = @{}
    foreach ($rf in @(Get-TreeFiles -Root $dstRoot -Quiet)) {
      $rel = Get-RelPath $dstRoot $rf.FullName
      if ($rel) { $dstRels[$rel] = $rf }
    }
    $madeDirs = @{}
    foreach ($rel in @($srcRels.Keys)) {
      $si = $srcRels[$rel]
      # 0.4.111（P3-4）：.sh 合法 UTF-8 无 NUL 文本→仓库副本强制 LF，并用严格字节比较绕开
      # Get-NormalizedHash 的 CRLF/LF 归一，避免行尾差异被判相同、仓库滞留 CRLF 导致 WSL bad interpreter。
      $lfBytes = $null
      $extSh = ([IO.Path]::GetExtension($si.FullName)).ToLowerInvariant()
      if ($extSh -eq '.sh') {
        try {
          $rawSh = [IO.File]::ReadAllBytes($si.FullName)
          if ([Array]::IndexOf($rawSh, [byte]0) -lt 0) {
            $strictSh = New-Object System.Text.UTF8Encoding -ArgumentList $false, $true
            $txtSh = $strictSh.GetString($rawSh)
            $bomSh = ($rawSh.Length -ge 3 -and $rawSh[0] -eq 0xEF -and $rawSh[1] -eq 0xBB -and $rawSh[2] -eq 0xBF)
            if ($bomSh -and $txtSh.Length -gt 0 -and $txtSh[0] -eq [char]0xFEFF) { $txtSh = $txtSh.Substring(1) }
            $lfBytes = (New-Object Text.UTF8Encoding($bomSh, $false)).GetBytes($txtSh.Replace("`r`n", "`n"))
          }
        } catch { $lfBytes = $null }
      }
      if ($null -ne $lfBytes) {
        $dSh = Join-Path $dstRoot $rel
        $sameSh = $false
        if (Test-Path -LiteralPath $dSh) {
          $oldSh = [IO.File]::ReadAllBytes($dSh)
          if ($oldSh.Length -eq $lfBytes.Length) {
            $sameSh = $true
            for ($iSh = 0; $iSh -lt $lfBytes.Length; $iSh++) {
              if ($oldSh[$iSh] -ne $lfBytes[$iSh]) { $sameSh = $false; break }
            }
          }
        }
        if ($sameSh) { continue }
      } elseif (-not (Test-TreeFileChanged $si $dstRels[$rel])) { continue }
      $d = Join-Path $dstRoot $rel
      $dd = Split-Path -Parent $d
      if (-not $madeDirs.ContainsKey($dd)) {
        if (-not (Test-Path -LiteralPath $dd)) { New-Item -ItemType Directory -Path $dd -Force | Out-Null }
        $madeDirs[$dd] = $true
      }
      try {
        if ($null -ne $lfBytes) { [IO.File]::WriteAllBytes($d, $lfBytes) }
        else { Copy-Item -LiteralPath $si.FullName -Destination $d -Force -ErrorAction Stop }
      } catch {
        # 0.4.111（P1-3）：只对 Defender 拦截降级，真实 IO 错误继续抛；不把该文件计入 $changed / $dstRels
        # 0.5.6-test.6：源文件在枚举后被删/被查杀（FileNotFound、DirectoryNotFound、路径已不存在）也降级，
        # 否则一个消失的文件会让整轮 capture 直接中断（工作区与会话全都没写）。
        $isGone = ($_.Exception -is [System.IO.FileNotFoundException]) -or
                  ($_.Exception -is [System.IO.DirectoryNotFoundException]) -or
                  ([string]$_.Exception.Message -match 'Could not find (file|a part of the path)|找不到(文件|路径)|系统找不到指定的(文件|路径)')
        if (-not (Test-BundleDefenderBlock $_) -and -not $isGone) { throw }
        $why = [string]$_.Exception.Message
        $noticePath = 'workspace/{0}/{1}' -f $e.Slot, $rel.Replace($BS,'/')
        if ($isGone) {
          Add-SyncNotice -Kind 'skipped' -Path $noticePath -Reason ('源文件已不存在（枚举后被删/被拦截），本轮跳过：' + $why)
          $blockedRels[$rel] = $true
          continue
        }
        Add-SyncNotice -Kind 'skipped' -Path $noticePath -Reason ('Windows Defender 拦截，文件未入库：' + $why)
        [void]$script:DefenderCaptureSkipped.Add([pscustomobject]@{ Path = $noticePath; Reason = $why })
        $nDefenderSkip++
        $blockedRels[$rel] = $true
        continue
      }
      $changed.Add(('workspace/{0}/{1}' -f $e.Slot, $rel.Replace($BS,'/'))) | Out-Null
      $nAdd++
      $dstRels[$rel] = [IO.FileInfo]::new($d)
    }
    if ($mirrorWs -and $srcFiles.Count -gt 0) {
      foreach ($rel in @($dstRels.Keys)) {
        if ($srcRels.ContainsKey($rel)) { continue }
        # 被忽略规则/体积挡掉的文件：仓库里的副本必须留着（它可能是云端唯一一份）
        if (-not (Test-SyncMirrorAllowed $T 'mirror.workspace' ([bool]$blockedRels[$rel]))) { continue }
        Remove-Item -LiteralPath $dstRels[$rel].FullName -Force
        $changed.Add(('workspace/{0}/{1}（删除）' -f $e.Slot, $rel.Replace($BS,'/'))) | Out-Null
        $nDel++
      }
    }
    # 0.4.40：首次迁移打包 / 指纹变化重打包。双写默认保留逐文件副本；autoRelease 打开才切 active 并删副本。
    if ($bundleFirst -or ($bundleState.IsBundle -and $bundleState.Changed)) {
      $bm = Sync-BundleSlot $RepoRoot $e.Slot $srcRoot $DshHome $T
      if ($bm) {
        Say ('  已打包工作区「{0}」：{1} 个包 / {2} 个文件（缓存命中 {3}，{4}ms）' -f ($e.Title), (@($bm.Packages).Count), ($bm.ReusedFiles + $bm.ChangedFiles), ($bm.ReusedFiles), ($bm.ElapsedMs))
        $changed.Add(('workspace/bundles/{0}（bundle 包，{1} 个）' -f $e.Slot, @($bm.Packages).Count)) | Out-Null
        if (Test-SyncToggle $T 'bundle.autoRelease') {
          $gone = Set-BundleSlotActive $RepoRoot $e.Slot ''
          if ($gone) { Warn ('已按 bundle.autoRelease 删除工作区「{0}」的逐文件副本（可从上一 commit 回退）' -f $e.Title) }
        }
      }
    }
  }
  # 0.5.6-test.3：空目录也参与同步。只搬文件时，目标机的空目录结构会整体消失
  # （工具约定的输出落点、占位目录、只用来分层的父目录都算），表现为「结构没搬全」。
  # 这里把「过滤后没有任何文件落进仓库」的目录登记到 workspace/workspace-dirs.json，
  # apply 还原对应槽时按需重建，目录不再凭空消失。开关 limits.emptyDirs（默认开）。
  $dirsMap = [ordered]@{}
  if (Test-SyncToggle $T 'limits.emptyDirs') {
    foreach ($e in $entries) {
      if (-not $slotSet.ContainsKey($e.Slot)) { continue }
      if ($skipWsIds.ContainsKey($e.Id)) { continue }
      if ($e.Id -eq $gDefault -and -not $includeDefaultWs) { continue }
      $srcRoot = $e.LocalPath
      if (-not $srcRoot -or -not (Test-Path -LiteralPath $srcRoot)) { continue }
      $withFiles = @{}
      foreach ($f in @(Get-TreeFiles -Root $srcRoot -Quiet)) {
        $r = Get-RelPath $srcRoot $f.FullName
        if (-not $r) { continue }
        if (Test-WorkspaceIgnored $r) { continue }
        $dd = Split-Path -Path $r -Parent
        while ($dd) {
          $withFiles[$dd.ToLowerInvariant()] = $true
          $dd = Split-Path -Path $dd -Parent
        }
      }
      $emptyRels = @()
      # 不跟随 junction/symlink，避免空目录扫描把整棵树拖进来
      foreach ($d in @(Get-ChildItem -LiteralPath $srcRoot -Directory -Recurse -Force -ErrorAction SilentlyContinue |
          Where-Object { -not ($_.Attributes -band [IO.FileAttributes]::ReparsePoint) })) {
        $r = Get-RelPath $srcRoot $d.FullName
        if (-not $r) { continue }
        # 目录本身按「目录段」判忽略：拼一个探针文件名，让 Test-WorkspaceIgnored 把 $r 的
        # 最后一段当目录判（否则恰好叫 logs / node_modules 的空目录会被登记进仓库）
        if (Test-WorkspaceIgnored ($r + '/.dsh-sync-probe')) { continue }
        if ($withFiles.ContainsKey($r.ToLowerInvariant())) { continue }
        $emptyRels += $r.Replace($BS, '/')
      }
      if ($emptyRels.Count -gt 0) { $dirsMap[$e.Slot] = @($emptyRels | Sort-Object) }
    }
  }
  $dirsFile = Join-Path $wsDir 'workspace-dirs.json'
  if ($dirsMap.Count -gt 0) {
    $dirsObj = [ordered]@{}
    $dirsObj['unit'] = [ordered]@{ name = 'dsh-workspace-dirs'; version = 1 }
    $dirsObj['slots'] = $dirsMap
    $dirsText = (($dirsObj | ConvertTo-Json -Depth 8) -replace "`r`n", "`n") + "`n"
    $oldDirs = $null
    if (Test-Path -LiteralPath $dirsFile) { $oldDirs = [IO.File]::ReadAllText($dirsFile) -replace "`r`n", "`n" }
    if ($oldDirs -cne $dirsText) {
      [IO.File]::WriteAllText($dirsFile, $dirsText, (New-Object Text.UTF8Encoding($false, $false)))
      $changed.Add('workspace/workspace-dirs.json') | Out-Null
      $nDirs = 0
      foreach ($kD in $dirsMap.Keys) { $nDirs += @($dirsMap[$kD]).Count }
      Say ('  空目录登记：{0} 个槽 / {1} 个目录（拉取端会按它重建目录）' -f $dirsMap.Count, $nDirs)
    }
  } elseif (Test-Path -LiteralPath $dirsFile) {
    Remove-Item -LiteralPath $dirsFile -Force
    $changed.Add('workspace/workspace-dirs.json（删除）') | Out-Null
  }
  # 镜像删除：仓库里本机已不存在的工作区槽（整目录）；空枚举时保护，避免登记表临时读不到就清空
  if ($mirrorWs -and $entries.Count -gt 0) {
    foreach ($dir in @(Get-ChildItem -LiteralPath $wsDir -Directory -Force)) {
      if (-not $slotSet.ContainsKey($dir.Name)) {
        Remove-Item -LiteralPath $dir.FullName -Recurse -Force
        $changed.Add(('workspace/{0}（删除整个工作区）' -f $dir.Name)) | Out-Null
        Warn ('仓库中移除本机已不存在的工作区：{0}' -f $dir.Name)
        $nDel++
      }
    }
  }
  Ok ('工作区全量同步：{0} 个工作区，入库/更新 {1} 个文件、删除 {2} 个（字节保真，路径结构不变）' -f $entries.Count, $nAdd, $nDel)
  if ($nDefenderSkip -gt 0) {
    Warn ('工作区资料：{0} 个文件因 Windows Defender 拦截未入库（已记同步提示；可在 Windows 安全中心 → 病毒和威胁防护 → 排除项 加入工作区与仓库目录后重跑）' -f $nDefenderSkip)
  }
  Say ('  ' + (Get-TreeCmpSummary))
}

# ---------- 对话/会话数据同步：常量与函数 ----------
# 会话日志是 zstd 压缩流、附件是内容寻址 blob、projcache/策略是 JSON，一律字节保真，
# 绝不做文本替换（zstd 流无法替换；projcache 按 sessionId 索引，cwd 只是历史记录，B 机可读）。
# sessions\ 一级目录名 = Get-SessionDirName(工作区绝对路径)；该编码不可逆，所以 capture 用
# 「已知工作区路径 → 编码 → 匹配目录名」建 dir ↔ workspaceId 映射，apply 再按本机路径重编码目录名。
# 与另一文件同名函数保持一致，修改需同步
function Get-SessionDirName([string]$path) {
  $sb = New-Object System.Text.StringBuilder
  [void]$sb.Append('--')
  foreach ($ch in $path.ToCharArray()) {
    $c = [int][char]$ch
    if ($c -eq 58) { continue }                                        # ':' 丢弃
    if ($c -eq 92 -or $c -eq 47) { [void]$sb.Append('-'); continue }     # \ / → -
    if ($c -lt 128) { [void]$sb.Append($ch) }
    else { [void]$sb.Append(('~{0:X4}' -f $c)) }                        # 非 ASCII → ~XXXX（连续 CJK 共享 ~ 串联）
  }
  [void]$sb.Append('--')
  return $sb.ToString()
}

<#
  仓库里会话目录用**稳定名**，不用本机路径编码。
  起因：目录名 = 工作区绝对路径编码（--D-DeepSeekHarness-SquadLink--），两台机器各自按自己的路径编码，
  交替 push 时云端目录名来回改名（实测一次 push 11 个 rename），git diff 全变成路径噪音。
  现在：已登记工作区 → --ws-<工作区ID>--（ID 跨机不变），im → --im--，对不上工作区的仍按原名。
  旧仓库里的路径式目录名会被镜像删除自动淘汰（它不是本机现有文件）。
#>
function Get-RepoSessionDirName([string]$kind, [string]$id, [string]$localDir) {
  if ($kind -eq 'ws' -and $id) {
    $safe = ($id -replace '[^A-Za-z0-9_.-]', '_')
    if ($safe) { return ('--ws-{0}--' -f $safe) }
  }
  if ($kind -eq 'im') { return '--im--' }
  # 默认工作区用跨机稳定名：它的 ID 与路径编码各机都不同，无法像普通工作区那样按 ID/路径对齐。
  # 每台机器有且只有一个默认工作区（title=default-workspace、路径=<WorkspaceHome>\default-workspace），
  # apply 侧按「本机」workspace.json 的 defaultWorkspaceId 找到本机路径再重编码即可。
  if ($kind -eq 'default') { return '--default-workspace--' }
  return $localDir
}

function Sync-ConversationCapture {
  $convDir = Join-Path $RepoRoot 'conversations'
  if (-not (Test-Path -LiteralPath $convDir)) { New-Item -ItemType Directory -Path $convDir -Force | Out-Null }

  # 1) 建 sessions 一级目录名 → workspaceId / im / passthrough 映射
  $wsEncToId = @{}
  $wsPathById = @{}
  $regSrc = Join-Path $DshHome 'storages/workspace.json'
  $defaultWsEnc = ''       # 本机默认工作区的会话目录编码名（路径由 defaultWorkspaceId 反查）
  $defaultWsPath = ''
  if (Test-Path -LiteralPath $regSrc) {
    $reg = Read-WorkspaceRegistryFile $regSrc
    # 0.5.03：v3 登记表没有 workspaces[*].path（路径在 tables.environments[*].resources[dir]），
    # 这里必须走 Get-WorkspacePathMap，否则每个工作区都拿到空串 → 会话目录名映射全空，
    # 仓库里会退化成「A 机路径编码」的目录名，B 机照搬后 DSH 认不出（工作台里会话消失）。
    $wsPathMap = Get-WorkspacePathMap $reg
    if ($reg.tables.workspaces) {
      foreach ($prop in $reg.tables.workspaces.PSObject.Properties) {
        $wsId = [string]$prop.Name
        $wsPath = [string]$wsPathMap[$wsId]
        $wsPathById[$wsId] = $wsPath
        if ($wsPath) { $wsEncToId[(Get-SessionDirName $wsPath)] = $wsId }
      }
    }
    # 默认工作区：ID 从 global 读，路径从登记表反查（各机的 ID 不同，但「本机这一个」是确定的）
    $defId = if ($reg.global) { [string]$reg.global.defaultWorkspaceId } else { '' }
    if ($defId -and $wsPathById.ContainsKey($defId)) {
      $defaultWsPath = $wsPathById[$defId]
      $defaultWsEnc = Get-SessionDirName $defaultWsPath
    }
  }
  $imEnc = Get-SessionDirName (Join-Path $DshHome 'im')
  $sessSrc = Join-Path $DshHome 'sessions'
  # im 目录名 = <home>\im 的编码。短路径（ADMINI~1）时和 DSH 自己写的长名对不上，
  # 所以先精确命中，否则在所有「以 -im-- 收尾」的目录里挑文件最多的那个（当次机器一定在用）。
  $imDirName = ''
  if (Test-Path -LiteralPath $sessSrc) {
    $cands = @(Get-ChildItem -LiteralPath $sessSrc -Directory -Force | Where-Object { $_.Name -eq $imEnc -or $_.Name -like '*-im--' })
    if ($imEnc -and ($cands | Where-Object { $_.Name -eq $imEnc })) { $imDirName = $imEnc }
    elseif ($cands.Count -gt 0) {
      $imDirName = ($cands | Sort-Object { @(Get-TreeFiles -Root $_.FullName -Quiet).Count } -Descending | Select-Object -First 1).Name
    }
  }
  $idxEntries = @()
  $dirRemap = @{}      # 本机编码目录名 → 仓库稳定目录名
  # 0.5.03：对不上已登记工作区的「孤儿」会话目录默认不入库（sessions.syncOrphanDirs 默认 false）。
  # 这类目录名是源机路径编码，跨机永远认不出，收进仓库只会把仓库和每台机器的 sessions 撑脏。
  $syncOrphanDirs = $false
  try { $syncOrphanDirs = [bool](Test-SyncToggle $T 'sessions.syncOrphanDirs') } catch { $syncOrphanDirs = $false }
  $skipOrphanDirs = @{}
  $orphanNames = @()
  $cwdToken = @{}      # 仓库稳定目录名 → 归一后的 cwd 占位符（让仓库内容与机器无关）
  $skipSessDirs = @{}  # 被“同步内容”取消勾选的工作区目录名（其会话不抓、也不入库）
  # 0.4.56 sessions.captureDedup（默认开）：采集前让 repair 脚本给出「同一 sid 的权威 segment/sidDir」，
  # 镜像时跳过非权威副本，避免把跨目录的多份会话都推到仓库、再在另一台机还原出重复。
  # 取不到计划（无 Node/脚本缺失/执行失败）时降级为旧行为全量采集，绝不阻断 capture。
  $authBySid = @{}
  $nDedupSkip = 0
  $captureDedup = $true
  try { $captureDedup = [bool](Test-SyncToggle $T 'sessions.captureDedup') } catch { $captureDedup = $true }
  if ($captureDedup) {
    $dupScript = Join-Path $PSScriptRoot '..\tools\repair-session-duplicates.mjs'
    if (-not (Test-Path -LiteralPath $dupScript)) { $dupScript = Join-Path $RepoRoot 'tools\repair-session-duplicates.mjs' }
    if (-not (Test-Path -LiteralPath $dupScript)) { $dupScript = Join-Path $PSScriptRoot 'tools\repair-session-duplicates.mjs' }
    $dupRunner = Get-HostNodeRunner $AppRoot
    if ($dupRunner -and (Test-Path -LiteralPath $dupScript)) {
      $planOut = Join-Path $env:TEMP ('dsh-session-plan-{0}.json' -f (Get-Date -Format 'yyyyMMdd-HHmmss-fff'))
      $planOldNode = $env:ELECTRON_RUN_AS_NODE
      try {
        if ($dupRunner.Electron) { $env:ELECTRON_RUN_AS_NODE = '1' } else { Remove-Item Env:\ELECTRON_RUN_AS_NODE -ErrorAction SilentlyContinue }
        # --plan 发现重复时退出码=1（诊断正常），结果仍写入 --out
        & $dupRunner.Exe $dupScript --dsh-home=$DshHome --plan --out=$planOut | Out-Null
        if (Test-Path -LiteralPath $planOut) {
          $plan = ([IO.File]::ReadAllText($planOut) | ConvertFrom-Json)
          if ($plan -and $plan.authorityBySid) {
            foreach ($p in $plan.authorityBySid.PSObject.Properties) { $authBySid[[string]$p.Name] = $p.Value }
          }
        }
      } catch {
        Warn ('会话采集去重计划获取失败（本次按旧行为全量采集）：{0}' -f $_.Exception.Message)
        $authBySid = @{}
      } finally {
        if ($null -eq $planOldNode) { Remove-Item Env:\ELECTRON_RUN_AS_NODE -ErrorAction SilentlyContinue } else { $env:ELECTRON_RUN_AS_NODE = $planOldNode }
        Remove-Item -LiteralPath $planOut -Force -ErrorAction SilentlyContinue
      }
    }
  }
  if (Test-Path -LiteralPath $sessSrc) {
    foreach ($d in @(Get-ChildItem -LiteralPath $sessSrc -Directory -Force | Sort-Object Name)) {
      if (Test-DefaultWorkspaceDir $d.Name) {
        # 默认工作区的会话要同步（资料不同步）。ID/路径编码各机不同，用跨机稳定名 --default-workspace--
        # 入库；apply 侧按本机 workspace.json 的 defaultWorkspaceId 找到本机路径再重编码。
        $repoDir = Get-RepoSessionDirName 'default' '' $d.Name
        $dirRemap[$d.Name] = $repoDir
        $idxEntries += [ordered]@{ dir = $repoDir; special = 'default' }
        Ok ('默认工作区会话纳入同步（稳定名 {0}）：{1}' -f $repoDir, $d.Name)
        continue
      }
      if ($wsEncToId.ContainsKey($d.Name) -and -not (Test-SyncItemEnabled $Scope 'conversations' ([string]$wsEncToId[$d.Name]))) {
        $skipSessDirs[$d.Name] = $true
        Warn ('跳过（未勾选同步）该工作区的会话：{0}' -f $d.Name)
        if (Test-SyncDeleteCloud $Scope) {
          $repoDir = Get-RepoSessionDirName 'ws' $wsEncToId[$d.Name] $d.Name
          $t = Join-Path $convDir ('sessions' + [string][char]92 + $repoDir)
          if (Test-Path -LiteralPath $t) {
            Remove-Item -LiteralPath $t -Recurse -Force
            $changed.Add('conversations/sessions/' + $repoDir + '（不同步，已删除云端副本）') | Out-Null
          }
        }
        continue
      }
      if ($wsEncToId.ContainsKey($d.Name)) {
        $repoDir = Get-RepoSessionDirName 'ws' $wsEncToId[$d.Name] $d.Name
        $dirRemap[$d.Name] = $repoDir
        $idxEntries += [ordered]@{ dir = $repoDir; workspaceId = $wsEncToId[$d.Name] }
      } elseif ($d.Name -eq $imDirName -and $imDirName) {
        $repoDir = Get-RepoSessionDirName 'im' '' $d.Name
        $dirRemap[$d.Name] = $repoDir
        $idxEntries += [ordered]@{ dir = $repoDir; special = 'im' }
      } else {
        if (-not $syncOrphanDirs) {
          $skipOrphanDirs[$d.Name] = $true
          $orphanNames += $d.Name
        } else {
          $idxEntries += [ordered]@{ dir = $d.Name; passthrough = $true }
          Warn ('会话目录无法对应到已登记工作区，按原名保留（B 机不重编码）：{0}' -f $d.Name)
        }
      }
    }
  }
  if ($orphanNames.Count -gt 0) {
    Warn ('跳过 {0} 个对不上已登记工作区的会话目录（开关 sessions.syncOrphanDirs 打开后可照旧同步）：{1}' -f $orphanNames.Count, ($orphanNames -join ', '))
  }
  # 已登记工作区的 cwd 归一：本机绝对路径 → {{APP_ROOT}}/xxx 这类占位符，apply 时再展开成本机路径。
  # 不归一的话，仓库里这条 cwd 永远是「最后推上来的那台机器」的路径，两台机器互推时每次都改这批文件。
  $imRepoDirName = Get-RepoSessionDirName 'im' '' ''
  $cwdToken[$imRepoDirName] = ($DshHomeToken + '/im')
  # 默认工作区的 cwd 归一到 {{WORKSPACE_HOME}}/default-workspace（路径各机不同，必须占位符）
  $defaultRepoDirName = Get-RepoSessionDirName 'default' '' ''
  if ($defaultWsPath) { $cwdToken[$defaultRepoDirName] = (ConvertTo-WorkspaceToken $defaultWsPath) }
  foreach ($e in @($idxEntries)) {
    if (-not $e.workspaceId) { continue }
    $localCwd = $null
    foreach ($k in @($wsEncToId.Keys)) { if ($wsEncToId[$k] -eq $e.workspaceId) { $localCwd = $k; break } }
    if (-not $localCwd) { continue }
    $localPath = $null
    if ($wsPathById.ContainsKey([string]$e.workspaceId)) { $localPath = $wsPathById[[string]$e.workspaceId] }
    if ($localPath) { $cwdToken[[string]$e.dir] = (ConvertTo-WorkspaceToken $localPath) }
  }
  $index = [ordered]@{}
  $index['unit'] = [ordered]@{ name = 'dsh-session-sync'; version = 1 }
  $index['entries'] = @($idxEntries)
  $indexText = (($index | ConvertTo-Json -Depth 8) -replace "`r`n", "`n") + "`n"
  $indexPath = Join-Path $convDir 'session-index.json'
  $old = $null
  if (Test-Path -LiteralPath $indexPath) { $old = [IO.File]::ReadAllText($indexPath) -replace "`r`n", "`n" }
  if ($old -cne $indexText) {
    [IO.File]::WriteAllText($indexPath, $indexText, (New-Object Text.UTF8Encoding($false, $false)))
    $changed.Add('conversations/session-index.json') | Out-Null
  }

  # 2) 四块数据镜像，全部字节保真（SHA256 判差异，Copy-Item 原样拷）
  #    sessions 块的相对路径第一段是本机编码目录名，写进仓库前换成稳定名（见 Get-RepoSessionDirName）
  $blocks = @(
    @{ Src = (Join-Path $DshHome 'sessions');                                         Dst = 'sessions';                                         Remap = $true  },
    @{ Src = (Join-Path $DshHome 'attachments');                                      Dst = 'attachments';                                      Remap = $false },
    @{ Src = (Join-Path $DshHome 'storages\session_projcache\sessions');             Dst = 'session_projcache';                                Remap = $false },
    @{ Src = (Join-Path $DshHome 'storages\vision_router_session_policy\policies');  Dst = 'vision_router_session_policy';                     Remap = $false }
  )
  # 会话数据块的镜像删除总闸（默认关：本机删掉的会话不会顺手把仓库里那份也删掉）
  $mirrorSess = Test-SyncToggle $T 'mirror.session'
  # projcache 抓不抓进仓库（默认抓，保持 0.4.27 行为；apply 端本来就不还原它，见 apply.ps1 会话还原注释）
  $keepProjcache = Test-SyncToggle $T 'limits.sessionProjcache'
  $nAdd = 0; $nDel = 0
  # 本次真正写入过的会话 id（用来只导出这些会话的 billion-context 压缩状态）
  $touchedSids = [System.Collections.Generic.List[string]]::new()
  foreach ($b in $blocks) {
    if ($b.Dst -eq 'session_projcache' -and -not $keepProjcache) {
      Say '  已按开关跳过 session_projcache（limits.sessionProjcache = false）'
      continue
    }
    $dstRoot = Join-Path $convDir $b.Dst
    if (-not (Test-Path -LiteralPath $b.Src)) { Warn ('本机没有会话数据块，跳过：{0}' -f $b.Src); continue }
    if (-not (Test-Path -LiteralPath $dstRoot)) { New-Item -ItemType Directory -Path $dstRoot -Force | Out-Null }
    # 被「默认工作区兜底」或「未勾选同步」挡掉的目录名：不是本机删除，镜像时放过
    $blockedDirs = @{}
    $srcRels = @{}
    # 0.4.28（issue #3）：这里原来是 `Get-ChildItem -LiteralPath $b.Src -Recurse -File -Force`，
    # sessions 下只要有一个超长目录名（DSH 把中文编码成 ~XXXX，单段可达 255 字符），
    # 在 ErrorActionPreference='Stop' 下抛「指定的路径或文件名太长」→ 整个 capture 中止、
    # 这一轮 sync 判失败、走不到 commit/push。改成逐目录枚举：坏目录只跳过它自己，
    # 并写一条 skipped notice（面板能看见「哪个会话这轮没同步」）。
    foreach ($f in @(Get-TreeFiles -Root $b.Src -Label ('会话数据 ' + $b.Dst) -SkipReparse)) {
      $rel = Get-RelPath $b.Src $f.FullName
      if (-not $rel) { continue }
      $parts = @($rel -split '\\')
      $localSeg = [string]$parts[0]   # 改写前的本机 segment 名，供 captureDedup 与 plan.authority.segment 比较
      # 默认工作区的「会话」现在也要入库（资料仍不同步）：它在 dirRemap 里已映射成稳定名
      # --default-workspace--，下面会随 Remap 一起改写。只有非 Remap 块仍按原名跳过默认工作区
      # （那些块按 sessionId/hash 平铺，通常也不会出现这种目录名，纯属兜底）。
      if ((-not $b.Remap) -and (Test-DefaultWorkspaceDir $parts[0])) { $blockedDirs[$parts[0]] = $true; continue }
      # 该工作区的会话被取消勾选：整块不抓（目录名保持本机编码，绝不能原样入库）
      if ($b.Remap -and $skipSessDirs.ContainsKey($parts[0])) { $blockedDirs[$parts[0]] = $true; continue }
      # 孤儿会话目录默认不入库（0.5.03）
      if ($b.Remap -and $skipOrphanDirs.ContainsKey($parts[0])) { $blockedDirs[$parts[0]] = $true; continue }
      if ($b.Remap -and $dirRemap.ContainsKey($parts[0])) { $parts[0] = $dirRemap[$parts[0]] }
      # 0.4.56 sessions.captureDedup：同一 sid 跨 segment 时只采权威副本（plan 由 repair 脚本给出）
      if ($b.Remap -and $b.Dst -eq 'sessions' -and $authBySid.Count -gt 0 -and $parts.Count -ge 2) {
        $sidDir = [string]$parts[1]
        if ($sidDir -like 'session-*') {
          $sidKey = ($sidDir -replace '^session-', '').ToLowerInvariant()
          if ($authBySid.ContainsKey($sidKey)) {
            $auth = $authBySid[$sidKey]
            if ([string]$auth.segment -ne $localSeg -or [string]$auth.sidDir -ne $sidDir) { $nDedupSkip++; continue }
          }
        }
      }
      $rel = ($parts -join '\')
      $srcRels[$rel] = $f
    }
    $dstRels = @{}
    foreach ($rf in @(Get-TreeFiles -Root $dstRoot -Quiet)) {
      $rel = Get-RelPath $dstRoot $rf.FullName
      if ($rel) { $dstRels[$rel] = $rf }
    }
    $madeDirs = @{}
    # 会话日志不能整文件覆盖：两台机器可能各自 append 出不同 lineage，直接覆盖会让一方的事件
    # 整段消失，DSH 启动时报 "seq gap"。这里先攒成批量任务，交给 seq 护栏对账后再写。
    $guardJobs = [System.Collections.Generic.List[object]]::new()
    foreach ($rel in @($srcRels.Keys)) {
      $si = $srcRels[$rel]
      if (-not (Test-TreeFileChanged $si $dstRels[$rel])) { continue }
      $d = Join-Path $dstRoot $rel
      $dd = Split-Path -Parent $d
      if (-not $madeDirs.ContainsKey($dd)) {
        if (-not (Test-Path -LiteralPath $dd)) { New-Item -ItemType Directory -Path $dd -Force | Out-Null }
        $madeDirs[$dd] = $true
      }
      if ($b.Dst -eq 'sessions') {
        $rp = @($rel -split '\\')
        if ($rp.Count -ge 2) {
          $sid = [string]$rp[1]
          if ($sid -and -not $touchedSids.Contains($sid)) { $touchedSids.Add($sid) | Out-Null }
        }
      }
      if (Test-SessionLogFile $rel) {
        $guardJobs.Add([ordered]@{ Src = $si.FullName; Dst = $d; WriteTo = $d }) | Out-Null
        $dstRels[$rel] = [IO.FileInfo]::new($d)
        continue
      }
      Copy-Item -LiteralPath $si.FullName -Destination $d -Force
      $changed.Add(('conversations/{0}/{1}' -f $b.Dst, $rel.Replace($BS,'/'))) | Out-Null
      $nAdd++
      $dstRels[$rel] = [IO.FileInfo]::new($d)
    }
    if ($guardJobs.Count -gt 0) {
      # 0.4.51 配额修复：护栏备份必须落到本机 DshHome 外，不能写进仓库。
      # 会话日志 zstd 备份只增不减，写进仓库会被 git add -A 全量跟踪，实测累积 573MB 撑爆 Gitee 1GB 配额。
      # 与 apply.ps1:769 的 $guardBackupDir 落点对齐。
      $guardBackupDir = Join-Path $DshHome 'backups\session-log-guard'
      $g = Invoke-SessionLogGuard -Jobs $guardJobs.ToArray() -AppRoot $AppRoot -ScriptRoot $PSScriptRoot -RepoRoot $RepoRoot -BackupDir $guardBackupDir
      Write-SessionLogGuardReport $g $DshHome '抓取'
      $script:LastSessionLogGuard = $g
      if ($g.Skipped) {
        # 护栏用不了（没 Node/脚本缺失）：退回整文件覆盖，至少保持原来的行为
        foreach ($j in $guardJobs) {
          Copy-Item -LiteralPath $j.Src -Destination $j.WriteTo -Force
          $rr = Get-RelPath $dstRoot ([string]$j.WriteTo)
          if ($rr) { $changed.Add(('conversations/{0}/{1}' -f $b.Dst, $rr.Replace($BS,'/'))) | Out-Null }
          $nAdd++
        }
      } else {
        foreach ($r in @($g.Results)) {
          if ($r -and $r.wrote) {
            $rr = Get-RelPath $dstRoot ([string]$r.wrote)
            if ($rr) { $changed.Add(('conversations/{0}/{1}' -f $b.Dst, $rr.Replace($BS,'/'))) | Out-Null }
            $nAdd++
          }
        }
      }
    }
    # 镜像删除：本机已删的会话文件，仓库里也删（默认关；被规则挡掉的目录一律放过）
    if ($mirrorSess) {
      foreach ($rel in @($dstRels.Keys)) {
        if ($srcRels.ContainsKey($rel)) { continue }
        $head = @($rel -split '\\')[0]
        if (-not (Test-SyncMirrorAllowed $T 'mirror.session' ([bool]$blockedDirs[$head]))) { continue }
        Remove-Item -LiteralPath $dstRels[$rel].FullName -Force
        $changed.Add(('conversations/{0}/{1}（删除）' -f $b.Dst, $rel.Replace($BS,'/'))) | Out-Null
        $nDel++
      }
    }
  }
  if ($nDedupSkip -gt 0) {
    Ok ('会话采集去重：跳过 {0} 个非权威副本文件（同一 session id 只从权威工作区目录采集）' -f $nDedupSkip)
    Add-SyncNotice -Kind 'skipped' -Path 'sessions/capture-dedup' -Reason ('采集时按权威副本去重，跳过 ' + $nDedupSkip + ' 个跨目录重复会话文件；本机存量副本可在面板「会话重复与工作区健康」卡备份隔离。')
  }
  # 4) billion-context 压缩状态：DSH 原生 compaction 被 bili 接管后，真正的压缩记录在 bili 自己的
  #    SQLite 里（不在 .dsh 下）。只带会话日志、不带这份状态，另一台机器会把未压缩的全量 surface
  #    发给 provider 并报 CONTEXT_WINDOW_EXCEEDED。这里按会话导出 blocks/refs/summary。
  if ($touchedSids.Count -gt 0) {
    $biliRepo = Join-Path $convDir 'billion_context'
    $bs = Invoke-BiliStateSync -Mode 'export' -RepoDir $biliRepo -Sessions $touchedSids.ToArray() -AppRoot $AppRoot -ScriptRoot $PSScriptRoot -RepoRoot $RepoRoot
    Write-BiliStateSyncReport $bs $DshHome
  } else {
    Say '  本次没有会话变动，跳过 billion-context 压缩状态导出'
  }
  Ok ('会话数据全量同步：{0} 个目录映射，入库/更新 {1} 个文件、删除 {2} 个（四块数据全部字节保真）' -f $idxEntries.Count, $nAdd, $nDel)
  Say ('  ' + (Get-TreeCmpSummary))

  # 3) 仓库副本的会话头 cwd 归一成占位符（只改首帧、幂等），让两台机器推上来的内容完全一致。
  #    对不上工作区的 passthrough 目录不动（那种目录在 B 机本来也认不出）。
  if ($cwdToken.Count -gt 0) {
    $spec = [ordered]@{ home = $convDir; dirs = $cwdToken } | ConvertTo-Json -Depth 4 -Compress
    # 0.4.19：临时文件名带 $PID——旧版引用了一个未赋值的 $stamp，所有进程都撞同一个
    # dsh-repo-cwd-.json，两次并发 capture 会互相覆盖 spec/结果文件。
    $specPath = Join-Path ([IO.Path]::GetTempPath()) ('dsh-repo-cwd-' + $PID + '.json')
    [IO.File]::WriteAllText($specPath, $spec, (New-Object Text.UTF8Encoding($false)))
    # 辅助脚本优先用「脚本自己旁边」的那份（仓库可能是个刚 clone 下来、还没铺 tools 的副本）
    $helper = Join-Path $PSScriptRoot 'tools\fix-session-cwd.mjs'
    if (-not (Test-Path -LiteralPath $helper)) { $helper = Join-Path $RepoRoot 'tools\fix-session-cwd.mjs' }
    if (Test-Path -LiteralPath $helper) {
      # 0.4.19：执行器统一走 Get-HostNodeRunner（真 node → Electron ELECTRON_RUN_AS_NODE 兜底）。
      # 旧链路在无独立 node 时拿到 $null 再 & $null，ErrorActionPreference=Stop 下直接把 capture 打死。
      $cwdRunner = Get-HostNodeRunner $AppRoot
      if ($cwdRunner) {
        $cwdPrevEan = $env:ELECTRON_RUN_AS_NODE
        try {
          if ($cwdRunner.Electron) { $env:ELECTRON_RUN_AS_NODE = '1' }
          & $cwdRunner.Exe $helper $specPath *>&1 | ForEach-Object { if ($_ -and ([string]$_).Trim()) { Say ('  ' + ([string]$_).Trim()) } }
        } finally {
          if ($cwdRunner.Electron) {
            if ($null -eq $cwdPrevEan) { Remove-Item Env:ELECTRON_RUN_AS_NODE -ErrorAction SilentlyContinue } else { $env:ELECTRON_RUN_AS_NODE = $cwdPrevEan }
          }
        }
        if ($LASTEXITCODE -ne 0) { Warn '仓库会话头 cwd 归一时有文件失败（上面有原因），那几个会话可能带着本机路径入库' }
      } else {
        Warn '找不到可用的 node/Electron 执行器，跳过仓库会话头归一（仓库里会继续存本机路径）'
      }
    } else {
      Warn ('找不到 {0}，跳过仓库会话头归一（仓库里会继续存本机路径）' -f $helper)
    }
    Remove-Item -LiteralPath $specPath -Force -ErrorAction SilentlyContinue
    # 归一改过文件，需要重新统计进 changed 列表，交给调用方统一 git add -A 兜住
  # 0.4.80: conversations 归一化目录整目录分包；0.4.106: 改为 16 个稳定分片。
  #   原 conversations:main 单槽 ~745MB / 10 包，任一会话文件 append 都会令整槽指纹变化、
  #   10 包全部重打（实测 64s，占整轮 capture 的 1/3）。按相对路径 sha256 首字节 % 16 分桶后，
  #   一个会话文件变化只影响 1 个分片（~40MB / 1 包），其余 15 个分片指纹命中直接复用。
  #   硬链接暂存与 $convDir 同卷（$RepoRoot\workspace），不复制文件内容；暂存目录在 finally 删除。
  #   双写策略不变：保留逐文件副本供 apply 端目录重映射 / seq 护栏 / cwd 改写使用。
  if (Test-BundleEnabled $T) {
    $cbExcl = @()
    if ($T -and $T.Contains('bundle.excludeSlots')) { $cbExcl = @($T['bundle.excludeSlots'] | ForEach-Object { [string]$_ }) }
    $cbBlocked = ($cbExcl -contains 'conversations:main' -or $cbExcl -contains 'conversations' -or ($cbExcl | Where-Object { $_ -like 'conversations:shard-*' }))
    if ($cbBlocked) {
      Say '  会话目录 conversations 分片已被 bundle.excludeSlots 排除，本槽保留逐文件同步'
    } else {
      $shardCount = 16
      $shardStageRoot = Join-Path (Join-Path $RepoRoot 'workspace') ('.bundle-shards-' + $PID)
      try {
        $sha = [System.Security.Cryptography.SHA256]::Create()
        $buckets = @()
        for ($si = 0; $si -lt $shardCount; $si++) { $buckets += ,(New-Object System.Collections.ArrayList) }
        try {
          foreach ($f in @([IO.Directory]::EnumerateFiles($convDir, '*', [IO.SearchOption]::AllDirectories))) {
            $rel = $f.Substring($convDir.Length).TrimStart('\', '/')
            $h = $sha.ComputeHash([Text.Encoding]::UTF8.GetBytes($rel.Replace('\', '/')))
            $bi = [int]($h[0] % $shardCount)
            [void]$buckets[$bi].Add([pscustomobject]@{ Full = $f; Rel = $rel })
          }
        } finally { $sha.Dispose() }
        New-Item -ItemType Directory -Path $shardStageRoot -Force | Out-Null
        $shardBuilt = 0; $shardReused = 0; $shardFiles = 0; $shardPkgs = 0; $shardMs = 0
        for ($si = 0; $si -lt $shardCount; $si++) {
          $items = @($buckets[$si])
          if ($items.Count -eq 0) { continue }
          $slotName = ('shard-{0:d2}' -f $si)
          $stageDir = Join-Path $shardStageRoot $slotName
          New-Item -ItemType Directory -Path $stageDir -Force | Out-Null
          foreach ($it in $items) {
            $dst = Join-Path $stageDir $it.Rel
            $dstDir = Split-Path -Parent $dst
            if (-not (Test-Path -LiteralPath $dstDir)) { New-Item -ItemType Directory -Path $dstDir -Force | Out-Null }
            $linked = $false
            try { New-Item -ItemType HardLink -Path $dst -Target $it.Full -Force -ErrorAction Stop | Out-Null; $linked = $true } catch { $linked = $false }
            if (-not $linked) {
              try { Copy-Item -LiteralPath $it.Full -Destination $dst -Force -ErrorAction Stop }
              catch { Warn ('  会话分片硬链接/复制失败，跳过：' + $it.Rel) }
            }
          }
          # 复用 Sync-BundleSlot 的指纹缓存与打包逻辑；指纹未变时 Cached=true 且零 tar。
          $cbm = Sync-BundleSlot $RepoRoot $slotName $stageDir $DshHome $T 'active' '' 'conversations'
          if ($cbm) {
            $shardBuilt++
            if ($cbm.Cached) { $shardReused++ } else {
              $changed.Add(('workspace/bundles/conversations:{0}（conversations shard，{1} 个）' -f $slotName, @($cbm.Packages).Count)) | Out-Null
            }
            $shardFiles += [int]($cbm.ReusedFiles + $cbm.ChangedFiles)
            $shardPkgs += @($cbm.Packages).Count
            $shardMs += [int]$cbm.ElapsedMs
          }
        }
        Say ('  会话归一化目录 conversations 分片：{0}/{1} 槽命中缓存 / {2} 槽、{3} 个包、{4} 个文件（指纹 {5}ms）' -f $shardReused, $shardCount, $shardBuilt, $shardPkgs, $shardFiles, $shardMs)
      } catch {
        Warn ('  会话目录 conversations 分包失败，本槽保留逐文件同步：' + $_.Exception.Message)
      } finally {
        if (Test-Path -LiteralPath $shardStageRoot) { Remove-Item -LiteralPath $shardStageRoot -Recurse -Force -ErrorAction SilentlyContinue }
      }
    }
  }
  }
}

# ---------- 客户端安装目录的路径归一化 ----------
# 捕获时把「客户端安装目录」的绝对路径一律写成 {{APP_ROOT}}/ 前缀，apply 时再展开成本机路径。
# 这是跨机器同步的关键：否则仓库里会同时存在 A 机的 D:\ 和 B 机的 G:\，lockfile 与 package.json 永远对不上。
#
# 关键修复（2026-11-10）：旧版正则把目录名写死成 DeepSeekHarness，客户端装在 D:\DSH 时归一化整体失效，
# 本机绝对路径会被原样写进仓库 → 另一台 apply 后 lock 与 package.json 错位 → 安装半装 → 启动崩。
# 现在先按本机 -AppRoot 的实际路径做字面替换（任意目录名、任意盘符），再用「末级目录名」正则兜底。

function Set-AppRootToken([string]$text) {
  # 字面 {{TOKEN}}（文档里引用的 "{{DSH_HOME}}" 等）不参与路径归一化，先哨兵保护
  $text = Protect-LiteralTokens $text
  $text = Convert-AppRootText $text $AppRoot $AppRootToken
  # 0.4.24：profile\cordis.patch.yml 里 windows-mcp-bridge 的 command 是 DSH_HOME 下的绝对路径
  # （C:\Users\xxx\.dsh\dsh-windows-mcp\toolchain\...\windows-mcp.exe）。只 token 化 AppRoot 会漏掉它，
  # 换机后仍指向旧机 Administrator 路径、桥接 exe 失效。补一条 DSH_HOME → {{DSH_HOME}}。
  if ($text -and $DshHome -and $DshHome.Length -ge 5) {
    foreach ($v in (Get-PathVariants $DshHome)) { $text = $text.Replace($v, $DshHomeToken) }
    $text = [regex]::Replace($text, '(\{\{DSH_HOME\}\})((?:\\\\|\\(?!")|/)(?:\\(?!")|[^\\"\s,;:}{\[\]])*)', { param($m) $m.Groups[1].Value + ($m.Groups[2].Value.Replace('\\', '/').Replace('\', '/')) })
  }
  return (Restore-LiteralTokens $text)
}

Say "== DSH 配置同步 / capture =="

# 同步内容勾选（面板「同步内容」卡写在本机 ~\.dsh\config-sync-scope.json）
$Scope = Get-SyncScope $DshHome

$ProfileDir = Join-Path $DshHome ("profiles\" + $ProfileName)
if (-not $WorkspaceOnly -and -not (Test-Path -LiteralPath $ProfileDir)) { Die "找不到 profile：$ProfileDir" }
foreach ($d in @('profile', 'prompt', 'skills', 'presets', 'local-plugins', 'storages-record', 'settings', 'mnemon', 'plugin-data', 'extra', 'workspace', 'conversations', 'mcp-connectors', 'connector-accounts')) {
  $p = Join-Path $RepoRoot $d
  if (-not (Test-Path -LiteralPath $p)) { New-Item -ItemType Directory -Path $p -Force | Out-Null }
}

$changed = New-Object System.Collections.Generic.List[string]

# -WorkspaceOnly：只抓工作区 + 会话（B 机没装 DSH 也能先还原资料），抓完直接给提交指引并结束
if ($WorkspaceOnly) {
  if ($SkipWorkspace) { Die "-WorkspaceOnly 与 -SkipWorkspace 不能同时使用" }
  if (Test-SyncGroupEnabled $Scope 'workspace') { Sync-WorkspaceCapture } else { Skip-SyncGroup $Scope $RepoRoot 'workspace' }
  if (Test-SyncGroupEnabled $Scope 'conversations') { Sync-ConversationCapture } else { Skip-SyncGroup $Scope $RepoRoot 'conversations' }
  Say ""
  if ($changed.Count -eq 0) {
    Ok "工作区 / 会话与仓库一致，无需提交"
  } else {
    Say "本次有 $($changed.Count) 处变更："
    $changed | ForEach-Object { Say "  - $_" }
    Say ""
    Say "接着执行："
    Say "  cd `"$RepoRoot`""
    Say "  git add -A ; git commit -m `"workspace + sessions sync`" ; git push"
    Say "另一台机器：git pull ; powershell -ExecutionPolicy Bypass -File .\apply.ps1 -WorkspaceOnly"
  }
  return
}
function CopyTrackedBytes($src, $dst, $label) {
  # 0.4.107：字节保真唯一出口。原始字节 SHA-256 比对 + Copy-Item，
  # 绝不经过 UTF-8 解码、U+FFFD 替换、CRLF→LF 或占位符替换。
  if (Test-Path -LiteralPath $dst) {
    if ((Get-FileHash -LiteralPath $src -Algorithm SHA256).Hash -eq (Get-FileHash -LiteralPath $dst -Algorithm SHA256).Hash) {
      Say ("  =  " + $label + "（无变化）")
      return
    }
  }
  Copy-Item -LiteralPath $src -Destination $dst -Force
  $changed.Add($label) | Out-Null
  Ok ("更新 " + $label)
}
function Test-TrackedBinaryMagic([byte[]]$bytes) {
  # 0.4.107：无扩展名内容寻址文件（如 attachments/v1/objects/<sha256>）按魔数判二进制，
  # 不能依赖扩展名白名单；PNG 首字节 0x89 同时也是非法 UTF-8 首字节。
  if ($null -eq $bytes -or $bytes.Length -lt 4) { return $false }
  return (
    ($bytes[0] -eq 0x89 -and $bytes[1] -eq 0x50 -and $bytes[2] -eq 0x4E -and $bytes[3] -eq 0x47) -or  # PNG
    ($bytes[0] -eq 0xFF -and $bytes[1] -eq 0xD8) -or                                                     # JPEG
    ($bytes[0] -eq 0x47 -and $bytes[1] -eq 0x49 -and $bytes[2] -eq 0x46 -and $bytes[3] -eq 0x38) -or  # GIF
    ($bytes[0] -eq 0x50 -and $bytes[1] -eq 0x4B -and $bytes[2] -eq 0x03 -and $bytes[3] -eq 0x04) -or  # ZIP
    ($bytes[0] -eq 0x28 -and $bytes[1] -eq 0xB5 -and $bytes[2] -eq 0x2F -and $bytes[3] -eq 0xFD) -or  # zstd
    ($bytes[0] -eq 0x25 -and $bytes[1] -eq 0x50 -and $bytes[2] -eq 0x44 -and $bytes[3] -eq 0x46) -or  # PDF
    ($bytes[0] -eq 0x7F -and $bytes[1] -eq 0x45 -and $bytes[2] -eq 0x4C -and $bytes[3] -eq 0x46) -or  # ELF
    ($bytes[0] -eq 0x1F -and $bytes[1] -eq 0x8B) -or                                                     # gzip
    ($bytes[0] -eq 0x4D -and $bytes[1] -eq 0x5A -and $bytes[2] -eq 0x90 -and $bytes[3] -eq 0x00)      # PE
  )
}
function CopyNormalized($src, $dst) {
  # 0.4.107：保留向后兼容入口，统一走字节保真（含文本原行尾），不再做 CRLF→LF
  CopyTrackedBytes $src $dst (Split-Path -Leaf $dst)
}
function Get-RepoText([string]$path) {
  # 仓库里文件的现有文本：严格 UTF-8 解码、只去 BOM、不做换行归一/占位符替换（用来判断是否真的需要重写）
  $bytes = [IO.File]::ReadAllBytes($path)
  $strictUtf8 = New-Object System.Text.UTF8Encoding -ArgumentList $false, $true
  $text = $strictUtf8.GetString($bytes)
  if ($text.Length -gt 0 -and $text[0] -eq [char]0xFEFF) { $text = $text.Substring(1) }
  return $text
}
function Get-TrackedText([string]$path) {
  # 取「用于写进仓库的文本」：严格 UTF-8 解码（非法字节抛 DecoderFallbackException，调用方按二进制字节保真）、
  # 去 BOM、保留原行尾、客户端安装目录→{{APP_ROOT}}
  $bytes = [IO.File]::ReadAllBytes($path)
  $hasBom = ($bytes.Length -ge 3 -and $bytes[0] -eq 0xEF -and $bytes[1] -eq 0xBB -and $bytes[2] -eq 0xBF)
  $strictUtf8 = New-Object System.Text.UTF8Encoding -ArgumentList $false, $true
  $text = $strictUtf8.GetString($bytes)
  if ($hasBom -and $text.Length -gt 0 -and $text[0] -eq [char]0xFEFF) { $text = $text.Substring(1) }
  return @{ Text = (Set-AppRootToken $text); Bom = $hasBom }
}
function NormalizeTree($dir) {
  # 目录镜像后调用：文本仅做占位符化（保留原行尾，绝不 CRLF→LF），二进制直接跳过
  if (-not (Test-Path -LiteralPath $dir)) { return }
  # 0.4.28：逐目录枚举，超长路径不再打死整轮（这里遍历的是仓库副本，通常不长，但同一份函数也会被别处调）
  foreach ($fi in @(Get-TreeFiles -Root $dir -Quiet)) {
    $ext = $fi.Extension.ToLower()
    if ($ext -in @('.tgz', '.zip', '.png', '.jpg', '.jpeg', '.gif', '.ico', '.exe', '.dll', '.wasm', '.lib', '.emf', '.ppm')) { continue }
    $safePath = Get-LongPathSafe $fi.FullName
    $bytes = [IO.File]::ReadAllBytes($safePath)
    if (Test-TrackedBinaryMagic $bytes) { continue }
    $strictUtf8 = New-Object System.Text.UTF8Encoding -ArgumentList $false, $true
    try { $raw = $strictUtf8.GetString($bytes) }
    catch [System.Text.DecoderFallbackException] { continue }
    $hasBom = ($bytes.Length -ge 3 -and $bytes[0] -eq 0xEF -and $bytes[1] -eq 0xBB -and $bytes[2] -eq 0xBF)
    if ($hasBom -and $raw.Length -gt 0 -and $raw[0] -eq [char]0xFEFF) { $raw = $raw.Substring(1) }
    $norm = Set-AppRootToken $raw
    if ($raw -ceq $norm) { continue }
    [IO.File]::WriteAllText($safePath, $norm, (New-Object Text.UTF8Encoding($hasBom, $false)))
  }
}
function CopyTracked($src, $dst, $label, [switch]$ForceBinary) {
  $ext = [IO.Path]::GetExtension($src).ToLower()
  if ($ForceBinary -or $ext -in @('.tgz', '.zip', '.png', '.jpg', '.jpeg', '.gif', '.ico', '.exe', '.dll', '.wasm', '.lib', '.emf', '.ppm')) {
    CopyTrackedBytes $src $dst $label
    return
  }
  # 0.4.107：严格 UTF-8 解码；非法字节/二进制魔数一律视为二进制走字节复制，
  # 文本也保留原行尾（CRLF/LF 不改写），杜绝 EF BF BD 替换与 ~1.79x 膨胀。
  $bytes = [IO.File]::ReadAllBytes($src)
  $strictUtf8 = New-Object System.Text.UTF8Encoding -ArgumentList $false, $true
  try {
    if (Test-TrackedBinaryMagic $bytes) { CopyTrackedBytes $src $dst $label; return }
    $mine = Get-TrackedText $src
  } catch [System.Text.DecoderFallbackException] {
    CopyTrackedBytes $src $dst $label
    return
  }
  # 文本：和仓库里「原样文本」比较（不能把仓库文本也先做占位符替换，否则盘符残留会被判成"无变化"）
  if (Test-Path -LiteralPath $dst) {
    try {
      if ((Get-RepoText $dst) -ceq $mine.Text) {
        Say ("  =  " + $label + "（无变化）")
        return
      }
    } catch [System.Text.DecoderFallbackException] {
      CopyTrackedBytes $src $dst $label
      return
    }
  }
  [IO.File]::WriteAllText($dst, $mine.Text, (New-Object Text.UTF8Encoding($mine.Bom, $false)))
  $changed.Add($label) | Out-Null
  Ok ("更新 " + $label)
}

if (Test-SyncGroupEnabled $Scope 'profile') {
# 1) profile 配置
# package.json 里的 link: 指向的是「本机客户端的绝对路径」，入库存成 {{APP_ROOT}}/ 前缀。
# 这样 A 机 apply 后路径变成本机的、B 机再 capture 也不会把仓库改成自己的盘符，
# 更关键的是 pnpm-lock.yaml 与 package.json 的 specifier 始终一致，--frozen-lockfile 不会挂。
$pkgRaw = $null
$pkgSrc = Join-Path $ProfileDir 'package.json'
if (Test-Path -LiteralPath $pkgSrc) { $pkgRaw = Set-AppRootToken ([IO.File]::ReadAllText($pkgSrc)) }
foreach ($dirName in @('dsh-our-free-model-2.8.0', 'dsh-purge-1.1.92')) {
  $pattern = 'link:[^"]*' + [regex]::Escape($dirName)
  $pkgRaw = [regex]::Replace($pkgRaw, $pattern, ('link:' + $AppRootToken + '/' + $dirName), 'IgnoreCase')
}
# dsh-config-sync-plugin 已发布到 npm。本机开发用 link: 指本地源码目录，但那个目录只在主力机存在；
# 若把 link:{{APP_ROOT}}/dsh-config-sync-plugin-xxx 同步进仓库，目标机 AppRoot 下没有该目录、
# local-plugins 也无对应归档 → pnpm 装不上 → bundle "dsh-config-sync-plugin" 解析失败、DSH 起不来。
# 所以入库存成 npm 版本（读本机已装插件的真实版本），目标机 apply 后 pnpm 从 registry 安装。
# 0.4.27：归一的不只是 link:，还有「裸版本号」。
# 原逻辑只把 link: 改写成 npm 版本；如果 package.json 里已经是 0.4.17 这种裸版本号，
# 就原样入库 —— 于是「插件自更新到 0.4.26 的机器推上去的仍是 0.4.17」，另一台 pull 就装回旧版
# （真实故障：重新拉取后插件版本回退到 0.4.17）。这里一律按本机 node_modules 里的真实版本改写。
$cssVer = $null
$cssPkgLocal = Join-Path $ProfileDir 'node_modules\dsh-config-sync-plugin\package.json'
if (Test-Path -LiteralPath $cssPkgLocal) {
  try {
    $cssTxt = [IO.File]::ReadAllText($cssPkgLocal)
    if ($cssTxt.Length -gt 0 -and $cssTxt[0] -eq [char]0xFEFF) { $cssTxt = $cssTxt.Substring(1) }
    $cssVer = [string](($cssTxt | ConvertFrom-Json).version)
    if ($cssVer) {
      $cssOld = $null
      $mOld = [regex]::Match($pkgRaw, '"dsh-config-sync-plugin"\s*:\s*"([^"]*)"')
      if ($mOld.Success) { $cssOld = $mOld.Groups[1].Value }
      # link: 开发写法 与 裸版本号 都归一到实际已装版本；其它形态（file:/workspace: 等）不动
      $pkgRaw = [regex]::Replace($pkgRaw, '"dsh-config-sync-plugin"\s*:\s*"(?:link:[^"]*|[0-9][^"]*)"', ('"dsh-config-sync-plugin": "' + $cssVer + '"'))
      if ($cssOld -and $cssOld -ne $cssVer) {
        Ok "profile\package.json：dsh-config-sync-plugin 依赖 $cssOld -> $cssVer（按本机已装版本归一）"
      } elseif ($cssOld -like 'link:*') {
        Ok "profile\package.json：dsh-config-sync-plugin 依赖归一为 npm 版本 $cssVer（不再写 link:）"
      } else {
        Say "  =  profile\package.json：dsh-config-sync-plugin 已是 $cssVer（无需归一）"
      }
    }
  } catch { Warn "读不到本机 dsh-config-sync-plugin 版本，保留原写法：$($_.Exception.Message)" }
}
if ($pkgRaw) {
  $norm = $pkgRaw -replace "`r`n", "`n"
  $dst = Join-Path $RepoRoot 'profile\package.json'
  $existing = $null
  if (Test-Path -LiteralPath $dst) { $existing = [IO.File]::ReadAllText($dst) -replace "`r`n", "`n" }
  if ($null -ne $existing -and $existing -eq $norm) {
    Say "  =  profile\package.json（无变化）"
  } else {
    [IO.File]::WriteAllText($dst, $norm, (New-Object Text.UTF8Encoding($false, $false)))
    $changed.Add('profile\package.json') | Out-Null
    Ok "更新 profile\package.json（link 路径已归一为 $AppRootToken）"
  }
}
# 0.4.54：复制 pnpm-lock.yaml 前先保证它与 profile/package.json 的 specifier 一致。
# 旧逻辑只归一 package.json（dsh-config-sync-plugin 按本机实装版本改写），不重算 lock；
# 插件经市场/自更新升到新版后 profile/package.json 变了、pnpm-lock.yaml 仍钉旧版，
# capture 把脱节的 lock 提交进仓库 → 另一台 --frozen-lockfile 必挂（ERR_PNPM_OUTDATED_LOCKFILE），
# 只能 --no-frozen 软兜底；兜底失败则插件 host 不加载、前端 API 空 body（Unexpected end of JSON input）。
$lockSrc0454 = Join-Path $ProfileDir 'pnpm-lock.yaml'
$pkgSrc0454 = Join-Path $ProfileDir 'package.json'
if ((Test-Path -LiteralPath $lockSrc0454) -and (Test-Path -LiteralPath $pkgSrc0454)) {
  $lockText0454 = [IO.File]::ReadAllText($lockSrc0454)
  $pkgJson0454 = $null
  try { $pkgJson0454 = [IO.File]::ReadAllText($pkgSrc0454) | ConvertFrom-Json } catch { $pkgJson0454 = $null }
  if ($pkgJson0454 -and $pkgJson0454.dependencies) {
    $stale0454 = New-Object System.Collections.ArrayList
    foreach ($prop in $pkgJson0454.dependencies.PSObject.Properties) {
      $depName0454 = [string]$prop.Name
      $depSpec0454 = [string]$prop.Value
      # 只校验裸版本号依赖；link:/file:/workspace: 由 apply 侧改写，不进 lock 的 packages 版本段
      if ($depSpec0454 -notmatch '^\d') { continue }
      # pnpm v9 的 lockfile 会给带 scope 的包名套单引号，行形如 "  '@scope/pkg@1.2.3':"，peer 链再跟括号。
      # 旧式 "name@ver[:(]" 对 scope 包必然不命中 → 每次 capture 都误报 3 项并白跑一次 pnpm install。
      # 行首锚定 + 可选单引号 + 冒号/括号收尾：既命中真依赖行，也不会被 "0.4.8" 命中成 "0.4.84"。
      $rx0454 = '(?m)^\s+''?' + [regex]::Escape($depName0454) + '@' + [regex]::Escape($depSpec0454) + '''?(?:\s*:|[(])'
      if (-not [regex]::IsMatch($lockText0454, $rx0454)) {
        [void]$stale0454.Add([pscustomobject]@{ Name = $depName0454; Spec = $depSpec0454; Rx = $rx0454 })
      }
    }
    if ($stale0454.Count -gt 0) {
      Warn ("pnpm-lock.yaml 与 package.json 版本不一致（" + $stale0454.Count + " 项）：" + (($stale0454 | ForEach-Object { $_.Name + '@' + $_.Spec }) -join '、'))
      $nodeExe0454 = Join-Path $AppRoot 'resources\runtime\primary-runtime\dependencies\node\bin\node.exe'
      $pnpmCjs0454 = Join-Path $AppRoot 'resources\runtime\primary-runtime\dependencies\pnpm\bin\pnpm.cjs'
      if ((Test-Path -LiteralPath $nodeExe0454) -and (Test-Path -LiteralPath $pnpmCjs0454)) {
        Say "  用内置 pnpm 刷新 lockfile（--lockfile-only，不改动 node_modules）..."
        $lockCode0454 = 0
        Push-Location $ProfileDir
        try {
          & $nodeExe0454 $pnpmCjs0454 install --lockfile-only 2>&1 | ForEach-Object { Say ("    " + $_) }
          $lockCode0454 = $LASTEXITCODE
        } finally { Pop-Location }
        if ($lockCode0454 -eq 0) {
          $lockText0454 = [IO.File]::ReadAllText($lockSrc0454)
          $still0454 = @($stale0454 | Where-Object { -not [regex]::IsMatch($lockText0454, $_.Rx) })
          if ($still0454.Count -eq 0) { Ok "lockfile 已刷新并与 package.json 对齐" }
          else { Warn ("lockfile 刷新后仍不一致：" + (($still0454 | ForEach-Object { $_.Name + '@' + $_.Spec }) -join '、') + "；请在主力机 profile 目录手动 pnpm install 后再 capture") }
        } else {
          Warn "pnpm --lockfile-only 返回 $lockCode0454；本次仍复制旧 lock，另一台可能 frozen 失败（apply 会自动 no-frozen 兜底）"
        }
      } else {
        Warn "找不到内置 pnpm（$nodeExe0454 / $pnpmCjs0454），无法自动刷新 lock；请在主力机 profile 目录手动 pnpm install 后再 capture"
      }
    } else {
      Say "  =  pnpm-lock.yaml 与 package.json 版本一致（无需刷新）"
    }
  }
}
foreach ($f in @('pnpm-lock.yaml', 'pnpm-workspace.yaml', 'cordis.yml', 'cordis.patch.yml')) {
  $src = Join-Path $ProfileDir $f
  if (Test-Path -LiteralPath $src) { CopyTracked $src (Join-Path $RepoRoot "profile\$f") "profile\$f" }
  elseif (Test-Path -LiteralPath (Join-Path $RepoRoot "profile\$f")) {
    Warn "本机缺少 profile\$f，仓库里保留的是上一次的副本（该机器 apply 时会把它铺过来）"
  }
}

# 1.5) 宿主版本契约：记下本机实测的 app 版本，另一台 apply 时据此比对，版本不一致就不铺实验性 bundle
# 只写 appVersion + electronVersion，不写机器名/日期（那两样会让每次 capture 都产生假 diff）。
# 防降级 + 不冻死（0.4.19）：按 semver 单向采纳——本机版本比仓库契约新才改写；本机更旧只告警，
# 防止「较旧的那台 capture 一次就把契约拉低」。旧策略「只要不等就保持不变」会让 app 每次
# nightly 升级后契约永久冻结在旧版（apply 的实验 bundle 门控因此一直对着旧版本判断）。
$hostAppVersion = Get-HostAppVersion $AppRoot
$contractPath = Join-Path $RepoRoot 'profile\host-contract.json'
if (-not $hostAppVersion) {
  Warn "读不到 app 版本（$AppRoot\resources\app\package.json），跳过 host-contract.json"
} else {
  $contractText = ("{`n  `"appVersion`": `"$hostAppVersion`",`n  `"electronVersion`": `"$(Get-HostElectronVersion $AppRoot)`"`n}`n")
  $existing = $null
  if (Test-Path -LiteralPath $contractPath) {
    try { $existing = [string](Get-Content -LiteralPath $contractPath -Raw -Encoding utf8 | ConvertFrom-Json).appVersion } catch { $existing = $null }
  }
  if ($existing -and ($existing -ne $hostAppVersion)) {
    $cmp = Compare-Semver $hostAppVersion $existing
    if ($cmp -gt 0) {
      Warn ("仓库契约 app = $existing 落后于本机 $hostAppVersion，按 0.4.19 单向采纳规则升级契约")
      $adoptNewer = $true
    } else {
      Warn "仓库契约 app = $existing，本机 app = $hostAppVersion（本机较旧或无法比较，契约保持不变；防止旧机器拉低契约）"
      $adoptNewer = $false
    }
  } else {
    $adoptNewer = $true
  }
  if ($adoptNewer) {
    $norm = $contractText -replace "`r`n", "`n"
    $now = if (Test-Path -LiteralPath $contractPath) { ([IO.File]::ReadAllText($contractPath) -replace "`r`n", "`n") } else { '' }
    if ($now -ceq $norm) {
      Say "  =  profile\host-contract.json（无变化）"
    } else {
      [IO.File]::WriteAllText($contractPath, $norm, (New-Object Text.UTF8Encoding($false, $false)))
      $changed.Add('profile\host-contract.json') | Out-Null
      Ok "写入 profile\host-contract.json（app = $hostAppVersion）"
    }
  }
}

} else { Skip-SyncGroup $Scope $RepoRoot 'profile' }

# 2) 全局提示
if (Test-SyncGroupEnabled $Scope 'prompt') {
foreach ($f in @('AGENTS.md', 'prompt-inject.md')) {
  if (-not (Test-SyncItemEnabled $Scope 'prompt' $f)) { Skip-SyncItem $Scope $RepoRoot 'prompt' $f ("prompt\" + $f); continue }
  $src = Join-Path $DshHome $f
  if (Test-Path -LiteralPath $src) { CopyTracked $src (Join-Path $RepoRoot "prompt\$f") "prompt\$f" }
  elseif (Test-Path -LiteralPath (Join-Path $RepoRoot "prompt\$f")) {
    Warn "本机缺少 prompt\$f，仓库里保留的是上一次的副本"
  }
}

} else { Skip-SyncGroup $Scope $RepoRoot 'prompt' }

# 3) Skills（镜像）
if (Test-SyncGroupEnabled $Scope 'skills') {
$skillsSrc = Join-Path $DshHome 'skills'
$skillsDst = Join-Path $RepoRoot 'skills'
if (Test-Path -LiteralPath $skillsSrc) {
  Get-ChildItem -LiteralPath $skillsSrc -Directory -Force | ForEach-Object {
    if (-not (Test-SyncItemEnabled $Scope 'skills' $_.Name)) { Skip-SyncItem $Scope $RepoRoot 'skills' $_.Name ("skills\" + $_.Name); return }
    $dstDir = Join-Path $skillsDst $_.Name
    if (-not (Test-Path -LiteralPath $dstDir)) { $changed.Add("skills\$($_.Name)") | Out-Null }
    if (Test-Path -LiteralPath $dstDir) { Remove-Item -LiteralPath $dstDir -Recurse -Force }
    Copy-Item -LiteralPath $_.FullName -Destination $dstDir -Recurse -Force
    NormalizeTree $dstDir
  }
  $count = (Get-ChildItem -LiteralPath $skillsSrc -Directory -Force | Measure-Object).Count
  Ok "已抓取 $count 个 Skill"
  if ((Test-SyncToggle $T 'mirror.skills') -and -not $NoMirrorSkills) {
    Get-ChildItem -LiteralPath $skillsDst -Directory -Force | Where-Object {
      -not (Test-Path -LiteralPath (Join-Path $skillsSrc $_.Name))
    } | ForEach-Object {
      # 被忽略规则挡掉、但本机源目录仍在的 Skill → 仓库副本保留（默认 mirror.respectRules）
      $onDisk = Test-Path -LiteralPath (Join-Path $skillsSrc $_.Name)
      if (-not (Test-SyncMirrorAllowed $T 'mirror.skills' ([bool]$onDisk))) { return }
      Remove-Item -LiteralPath $_.FullName -Recurse -Force
      $changed.Add("skills\$($_.Name)（删除）") | Out-Null
      Warn "仓库中移除本机已不存在的 Skill：$($_.Name)"
    }
  }
}

} else { Skip-SyncGroup $Scope $RepoRoot 'skills' }

# 4) Agent 预设
if (Test-SyncGroupEnabled $Scope 'presets') {
$presetSrc = Join-Path $DshHome '.agent-presets'
$presetDst = Join-Path $RepoRoot 'presets'
if (Test-Path -LiteralPath $presetSrc) {
  Get-ChildItem -LiteralPath $presetSrc -Directory -Force | ForEach-Object {
    if (-not (Test-SyncItemEnabled $Scope 'presets' $_.Name)) { Skip-SyncItem $Scope $RepoRoot 'presets' $_.Name ("presets\" + $_.Name); return }
    $dstDir = Join-Path $presetDst $_.Name
    if (Test-Path -LiteralPath $dstDir) { Remove-Item -LiteralPath $dstDir -Recurse -Force }
    Copy-Item -LiteralPath $_.FullName -Destination $dstDir -Recurse -Force
    NormalizeTree $dstDir
  }
  Ok "已抓取 Agent 预设：$((Get-ChildItem -LiteralPath $presetSrc -Directory -Force | Select-Object -ExpandProperty Name) -join ', ')"
}

} else { Skip-SyncGroup $Scope $RepoRoot 'presets' }

# 5) 技能市场台账
if (Test-SyncGroupEnabled $Scope 'storages-record') {
$dataDir = Join-Path $DshHome 'storages\@montersy123\dsh-skill-market\data'
foreach ($pair in @(@('installed.json', 'skill-market-installed.json'), @('panel.json', 'skill-market-panel.json'))) {
  if (-not (Test-SyncItemEnabled $Scope 'storages-record' $pair[1])) {
    Skip-SyncItem $Scope $RepoRoot 'storages-record' $pair[1] ("storages-record\" + $pair[1])
    continue
  }
  $src = Join-Path $dataDir $pair[0]
  if (Test-Path -LiteralPath $src) { CopyTracked $src (Join-Path $RepoRoot ("storages-record\" + $pair[1])) ("storages-record\" + $pair[1]) }
}
} else { Skip-SyncGroup $Scope $RepoRoot 'storages-record' }

# 5.5) 插件设置与工作流（跨机需要一致的那些小配置）
# 0.3.30 起：① 覆盖到各插件自己的配置（以前只同步 4 个）；② 写进仓库前把本机根路径换成
# {{APP_ROOT}} / {{DSH_HOME}} / {{WORKSPACE_HOME}} / {{ROOT:<key>}} 占位符，
# 换机器落地时由 apply 展开成本机路径，不会把老机器的盘符带过去。
if (Test-SyncGroupEnabled $Scope 'settings') {
  # 路径根：第一次跑就落一份（供稳定不变），之后沿用用户确认过的值
  $roots = Get-SyncRoots $DshHome $AppRoot $WorkspaceHome
  # 每次 capture 都把根写回一份：userHome 是自动探测的，写盘后面板才看得到、也才能被用户改掉
  Save-SyncRoots $DshHome $roots | Out-Null
  Ok ('路径根：appRoot=' + $roots.appRoot + '；dshHome=' + $roots.dshHome + '；workspaceHome=' + $roots.workspaceHome + '（已写入 config-sync-roots.json）')

  $settingsMap = @(
    @{ Repo = 'settings\our-free-model.json';        Src = (Join-Path $DshHome 'our-free-model\settings.json');                          Label = 'our-free-model 插件设置' },
    @{ Repo = 'settings\comfyui-workflows.json';     Src = (Join-Path $DshHome 'data\dsh-comfyui\workflows.json');                    Label = 'ComfyUI 工作流库' },
    @{ Repo = 'settings\dsh-pet-main-config.jsonc';  Src = (Join-Path $DshHome 'dsh-pet\main-config.jsonc');                          Label = '桌宠配置' },
    @{ Repo = 'settings\dsh-market-state.json';      Src = (Join-Path $DshHome ("profiles\" + $ProfileName + '\.dsh-market\state.json')); Label = '插件市场状态' },
    @{ Repo = 'settings\dsh-pet-memory.json';        Src = (Join-Path $DshHome 'dsh-pet\memory.json');                                Label = '桌宠记忆' },
    @{ Repo = 'settings\our-free-model-picks.json';  Src = (Join-Path $DshHome 'our-free-model\picks.json');                          Label = 'our-free-model 收藏' },
    @{ Repo = 'settings\dsh-im-interface-language.json'; Src = (Join-Path $DshHome 'integrations\dsh-im\interface-language.json');   Label = 'dsh-im 界面语言' },
    @{ Repo = 'settings\dsh-qq-config.json';         Src = (Join-Path $DshHome 'integrations\dsh-qq\config.json');                    Label = 'QQ 集成配置' },
    @{ Repo = 'settings\dsh-qq-workspaces.json';     Src = (Join-Path $DshHome 'integrations\dsh-qq\workspaces.json');                Label = 'QQ 集成工作区' },
    @{ Repo = 'settings\redteam-preset-declare.json'; Src = (Join-Path $DshHome 'redteam\preset-declare.json');                        Label = '红队预设声明' },
    @{ Repo = 'settings\task-board-ledger.json';     Src = (Join-Path $DshHome 'task-board\ledger-v2.json');                          Label = '任务板台账' },
    @{ Repo = 'settings\task-board-scheduler.json';  Src = (Join-Path $DshHome 'task-board\scheduler-v2.json');                       Label = '任务板调度' },
    @{ Repo = 'settings\dsh-workspaces.json';        Src = (Join-Path $DshHome 'storages\workspace.json');                            Label = 'DSH 工作区登记' },
    @{ Repo = 'settings\workspace-archives.json';    Src = (Join-Path $DshHome 'dsh-session-manager\workspace-archives.v1.json');     Label = 'DSH 工作区隐藏状态' },
    # 0.4.24：Windows-MCP 版本状态（active/previous/history/lastCheck），此前是 .dsh 根散落文件、
    # plugin-data 只扫一级目录、settings 白名单也没有它 → 跨机一直丢。纳入 settings 组。
    @{ Repo = 'settings\dsh-windows-mcp.versions.json'; Src = (Join-Path $DshHome 'dsh-windows-mcp.versions.json');                   Label = 'Windows-MCP 版本状态' }
  )
  foreach ($m in $settingsMap) {
    if (-not (Test-SyncItemEnabled $Scope 'settings' ($m.Repo -replace '^settings\\', ''))) {
      Skip-SyncItem $Scope $RepoRoot 'settings' $m.Repo $m.Repo
      continue
    }
    if (-not (Test-Path -LiteralPath $m.Src)) {
      Warn ("本机没有 " + $m.Label + " 的源文件，跳过：" + $m.Src)
      continue
    }
    # 0.4.57：session-manager 工作区归档 JSON 采集前校验；损坏不入库（仓库保留上一合法版）。
    if ($m.Repo -eq 'settings\workspace-archives.json') {
      $smJv = Test-JsonFileParseable $m.Src
      if (-not $smJv.Ok) {
        $smJDetail = if ($smJv.Line -gt 0) { "line $($smJv.Line) col $($smJv.Column) pos $($smJv.Position)" } else { [string]$smJv.Error }
        Warn ("跳过损坏的 session-manager 工作区归档（未采集，仓库保留上一合法版）：{0} —— {1}" -f $m.Repo, $smJDetail)
        Add-SyncNotice -Kind 'invalid-json' -Path $m.Repo -Reason ("workspace-archives 采集前校验失败，已跳过不入库：" + $smJDetail)
        continue
      }
    }
    $txt = [IO.File]::ReadAllText($m.Src)
    if ($m.Repo -eq 'settings\our-free-model.json') {
      # 这个文件里有插件自己每秒/每轮刷新的运行时字段，原样入库会导致每次 capture 都"有改动"
      foreach ($k in @('catalogSyncedAt', 'reloadedAt', 'reloadCount')) {
        $txt = $txt -replace ('("' + $k + '"\s*:\s*)[0-9]+'), '${1}0'
      }
    }
    # 本机根路径 → 占位符（换机器后由 apply 展开）
    $txt = ConvertTo-TokenText $txt $roots
    $norm = $txt -replace "`r`n", "`n"
    $dstFile = Join-Path $RepoRoot $m.Repo
    $existing = $null
    if (Test-Path -LiteralPath $dstFile) { $existing = [IO.File]::ReadAllText($dstFile) -replace "`r`n", "`n" }
    if ($null -ne $existing -and $existing -eq $norm) {
      Say ("  =  " + $m.Repo + "（无变化）")
    } else {
      $dstDir = Split-Path -Parent $dstFile
      if (-not (Test-Path -LiteralPath $dstDir)) { New-Item -ItemType Directory -Path $dstDir -Force | Out-Null }
      [IO.File]::WriteAllText($dstFile, $norm, (New-Object Text.UTF8Encoding($false, $false)))
      $changed.Add($m.Repo) | Out-Null
      Ok ("更新 " + $m.Repo)
    }
  }

} else { Skip-SyncGroup $Scope $RepoRoot 'settings' }

# 5.6) 开关随同步走（0.4.28）：把 sync=true 的开关项导出到仓库 settings\config-sync-toggles.json
# 0.4.27 的开关文件（scope / extra / toggles）全在 <DshHome> 根、都不进仓库，
# 于是 A 机调好的策略到 B 机全是默认值 —— 两台机器行为不一致，与"同步后完全一致"直接冲突。
if (Test-SyncGroupEnabled $Scope 'settings') {
  $nTg = Export-SyncTogglesToRepo $DshHome $RepoRoot
  if ($nTg -gt 0) { Ok ('已导出同步开关 {0} 项 → settings\config-sync-toggles.json（随同步到另一台机器）' -f $nTg) }
  else { Say '  =  settings\config-sync-toggles.json（无变化）' }
}

# 5.5) MCP 连接器配置（0.4.24 补全：此前面板有组、这里只有建空目录，没有真正抓取）
# mcp_connector.json 含 OAuth token / API Key，属敏感文件：文本里 token 会被 ConvertTo-TokenText
# 归一本机路径（若字段里有），但凭据本身原样入库——这是用户要跨机复用授权的明确选择。
if (Test-SyncGroupEnabled $Scope 'mcp-connectors') {
  $mcpSrc = Join-Path $DshHome 'storages\mcp_connector.json'
  $mcpDst = Join-Path $RepoRoot 'mcp-connectors\mcp_connector.json'
  if (Test-Path -LiteralPath $mcpSrc) {
    $mcpRoots = Get-SyncRoots $DshHome $AppRoot $WorkspaceHome
    $txt = [IO.File]::ReadAllText($mcpSrc)
    $txt = ConvertTo-TokenText $txt $mcpRoots
    $norm = $txt -replace "`r`n", "`n"
    $existing = $null
    if (Test-Path -LiteralPath $mcpDst) { $existing = [IO.File]::ReadAllText($mcpDst) -replace "`r`n", "`n" }
    if ($null -ne $existing -and $existing -eq $norm) {
      Say "  =  mcp-connectors\mcp_connector.json（无变化）"
    } else {
      $mcpDir = Split-Path -Parent $mcpDst
      if (-not (Test-Path -LiteralPath $mcpDir)) { New-Item -ItemType Directory -Path $mcpDir -Force | Out-Null }
      [IO.File]::WriteAllText($mcpDst, $norm, (New-Object Text.UTF8Encoding($false, $false)))
      $changed.Add('mcp-connectors\mcp_connector.json') | Out-Null
      Ok "更新 mcp-connectors\mcp_connector.json（含 OAuth/API Key 凭据，敏感文件）"
    }
  } else {
    Warn "本机没有 storages\mcp_connector.json，跳过 MCP 连接器同步"
  }
} else { Skip-SyncGroup $Scope $RepoRoot 'mcp-connectors' }

# 5.7) 连接器账号凭据（0.4.51）：Trae 鉴权文件 + WorkBuddy vault 白名单原样入库。
# 这些文件含明文 token，只写进用户自己的配置同步仓库；日志只打印相对文件名，绝不打印内容。
if (Test-SyncGroupEnabled $Scope 'connector-accounts') {
  $caRoots = Get-SyncRoots $DshHome $AppRoot $WorkspaceHome
  $caFiles = @(Get-ConnectorAccountFiles $DshHome)
  $caCount = 0
  foreach ($ca in $caFiles) {
    if (-not (Test-SyncItemEnabled $Scope 'connector-accounts' $ca.Rel)) {
      Skip-SyncItem $Scope $RepoRoot 'connector-accounts' $ca.Rel ('connector-accounts\' + $ca.Rel)
      continue
    }
    if (-not (Test-Path -LiteralPath $ca.Full -PathType Leaf)) { continue }
    try {
      $caBytes = [IO.File]::ReadAllBytes($ca.Full)
      $caHasBom = ($caBytes.Length -ge 3 -and $caBytes[0] -eq 0xEF -and $caBytes[1] -eq 0xBB -and $caBytes[2] -eq 0xBF)
      $caText = [Text.Encoding]::UTF8.GetString($caBytes)
      if ($caHasBom -and $caText.Length -gt 0 -and $caText[0] -eq [char]0xFEFF) { $caText = $caText.Substring(1) }
      $caText = ConvertTo-TokenText $caText $caRoots
      # 原样字节保真：凭据 JSON 不做 CRLF→LF 归一，也不改任何字段；只在必要时换本机根路径占位符。
      $caNorm = $caText
      $caDst = Join-Path $RepoRoot ('connector-accounts\' + $ca.Rel)
      $caExisting = $null
      if (Test-Path -LiteralPath $caDst) {
        $caExBytes = [IO.File]::ReadAllBytes($caDst)
        $caExisting = [Text.Encoding]::UTF8.GetString($caExBytes)
        if ($caExisting.Length -gt 0 -and $caExisting[0] -eq [char]0xFEFF) { $caExisting = $caExisting.Substring(1) }
      }
      if ($null -ne $caExisting -and $caExisting -ceq $caNorm) {
        Say ('  =  connector-accounts\' + $ca.Rel + '（无变化）')
      } else {
        $caDir = Split-Path -Parent $caDst
        if (-not (Test-Path -LiteralPath $caDir)) { New-Item -ItemType Directory -Path $caDir -Force | Out-Null }
        [IO.File]::WriteAllText($caDst, $caNorm, (New-Object Text.UTF8Encoding($caHasBom, $false)))
        $changed.Add(('connector-accounts\' + $ca.Rel)) | Out-Null
        $caCount++
        Ok ('更新 connector-accounts\' + $ca.Rel + '（含明文令牌，敏感文件）')
      }
    } catch {
      Warn ('跳过连接器账号凭据（读取或写入失败）：' + $ca.Rel)
    }
  }
  if ($caCount -gt 0) { Ok ('已抓取连接器账号凭据 {0} 份（token 未输出）' -f $caCount) }
} else { Skip-SyncGroup $Scope $RepoRoot 'connector-accounts' }

# 6) 记忆插件数据目录 mnemon（与记忆插件配套，需要跨机一致）
# 0.4.31：分区判定与备份统一走通用插件注册表；mnemon 结果必须与 0.4.29 完全一致。
$PluginReg = Get-PluginRegistry $AppRoot $DshHome
# 0.4.31：通用插件数据段要先把本机路径根算出来（下面 plugin-data 段会再次赋值，语义相同）。
$pdRoots = Get-SyncRoots $DshHome $AppRoot $WorkspaceHome
if (Test-SyncGroupEnabled $Scope 'mnemon') {
# 0.4.31：分区判定统一由 Test-MnemonRelEnabled 薄封装转调 registry，保留 0.4.30 的源码契约。
# 0.5.02：记忆目录不再硬编码 <APP_ROOT>\mnemon。取值链：环境变量 → 本机 cordis.patch.yml 的 dataDir
# → 退回 <APP_ROOT>\mnemon（0.5.01 行为）。插件数据目录也跟着一起外置的人，靠这条才不会抓空。
$mnemonDirInfo = Get-MnemonDataDirInfo $AppRoot $DshHome $ProfileName
$mnemonSrc = [string]$mnemonDirInfo.Path
$mnemonDst = Join-Path $RepoRoot 'mnemon'
if ($mnemonDirInfo.Source -eq 'default') {
  if (Test-Path -LiteralPath $mnemonSrc) {
    Warn ('记忆目录取自默认位置（{0}），它位于客户端安装目录内，覆盖安装会清空。建议在面板把记忆目录改到数据根。' -f $mnemonSrc)
    Add-SyncNotice -Kind 'in-app-root' -Path $mnemonSrc -Reason '记忆数据在安装目录内，升级会清空'
  }
} else {
  Say ('  =  记忆目录：{0}（来源 {1}）' -f $mnemonSrc, $mnemonDirInfo.Source)
}
if (Test-Path -LiteralPath $mnemonSrc) {
  # 0.4.28：逐目录枚举（长路径不打死整轮）
  $mnAllFiles = @(Get-TreeFiles -Root $mnemonSrc -Label '记忆数据 mnemon')
  $mnCopied = 0
  $mnJsonBad = 0
  foreach ($f in $mnAllFiles) {
    $rel = Get-RelPath $mnemonSrc $f.FullName
    if (-not $rel) { Warn "跳过（无法求相对路径）：$($f.FullName)"; continue }
    if (-not (Test-MnemonRelEnabled $T $rel $AppRoot $DshHome)) {
      Warn ("跳过（对应 mirror.mnemon* 开关关闭）：mnemon\{0}" -f $rel)
      Add-SyncNotice -Kind 'skipped' -Path ("mnemon\" + $rel) -Reason 'mirror.mnemon* toggle disabled'
      continue
    }
    $dstFile = Join-Path $mnemonDst $rel
    $dstDir = Split-Path -Parent $dstFile
    if (-not (Test-Path -LiteralPath $dstDir)) { New-Item -ItemType Directory -Path $dstDir -Force | Out-Null }
    # 0.4.57：mnemon JSON 采集前校验。损坏文件不执行 CopyTracked（不入库），
    # 仓库里上一版合法文件因不被覆盖而自然保留；只告警 + 记 notice，不阻断整轮采集。
    if ((Test-MnemonJsonRel $rel) -and (Test-SyncToggle $T 'mnemon.validateJson')) {
      $mnJv = Test-JsonFileParseable $f.FullName
      if (-not $mnJv.Ok) {
        $mnJsonBad++
        $mnJDetail = if ($mnJv.Line -gt 0) { "line $($mnJv.Line) col $($mnJv.Column) pos $($mnJv.Position)" } else { [string]$mnJv.Error }
        Warn ("跳过损坏的记忆 JSON（未采集，仓库保留上一合法版）：mnemon\{0} —— {1}" -f $rel, $mnJDetail)
        Add-SyncNotice -Kind 'invalid-json' -Path ("mnemon\" + $rel) -Reason ("采集前 JSON 校验失败，已跳过不入库：" + $mnJDetail)
        continue
      }
    }
    CopyTracked (Get-LongPathSafe $f.FullName) (Get-LongPathSafe $dstFile) ("mnemon\" + $rel)
    $mnCopied++
  }
  # 镜像：只清理「已开启分区」里本机已不存在的文件；关闭分区的仓库副本一律保留。
  # 0.4.31：删除前留底到 <DshHome>\backups\mnemon-pruned-<stamp>\，统一用 Remove-SyncTrackedWithBackup。
  $pruned = 0
  $mnPruneBackup = Join-Path $DshHome ("backups\mnemon-pruned-{0}" -f (Get-Date -Format 'yyyyMMdd-HHmmss'))
  if (Test-Path -LiteralPath $mnemonDst) {
    foreach ($mf in @(Get-TreeFiles -Root $mnemonDst -Quiet)) {
      $rel = Get-RelPath $mnemonDst $mf.FullName
      if (-not $rel) { continue }
      if (-not (Test-MnemonRelEnabled $T $rel $AppRoot $DshHome)) {
        Warn ("保留仓库文件（对应 mirror.mnemon* 开关关闭，未做镜像删除）：mnemon\{0}" -f $rel)
        Add-SyncNotice -Kind 'skipped' -Path ("mnemon\" + $rel) -Reason 'mirror.mnemon* toggle disabled (repo copy kept)'
        continue
      }
      if (-not (Test-Path -LiteralPath (Join-Path $mnemonSrc $rel))) {
        $bakFile = Join-Path $mnPruneBackup $rel
        [void](Remove-SyncTrackedWithBackup $mf.FullName (Split-Path -Parent $bakFile) ("deleted from repo, backup: " + $bakFile))
        $pruned++
        $changed.Add("mnemon\$rel（删除）") | Out-Null
        Warn "仓库中移除本机已不存在的记忆文件：$rel（备份 $bakFile）"
      }
    }
  }
  Ok ("已抓取记忆数据（mnemon）：复制 {0} 个、镜像删除 {1} 个" -f $mnCopied, $pruned)
  if ($mnJsonBad -gt 0) { Warn ("有 {0} 个损坏的记忆 JSON 未采集（仓库保留上一合法版，详见同步提示）" -f $mnJsonBad) }
} else {
  Warn "本机没有 $mnemonSrc（记忆插件的 -AppRoot 可能不同），跳过记忆数据"
}
} else { Skip-SyncGroup $Scope $RepoRoot 'mnemon' }

# 6.1) 通用插件数据目录（0.4.31）：registry 声明的 dataDir + cordis.patch.yml 里的显式 dataDir
# CopyTrackedTokens 原定义在下方 6.5 段，PowerShell 函数必须先定义再调用；这里提前定义一次
# （下方同名定义幂等，重复定义不会出错），避免「CommandNotFoundException」打断整个 capture。
function CopyTrackedTokens($src, $dst, $label, $roots) {
  # 文本：占位符化（{{APP_ROOT}} / {{DSH_HOME}} / {{WORKSPACE_HOME}}）+ 保留原行尾；二进制：字节保真
  try {
    $ext = [IO.Path]::GetExtension($src).ToLower()
    $bin = $ext -in @('.tgz', '.zip', '.png', '.jpg', '.jpeg', '.gif', '.ico', '.bmp', '.webp', '.exe', '.dll', '.wasm', '.pdf', '.dat', '.woff', '.woff2', '.ttf', '.otf', '.zstd', '.zst', '.pyd', '.msg', '.enc', '.tcl', '.pyi', '.h', '.py', '.lib', '.emf', '.ppm')
    # 0.4.106 单次读取：整文件一次 ReadAllBytes，前 64KB 二进制探测直接复用同一 buffer，
    # 消除「OpenRead 64KB 探测 + ReadAllBytes 整读」的两次磁盘读与临时数组拷贝。
    $bytes = [IO.File]::ReadAllBytes($src)
    if (-not $bin -and (Test-TrackedBinaryMagic $bytes)) { $bin = $true }
    if (-not $bin) {
      # 0.4.105：NUL 或非法 UTF-8 字节序列都判二进制；
      # zstd 等压缩流可能没有 0x00，旧兜底会把每个非法字节写成 EF BF BD。
      $checkLen = [Math]::Min($bytes.Length, 65536)
      if ($checkLen -ge 65536) { $checkLen = $checkLen - 3 }
      if ($checkLen -gt 0) {
        if ([Array]::IndexOf($bytes, [byte]0, 0, $checkLen) -ge 0) { $bin = $true }
        if (-not $bin) {
          try {
            $strictUtf8 = New-Object System.Text.UTF8Encoding -ArgumentList $false, $true
            [void]$strictUtf8.GetString($bytes, 0, $checkLen)
          } catch [System.Text.DecoderFallbackException] { $bin = $true }
        }
      }
    }
    if ($bin) { CopyTrackedBytes $src $dst $label; return }
    $hasBom = ($bytes.Length -ge 3 -and $bytes[0] -eq 0xEF -and $bytes[1] -eq 0xBB -and $bytes[2] -eq 0xBF)
    try {
      $strictUtf8 = New-Object System.Text.UTF8Encoding -ArgumentList $false, $true
      $text = $strictUtf8.GetString($bytes, 0, $bytes.Length)
    } catch [System.Text.DecoderFallbackException] {
      # 超过探测窗口的非法字节也不能文本化：整文件按二进制字节保真。
      CopyTracked $src $dst $label; return
    }
    if ($hasBom -and $text.Length -gt 0 -and $text[0] -eq [char]0xFEFF) { $text = $text.Substring(1) }
    $text = ConvertTo-TokenText $text $roots
    # 0.4.111（P3-3）：只对 URL userinfo 脱敏，保留 JSON 格式/编码/BOM，本机源文件不动
    $text = Remove-UrlUserInfoForRepo $text
    # 0.4.111（P3-4）：.sh 合法 UTF-8 文本仓库副本强制 LF（源文件不动）
    if ($ext -eq '.sh') { $text = $text.Replace("`r`n", "`n") }
    if (Test-Path -LiteralPath $dst) {
      # 0.4.106 日志降噪：无变化文件占推送日志 80%+ 行，逐行 Say 会同步写盘拖慢 capture；
      # 内容一致直接静默 return，有变化仍走 Ok("更新 ...")。
      try { if ((Get-RepoText $dst) -ceq $text) { return } }
      catch [System.Text.DecoderFallbackException] { CopyTrackedBytes $src $dst $label; return }
    }
    [IO.File]::WriteAllText($dst, $text, (New-Object Text.UTF8Encoding($hasBom, $false)))
    $changed.Add($label) | Out-Null
    Ok ("更新 " + $label)
  } catch {
    Warn ('跳过无法读取或写入的文件：' + $label + '（' + $_.Exception.Message + '），下次同步再试')
    Add-SyncNotice -Kind 'skipped' -Path $label -Reason ('文件被占用或无法读取，已跳过（下次同步再试）：' + $_.Exception.Message)
  }
}
$pluginDataDirs = @(Resolve-PluginDataDirs $PluginReg $AppRoot $DshHome $WorkspaceHome)
$cordisPatch = Join-Path $ProfileDir 'cordis.patch.yml'
$knownRoots = @($AppRoot, $DshHome, $WorkspaceHome, $env:USERPROFILE)
foreach ($cd in @(Get-CordisDataDirs $cordisPatch)) {
  $cand = [string]$cd.dataDir
  if ($cand -match '\{\{') {
    $cand = Expand-TokenText $cand (Get-SyncRoots $DshHome $AppRoot $WorkspaceHome)
  }
  $cand = $cand.Replace('/', $BS).TrimEnd('\')
  if (-not (Test-Path -LiteralPath $cand)) { continue }
  if ($pluginDataDirs | Where-Object { $_.src -ieq $cand }) { continue }
  $inside = $false
  foreach ($r in $knownRoots) {
    if ($r -and ($cand -ieq $r -or $cand.StartsWith($r.TrimEnd('\') + '\', [System.StringComparison]::OrdinalIgnoreCase))) { $inside = $true; break }
  }
  if (-not $inside) {
    Warn ('cordis 插件 ' + $cd.id + ' 的 dataDir 不在已知根下，跳过同步：' + $cand)
    Add-SyncNotice -Kind 'skipped' -Path ('plugins\' + $cd.id) -Reason ('dataDir 不在已知根下：' + $cand)
    continue
  }
  $pluginDataDirs += [pscustomobject]@{ id = [string]$cd.id; src = $cand; group = [string]$cd.id }
}
foreach ($pd in $pluginDataDirs) {
  # mnemon 已由上面的专用段处理，这里跳过它，保证现有行为完全不变。
  if ($pd.id -eq 'mnemon') { continue }
  if (-not (Test-SyncGroupEnabled $Scope $pd.group)) { Skip-SyncGroup $Scope $RepoRoot $pd.group; continue }
  $srcRoot = $pd.src
  $dstRoot = Join-Path $RepoRoot $pd.group
  if (-not (Test-Path -LiteralPath $dstRoot)) { New-Item -ItemType Directory -Path $dstRoot -Force | Out-Null }
  $allowed = @{}
  # 0.5.6-test.6（issue #11 根因）：storages 槽里混着 DSH 自己的工作区登记表，整份搬进仓库后
  # apply 会把它当普通文件还原，把「按 ID 合并」的结果整份覆盖掉 —— 于是 B 机登记表与 A 机逐字节相同，
  # 路径还是源机的 G:\DSH-Workspaces，隐藏集合也是源机的。登记表必须只走 workspace-registry.json 合并链路。
  $skipRegistryLike = ([string]$pd.group -ieq 'storages') -and (Test-SyncToggle $T 'pluginData.storagesRegistryExclude')
  foreach ($f in @(Get-TreeFiles -Root $srcRoot -Label ('插件数据 ' + $pd.id))) {
    $rel = Get-RelPath $srcRoot $f.FullName
    if (-not $rel) { continue }
    if ($skipRegistryLike) {
      $topRel = ($rel -split '\\')[0]
      if ($topRel -match '^(?i)(workspace\.json(\..*)?|workspace-archives.*\.json|session_projcache)$') {
        Add-SyncNotice -Kind 'skipped' -Path ($pd.group + '\' + $rel) -Reason 'storages 登记表/缓存类文件不入库（只走 workspace-registry.json 合并）'
        continue
      }
    }
    if (-not (Test-PluginRelEnabled $T $PluginReg $pd.id $rel)) {
      Warn ("跳过（对应插件分区开关关闭）：{0}\{1}" -f $pd.group, $rel)
      Add-SyncNotice -Kind 'skipped' -Path ($pd.group + '\' + $rel) -Reason 'plugin partition toggle disabled'
      continue
    }
    $allowed[$rel] = $true
    $dstFile = Join-Path $dstRoot $rel
    $dstDir = Split-Path -Parent $dstFile
    if (-not (Test-Path -LiteralPath $dstDir)) { New-Item -ItemType Directory -Path $dstDir -Force | Out-Null }
    CopyTrackedTokens (Get-LongPathSafe $f.FullName) (Get-LongPathSafe $dstFile) ($pd.group + '\' + $rel) $pdRoots
  }
  if (Test-SyncToggle $T 'mirror.pluginData') {
    $stamp = Get-Date -Format 'yyyyMMdd-HHmmss'
    $pruneRoot = Join-Path $DshHome ("backups\plugin-data-pruned-{0}\{1}" -f $stamp, $pd.group)
    foreach ($rf in @(Get-TreeFiles -Root $dstRoot -Quiet)) {
      $rel = Get-RelPath $dstRoot $rf.FullName
      if (-not $rel) { continue }
      if ($allowed.ContainsKey($rel)) { continue }
      if (-not (Test-PluginRelEnabled $T $PluginReg $pd.id $rel)) { continue }
      $onDisk = Test-Path -LiteralPath (Join-Path $srcRoot $rel)
      # Test-SyncMirrorAllowed 返回 $true 表示「允许删除」；只有放行才落备份 + 删除。
      if (-not (Test-SyncMirrorAllowed $T 'mirror.pluginData' ([bool]$onDisk))) { continue }
      $bakFile = Join-Path $pruneRoot $rel
      [void](Remove-SyncTrackedWithBackup $rf.FullName (Join-Path $pruneRoot (Split-Path -Parent $rel)) ("deleted from repo, backup: " + $bakFile))
      $changed.Add(($pd.group + '\' + $rel + '（删除）')) | Out-Null
    }
  }
  Ok ('通用插件数据 ' + $pd.id + '：' + $allowed.Count + ' 个文件 → ' + $dstRoot)
}


# 6) 本地源码插件打包
if (Test-SyncGroupEnabled $Scope 'local-plugins') {
if ($PackLocalPlugins) {
  $pkg = Get-Content -LiteralPath (Join-Path $ProfileDir 'package.json') -Raw -Encoding utf8 | ConvertFrom-Json
  foreach ($prop in $pkg.dependencies.PSObject.Properties) {
    if ($prop.Value -notmatch '^link:') { continue }
    $linkPath = $prop.Value.Substring(5) -replace '/', '\'
    if (-not (Test-Path -LiteralPath $linkPath)) { Warn "link 目标不存在，跳过：$linkPath"; continue }
    $dirName = Split-Path -Leaf $linkPath
    if (-not (Test-SyncItemEnabled $Scope 'local-plugins' $dirName)) {
      Skip-SyncItem $Scope $RepoRoot 'local-plugins' $dirName ("local-plugins\" + $dirName + ".zip")
      continue
    }
    $zipPath = Join-Path $RepoRoot "local-plugins\$dirName.zip"
    $tgzPath = Join-Path $RepoRoot "local-plugins\$dirName.tgz"
    if (Test-Path -LiteralPath $tgzPath) { Remove-Item -LiteralPath $tgzPath -Force }
    if (Test-Path -LiteralPath $zipPath) { Remove-Item -LiteralPath $zipPath -Force }
    Compress-Archive -LiteralPath $linkPath -DestinationPath $zipPath -CompressionLevel Optimal -Force
    $changed.Add("local-plugins\$dirName.zip") | Out-Null
    $ver = '?'
    $p = Join-Path $linkPath 'package.json'
    if (Test-Path -LiteralPath $p) { $ver = (Get-Content -LiteralPath $p -Raw -Encoding utf8 | ConvertFrom-Json).version }
    Ok ("已打包 " + $dirName + "（version " + $ver + "，{0:N1} MB）" -f ((Get-Item -LiteralPath $zipPath).Length / 1MB))
    # 打包后强校验：归档内 package.json 必须在 dirName 第一层，其 version 必须与目录名版本号一致；不满足就删掉坏归档，避免同步到本机后解出嵌套旧目录
    try {
      Add-Type -AssemblyName System.IO.Compression.FileSystem -ErrorAction SilentlyContinue
      $z = [IO.Compression.ZipFile]::OpenRead($zipPath)
      $badZip = $false
      try {
        $pe = $z.Entries | Where-Object { $_.FullName -match ('^' + [regex]::Escape($dirName) + '[\\/]package\.json$') } | Select-Object -First 1
        if (-not $pe) {
          Warn ("打包校验失败：归档里缺 " + $dirName + " 顶层 package.json（可能多套了一层旧目录），删除坏归档")
          $badZip = $true
        } else {
          $sr = New-Object IO.StreamReader($pe.Open())
          try { $iv = [string](($sr.ReadToEnd()) | ConvertFrom-Json).version } finally { $sr.Dispose() }
          if ($dirName -match '([0-9]+\.[0-9]+\.[0-9]+)$' -and $iv -ne $Matches[1]) {
            Warn ("打包校验失败：目录名版本(" + $Matches[1] + ") 与归档内 version(" + $iv + ") 不一致，删除坏归档")
            $badZip = $true
          } else {
            Ok ("打包校验通过：" + $dirName + "（version " + $iv + "，顶层目录名一致）")
          }
        }
      } finally { try { $z.Dispose() } catch {} }
      if ($badZip) { Remove-Item -LiteralPath $zipPath -Force -ErrorAction SilentlyContinue }
    } catch { Warn ("无法校验归档结构：" + $_.Exception.Message + "，请人工核对 zip 内顶层目录名") }
  }
}

} else { Skip-SyncGroup $Scope $RepoRoot 'local-plugins' }

# 6.5) 插件数据（0.3.51 起）：<DshHome> 一级目录里各插件自己的配置/数据
#     规则（排除名单、单文件上限）来自 <DshHome>\config-sync-extra.json，可在面板里改。
#     已经被「插件设置与工作流」「记忆数据」覆盖的文件不重复收，避免仓库里出现两份。
function CopyTrackedTokens($src, $dst, $label, $roots) {
  # 文本：占位符化（{{APP_ROOT}} / {{DSH_HOME}} / {{WORKSPACE_HOME}}）+ 保留原行尾；二进制：字节保真
  try {
    $ext = [IO.Path]::GetExtension($src).ToLower()
    $bin = $ext -in @('.tgz', '.zip', '.png', '.jpg', '.jpeg', '.gif', '.ico', '.bmp', '.webp', '.exe', '.dll', '.wasm', '.pdf', '.dat', '.woff', '.woff2', '.ttf', '.otf', '.zstd', '.zst', '.pyd', '.msg', '.enc', '.tcl', '.pyi', '.h', '.py', '.lib', '.emf', '.ppm')
    # 0.4.106 单次读取：整文件一次 ReadAllBytes，前 64KB 二进制探测直接复用同一 buffer，
    # 消除「OpenRead 64KB 探测 + ReadAllBytes 整读」的两次磁盘读与临时数组拷贝。
    $bytes = [IO.File]::ReadAllBytes($src)
    if (-not $bin -and (Test-TrackedBinaryMagic $bytes)) { $bin = $true }
    if (-not $bin) {
      # 0.4.105：NUL 或非法 UTF-8 字节序列都判二进制；
      # zstd 等压缩流可能没有 0x00，旧兜底会把每个非法字节写成 EF BF BD。
      $checkLen = [Math]::Min($bytes.Length, 65536)
      if ($checkLen -ge 65536) { $checkLen = $checkLen - 3 }
      if ($checkLen -gt 0) {
        if ([Array]::IndexOf($bytes, [byte]0, 0, $checkLen) -ge 0) { $bin = $true }
        if (-not $bin) {
          try {
            $strictUtf8 = New-Object System.Text.UTF8Encoding -ArgumentList $false, $true
            [void]$strictUtf8.GetString($bytes, 0, $checkLen)
          } catch [System.Text.DecoderFallbackException] { $bin = $true }
        }
      }
    }
    if ($bin) { CopyTrackedBytes $src $dst $label; return }
    $hasBom = ($bytes.Length -ge 3 -and $bytes[0] -eq 0xEF -and $bytes[1] -eq 0xBB -and $bytes[2] -eq 0xBF)
    try {
      $strictUtf8 = New-Object System.Text.UTF8Encoding -ArgumentList $false, $true
      $text = $strictUtf8.GetString($bytes, 0, $bytes.Length)
    } catch [System.Text.DecoderFallbackException] {
      # 超过探测窗口的非法字节也不能文本化：整文件按二进制字节保真。
      CopyTracked $src $dst $label; return
    }
    if ($hasBom -and $text.Length -gt 0 -and $text[0] -eq [char]0xFEFF) { $text = $text.Substring(1) }
    $text = ConvertTo-TokenText $text $roots
    if (Test-Path -LiteralPath $dst) {
      # 0.4.106 日志降噪：无变化文件占推送日志 80%+ 行，逐行 Say 会同步写盘拖慢 capture；
      # 内容一致直接静默 return，有变化仍走 Ok("更新 ...")。
      try { if ((Get-RepoText $dst) -ceq $text) { return } }
      catch [System.Text.DecoderFallbackException] { CopyTrackedBytes $src $dst $label; return }
    }
    [IO.File]::WriteAllText($dst, $text, (New-Object Text.UTF8Encoding($hasBom, $false)))
    $changed.Add($label) | Out-Null
    Ok ("更新 " + $label)
  } catch {
    Warn ('跳过无法读取或写入的文件：' + $label + '（' + $_.Exception.Message + '），下次同步再试')
    Add-SyncNotice -Kind 'skipped' -Path $label -Reason ('文件被占用或无法读取，已跳过（下次同步再试）：' + $_.Exception.Message)
  }
}

$ExtraCfg = Get-SyncExtraConfig $DshHome

if (-not (Test-SyncGroupEnabled $Scope 'plugin-data') -or $ExtraCfg.pluginData.enabled -eq $false) {
  if (Test-SyncGroupEnabled $Scope 'plugin-data') { Warn '插件数据：已在 config-sync-extra.json 里关闭（pluginData.enabled=false），跳过' }
  else { Skip-SyncGroup $Scope $RepoRoot 'plugin-data' }
} else {
  $pdRoots = Get-SyncRoots $DshHome $AppRoot $WorkspaceHome
  $pdDst = Join-Path $RepoRoot 'plugin-data'
  if (-not (Test-Path -LiteralPath $pdDst)) { New-Item -ItemType Directory -Path $pdDst -Force | Out-Null }
  Reset-SyncExtraSecretSkips
  Reset-SyncPluginDataTruncated
  $pdMirror = Test-SyncToggle $T 'mirror.pluginData'
  $pdSlots = New-Object System.Collections.ArrayList
  foreach ($slot in (Get-PluginDataSlots $DshHome $ExtraCfg)) {
    if (-not (Test-SyncItemEnabled $Scope 'plugin-data' $slot.id)) {
      Skip-SyncItem $Scope $RepoRoot 'plugin-data' $slot.id ('plugin-data\' + $slot.id)
      continue
    }
    $slotDst = Join-Path $pdDst $slot.id
    # 0.4.46 快路径：指纹基于「本机源目录」计算（autoRelease 删掉仓库逐文件副本后源目录仍在）。
    # 指纹未变 → 整槽跳过逐文件枚举/拷贝/占位符化，避免写回再删的空转。
    $bundleState = Test-BundleSlotCaptured $RepoRoot $slot.id $slot.src $DshHome $T 'plugin-data'
    # 0.4.108：除指纹外还须 codecVersion 一致，旧编解码时代的损坏 bundle 必须重抓重建。
    if ($bundleState.IsBundle -and -not $bundleState.Changed -and ($bundleState.CodecVersion -eq $script:BundleCodecVersion)) {
      Say ('  插件数据「{0}」走 bundle 包（指纹未变，{1} 个文件跳过逐文件同步）' -f $slot.id, $bundleState.Packages.Count)
      [void]$pdSlots.Add([ordered]@{
        id    = $slot.id
        src   = (ConvertTo-TokenText $slot.src $pdRoots)
        files = $bundleState.Files
        bytes = [int64]$bundleState.Bytes
      })
      continue
    }
    $files = @(Get-PluginDataFiles $slot.src $ExtraCfg '' $T $slot.id)
    # 0.5.6-test.6（issue #11 根因）：storages 槽里混着 DSH 自己的工作区登记表与投影缓存，
    # 整份搬进仓库后 apply 会把它当普通文件还原，把「按 ID 合并」的结果整份覆盖掉
    # （B 机登记表曾与 A 机逐字节相同、路径还是源机的、隐藏集合也是源机的）。
    # 登记表只走 workspace/workspace-registry.json 的合并链路，这里一律不入库。
    if (([string]$slot.id -ieq 'storages') -and (Test-SyncToggle $T 'pluginData.storagesRegistryExclude')) {
      $nBeforeReg = $files.Count
      $files = @($files | Where-Object { -not ((([string]$_.rel -split '\\')[0]) -match '^(?i)(workspace\.json(\..*)?|workspace-archives.*\.json|session_projcache)$') })
      $nDroppedReg = $nBeforeReg - $files.Count
      if ($nDroppedReg -gt 0) {
        Say ('  -  storages：跳过 {0} 个登记表/缓存类文件（不入库，只走 workspace-registry.json 合并）' -f $nDroppedReg)
        Add-SyncNotice -Kind 'skipped' -Path 'plugin-data\storages' -Reason ('登记表/缓存类文件不入库 ' + $nDroppedReg + ' 个（pluginData.storagesRegistryExclude）')
      }
    }
    $bytes = 0
    foreach ($f in $files) { $bytes += $f.size }
    $truncated = Get-SyncPluginDataTruncated $slot.id
    if ($truncated -and (Test-SyncToggle $T 'limits.truncationNotice')) {
      # 0.4.27 静默截断：到 4000 条/8 层就直接 return，用户以为同步全了
      $limN = Get-SyncToggleNum $T 'limits.pluginDataMaxFiles'
      $limD = Get-SyncToggleNum $T 'limits.pluginDataMaxDepth'
      Warn ('插件数据 ' + $slot.id + '：文件数已达上限（' + $limN + ' 条 / ' + $limD + ' 层），超出的文件本次未入库')
      Add-SyncNotice -Kind 'skipped' -Path ('plugin-data\' + $slot.id) -Bytes 0 -Reason ('枚举触发上限（' + $limN + ' 条 / ' + $limD + ' 层），超出部分未进仓库；可调高 limits.pluginDataMaxFiles / limits.pluginDataMaxDepth')
    }
    if ($files.Count -eq 0) {
      # 本机这个插件目录里没有符合规则的文件（全是大文件/缓存/密钥）
      # 0.4.27：无条件删掉仓库里的槽 —— 规则一改（比如把某类文件加进 exclude）云端唯一副本就没了
      # 0.4.28：只有显式打开 mirror.pluginData 才删
      if ($pdMirror -and (Test-Path -LiteralPath $slotDst)) {
        $pruneRoot = Join-Path $DshHome ("backups\plugin-data-pruned-{0}\{1}" -f (Get-Date -Format 'yyyyMMdd-HHmmss'), $slot.id)
        [void](Remove-SyncTrackedWithBackup $slotDst $pruneRoot ('plugin-data slot deleted: ' + $slot.id))
        $changed.Add('plugin-data\' + $slot.id + '（删除）') | Out-Null
      }
      Say ('  -  ' + $slot.id + '（无可同步文件，跳过）')
      continue
    }
    $allowed = @{}
    foreach ($f in $files) {
      $allowed[$f.rel] = $true
      $dstFile = Join-Path $slotDst $f.rel
      $dstDir = Split-Path -Parent $dstFile
      if (-not (Test-Path -LiteralPath $dstDir)) { New-Item -ItemType Directory -Path $dstDir -Force | Out-Null }
      CopyTrackedTokens $f.full $dstFile ('plugin-data\' + $slot.id + '\' + $f.rel) $pdRoots
    }
    # 镜像：本机已不存在的文件从仓库删掉
    # 关键区分：源文件仍在磁盘上、只是被 exclude/体积/凭据嗅探挡掉 → 属于「被规则挡掉」，不是删除；
    # 这种文件仓库里的副本可能是唯一一份，默认（mirror.respectRules）一律保留。
    if ($pdMirror -and (Test-Path -LiteralPath $slotDst)) {
      $pdPruneRoot = Join-Path $DshHome ("backups\plugin-data-pruned-{0}\{1}" -f (Get-Date -Format 'yyyyMMdd-HHmmss'), $slot.id)
      foreach ($rf in @(Get-TreeFiles -Root $slotDst -Quiet)) {
        $rel = Get-RelPath $slotDst $rf.FullName
        if (-not $rel) { continue }
        if ($allowed.ContainsKey($rel)) { continue }
        $onDisk = Test-Path -LiteralPath (Join-Path $slot.src $rel)
        if (-not (Test-SyncMirrorAllowed $T 'mirror.pluginData' ([bool]$onDisk))) { continue }
        $bakFile = Join-Path $pdPruneRoot $rel
        [void](Remove-SyncTrackedWithBackup $rf.FullName (Join-Path $pdPruneRoot (Split-Path -Parent $rel)) ('plugin-data deleted from repo, backup: ' + $bakFile))
        $changed.Add('plugin-data\' + $slot.id + '\' + $rel + '（删除）') | Out-Null
        Warn ('仓库中移除本机已不存在的文件：' + $slot.id + '\' + $rel)
      }
    }
    # 0.4.46: 静态大目录分包 —— 复用上面快路径算好的 $bundleState（指纹源=本机源目录），
    # 打包源=仓库侧归一化目录（含过滤 + 占位符化结果，语义与逐文件同步一致）。
    $bundleKey = 'plugin-data:' + $slot.id
    $bundleFirst = (Test-BundleEnabled $T) -and (-not $bundleState.IsBundle) -and (Test-BundleCandidatePath $slotDst $T $bundleKey)
    if ($bundleFirst -or ($bundleState.IsBundle -and $bundleState.Changed)) {
      # 指纹源=本机源目录（与快路径同口径），打包源=仓库侧归一化目录
      $bm = Sync-BundleSlot $RepoRoot $slot.id $slotDst $DshHome $T 'active' '' 'plugin-data' $slot.src
      if ($bm) {
        Say ('  已打包插件数据「{0}」：{1} 个包 / {2} 个文件（缓存命中 {3}）' -f $slot.id, (@($bm.Packages).Count), ($bm.ReusedFiles + $bm.ChangedFiles), $bm.ReusedFiles)
        $changed.Add(('workspace/bundles/{0}（plugin-data bundle，{1} 个）' -f $bundleKey, @($bm.Packages).Count)) | Out-Null
        if (Test-SyncToggle $T 'bundle.autoRelease') {
          $gone = Set-BundleSlotActive $RepoRoot $slot.id '' 'plugin-data' $slotDst
          if ($gone) { Warn ('已按 bundle.autoRelease 删除插件数据「{0}」的逐文件副本（可从上一 commit 回退）' -f $slot.id) }
        }
      }
    }
    $slotEntry = [ordered]@{
      id    = $slot.id
      src   = (ConvertTo-TokenText $slot.src $pdRoots)
      files = $files.Count
      bytes = [int64]$bytes
    }
    if ($truncated) { $slotEntry['truncated'] = $true }
    [void]$pdSlots.Add($slotEntry)
    Ok ('插件数据 ' + $slot.id + '：' + $files.Count + ' 个文件，' + ('{0:N0}' -f ($bytes / 1KB)) + ' KB' + $(if ($truncated) { '（已达枚举上限，有文件未入库）' } else { '' }))
  }
  # manifest 不写时间戳：写了会让每次抓取都产生"有改动"，白白多一个提交
  $pdManifest = [ordered]@{ version = 1; slots = @($pdSlots) }
  $pdManifestPath = Join-Path $pdDst 'manifest.json'
  $pdManifestText = ($pdManifest | ConvertTo-Json -Depth 6)
  if (Test-Path -LiteralPath $pdManifestPath) {
    if ((Get-RepoText $pdManifestPath) -ceq $pdManifestText) { Say '  =  plugin-data\manifest.json（无变化）' }
    else { [IO.File]::WriteAllText($pdManifestPath, $pdManifestText, (New-Object Text.UTF8Encoding($false))); $changed.Add('plugin-data\manifest.json') | Out-Null; Ok '更新 plugin-data\manifest.json' }
  } else {
    [IO.File]::WriteAllText($pdManifestPath, $pdManifestText, (New-Object Text.UTF8Encoding($false))); $changed.Add('plugin-data\manifest.json') | Out-Null; Ok '新增 plugin-data\manifest.json'
  }
  Ok ('插件数据：本轮 ' + $pdSlots.Count + ' 个槽参与同步')
  $secretSkips = @(Get-SyncExtraSecretSkips)
  if ($secretSkips.Count -gt 0) {
    # 名字看不出、内容里带 accessToken / apiKey / password 的文件：不进仓库，只提示
    $head = ($secretSkips | Select-Object -First 6) -join '、'
    Warn ('插件数据：' + $secretSkips.Count + ' 个文件内容含凭据（accessToken / apiKey / password 等），已跳过不进仓库：' + $head + $(if ($secretSkips.Count -gt 6) { ' …' } else { '' }))
  }
}

# 6.5) 0.5.6-test.6：写「落点清单」sync-manifest.json
#   跨机落地位置的唯一权威：每项写明 target（占位符）与类型，apply 只按它展开成本机路径，
#   绝不拿数据里存着的源机绝对路径当落点（cordis 的 dataDir、plugin-data 里的登记表都是这么出事的）。
try {
  $mfRoots = Get-SyncRoots $DshHome $AppRoot $WorkspaceHome
  $mfSlots = New-Object System.Collections.ArrayList
  # 工作区槽：直接读本轮刚写好的仓库登记表（占位符化后的 path 就是权威落点）
  $mfWsRegPath = Join-Path $RepoRoot 'workspace\workspace-registry.json'
  if (Test-Path -LiteralPath $mfWsRegPath) {
    $mfWsReg = $null
    try { $mfWsReg = Get-Content -LiteralPath $mfWsRegPath -Raw -Encoding utf8 | ConvertFrom-Json } catch { $mfWsReg = $null }
    if ($mfWsReg -and $mfWsReg.workspaces) {
      foreach ($wM in @($mfWsReg.workspaces)) {
        if (-not $wM -or -not $wM.slot) { continue }
        $tM = [string]$wM.path
        $portM = [bool]($tM -and -not ($tM -match '^[A-Za-z]:'))
        [void]$mfSlots.Add([ordered]@{
            id = 'workspace/' + [string]$wM.slot; type = 'workspace'; title = [string]$wM.title
            target = $(if ($portM) { $tM } else { $null })
            sourcePath = $(if ($portM) { $null } else { $tM })
            portable = $portM
          })
      }
    }
  }
  # 记忆目录：本机实际位置 → 占位符；落在已知根外就记 sourcePath 并回退到内置默认（不是不可移植）
  $mnM = Get-MnemonDataDirInfo $AppRoot $DshHome $ProfileName
  $mnSrcM = [string]$mnM.Path
  $mnTokM = [string](ConvertTo-TokenPath $mnSrcM $mfRoots)
  $mnPortableM = -not ($mnTokM -match '^[A-Za-z]:')
  [void]$mfSlots.Add([ordered]@{
      id = 'mnemon'; type = 'tree'
      target = $(if ($mnPortableM) { $mnTokM } else { '{{WORKSPACE_HOME}}/mnemon' })
      sourcePath = $(if ($mnPortableM) { $null } else { $mnTokM })
      portable = $true
      sourcePortable = [bool]$mnPortableM
    })
  # 插件数据槽（用本轮真正参与同步的 $pdSlots，src 已经是占位符）
  if ($pdSlots) {
    foreach ($psM in @($pdSlots)) {
      $tokP = [string]$psM.src
      $portableP = -not ($tokP -match '^[A-Za-z]:')
      $exclP = @()
      if ([string]$psM.id -ieq 'storages') { $exclP = @('workspace.json', 'workspace.json.*', 'workspace-archives*.json', 'session_projcache') }
      [void]$mfSlots.Add([ordered]@{
          id = 'plugin-data/' + [string]$psM.id; type = 'plugin-data'; group = [string]$psM.id
          target = $(if ($portableP) { $tokP } else { $null })
          sourcePath = $(if ($portableP) { $null } else { $tokP })
          portable = $portableP; exclude = @($exclP)
        })
    }
  }
  # 固定结构槽
  foreach ($fx in @(
      @{ id = 'registry'; target = '{{DSH_HOME}}/storages/workspace.json'; type = 'registry' },
      @{ id = 'skills'; target = '{{DSH_HOME}}/skills'; type = 'tree' },
      @{ id = 'profile'; target = '{{DSH_HOME}}/profiles'; type = 'tree' },
      @{ id = 'conversations'; target = '{{DSH_HOME}}/sessions'; type = 'conversations' },
      @{ id = 'mcp-connectors'; target = '{{DSH_HOME}}/mcp_connector.json'; type = 'file' },
      @{ id = 'attachments'; target = '{{DSH_HOME}}/attachments'; type = 'tree' }
    )) { [void]$mfSlots.Add([ordered]@{ id = $fx.id; type = $fx.type; target = $fx.target; sourcePath = $null; portable = $true; exclude = @() }) }

  $mfVersion = '?'
  try { $mfVersion = [string](Get-Content -LiteralPath (Join-Path $PSScriptRoot '..\version.json') -Raw -Encoding utf8 | ConvertFrom-Json).version } catch { }
  $mfObj = [ordered]@{
    version       = 1
    plugin        = 'dsh-config-sync-plugin'
    pluginVersion = $mfVersion
    generatedAt   = (Get-Date).ToString('o')
    sourceRoots   = [ordered]@{
      appRoot = [string]$AppRoot; dshHome = [string]$DshHome
      workspaceHome = [string]$WorkspaceHome; userHome = [string]$env:USERPROFILE
    }
    slots         = @($mfSlots)
  }
  $mfText = (($mfObj | ConvertTo-Json -Depth 10) -replace "`r`n", "`n") + "`n"
  $mfPath = Join-Path $RepoRoot 'sync-manifest.json'
  $mfOld = $null
  if (Test-Path -LiteralPath $mfPath) { $mfOld = [IO.File]::ReadAllText($mfPath) -replace "`r`n", "`n" }
  if ($mfOld -cne $mfText) {
    [IO.File]::WriteAllText($mfPath, $mfText, (New-Object Text.UTF8Encoding($false)))
    $changed.Add('sync-manifest.json') | Out-Null
    Ok ('落点清单已更新：sync-manifest.json（{0} 项槽）' -f @($mfSlots).Count)
  } else {
    Say ('  =  sync-manifest.json（{0} 项槽，无变化）' -f @($mfSlots).Count)
  }
  $nNoPortable = @($mfSlots | Where-Object { $_.portable -eq $false }).Count
  if ($nNoPortable -gt 0) { Warn ('落点清单里有 {0} 项不可移植（落在已知根之外），拉取端会拒绝落地' -f $nNoPortable) }
} catch {
  Warn ('写落点清单失败（不影响本轮抓取）：' + $_.Exception.Message)
}

# 6.6) 额外路径（0.3.51 起）：用户在面板里自己填的文件/目录
if (-not (Test-SyncGroupEnabled $Scope 'extra') -or $ExtraCfg.extra.enabled -eq $false) {
  if (Test-SyncGroupEnabled $Scope 'extra') { Warn '额外路径：已在 config-sync-extra.json 里关闭（extra.enabled=false），跳过' }
  else { Skip-SyncGroup $Scope $RepoRoot 'extra' }
} elseif (@($ExtraCfg.extra.paths).Count -eq 0) {
  Say '  -  额外路径：没有登记任何路径（面板「额外路径」卡里可以加）'
} else {
  $exRoots = Get-SyncRoots $DshHome $AppRoot $WorkspaceHome
  $exDst = Join-Path $RepoRoot 'extra'
  if (-not (Test-Path -LiteralPath $exDst)) { New-Item -ItemType Directory -Path $exDst -Force | Out-Null }
  $exItems = New-Object System.Collections.ArrayList
  foreach ($p in @($ExtraCfg.extra.paths)) {
    $srcPath = [string]$p.src
    if (-not (Test-Path -LiteralPath $srcPath)) { Warn ('额外路径本机不存在，跳过：' + $srcPath); continue }
    $srcTok = ConvertTo-TokenText $srcPath $exRoots
    if (-not $srcTok.Contains('{{')) {
      # 不在 .dsh / 客户端目录 / 工作区根之下：换台机器 apply 会按同一个绝对路径铺，路径不存在就只能跳过
      Warn ('额外路径不在已知根下（换机可能对不上）：' + $srcPath)
    }
    if (-not (Test-SyncItemEnabled $Scope 'extra' $p.id)) { Skip-SyncItem $Scope $RepoRoot 'extra' $p.id ('extra\' + $p.id); continue }
    $isDir = (Get-Item -LiteralPath $srcPath -Force).PSIsContainer
    $itemDst = Join-Path $exDst $p.id
    $exKey = 'extra:' + $p.id
    $nFiles = 0; $nBytes = 0
    if ($isDir) {
      # 0.4.46 快路径：指纹基于本机源目录，未变则整槽跳过逐文件同步（autoRelease 后不写回再删）
      $exBundleState = Test-BundleSlotCaptured $RepoRoot $p.id $srcPath $DshHome $T 'extra'
      if ($exBundleState.IsBundle -and -not $exBundleState.Changed) {
        Say ('  额外路径「{0}」走 bundle 包（指纹未变，{1} 个文件跳过逐文件同步）' -f $p.id, $exBundleState.Packages.Count)
        [void]$exItems.Add([ordered]@{
          id    = $p.id
          label = $p.label
          src   = (ConvertTo-TokenText $srcPath $exRoots)
          kind  = 'dir'
          files = $exBundleState.Files
          bytes = [int64]$exBundleState.Bytes
        })
        continue
      }
      if ((Test-Path -LiteralPath $itemDst) -and -not (Get-Item -LiteralPath $itemDst -Force).PSIsContainer) { Remove-Item -LiteralPath $itemDst -Force }
      if (-not (Test-Path -LiteralPath $itemDst)) { New-Item -ItemType Directory -Path $itemDst -Force | Out-Null }
      $files = @(Get-PluginDataFiles $srcPath $ExtraCfg '' $T $p.id)
      $exTrunc = Get-SyncPluginDataTruncated $p.id
      $exAllowed = @{}
      foreach ($f in $files) {
        $exAllowed[$f.rel] = $true
        $dstFile = Join-Path $itemDst $f.rel
        $dstDir = Split-Path -Parent $dstFile
        if (-not (Test-Path -LiteralPath $dstDir)) { New-Item -ItemType Directory -Path $dstDir -Force | Out-Null }
        CopyTrackedTokens $f.full $dstFile ('extra\' + $p.id + '\' + $f.rel) $exRoots
        $nFiles++; $nBytes += $f.size
      }
      if ($exTrunc -and (Test-SyncToggle $T 'limits.truncationNotice')) {
        $limN = Get-SyncToggleNum $T 'limits.pluginDataMaxFiles'
        $limD = Get-SyncToggleNum $T 'limits.pluginDataMaxDepth'
        Warn ('额外路径 ' + $p.id + '：文件数已达上限（' + $limN + ' 条 / ' + $limD + ' 层），超出的文件本次未入库')
        Add-SyncNotice -Kind 'skipped' -Path ('extra\' + $p.id) -Reason ('枚举触发上限（' + $limN + ' 条 / ' + $limD + ' 层），超出部分未进仓库')
      }
      if ((Test-SyncToggle $T 'mirror.extra') -and (Test-Path -LiteralPath $itemDst)) {
        $exPruneRoot = Join-Path $DshHome ("backups\extra-pruned-{0}\{1}" -f (Get-Date -Format 'yyyyMMdd-HHmmss'), $p.id)
        foreach ($rf in @(Get-TreeFiles -Root $itemDst -Quiet)) {
          $rel = Get-RelPath $itemDst $rf.FullName
          if (-not $rel) { continue }
          if ($exAllowed.ContainsKey($rel)) { continue }
          # 源文件还在、只是被规则挡掉 → 仓库副本保留（默认 mirror.respectRules）
          $onDisk = Test-Path -LiteralPath (Join-Path $srcPath $rel)
          if (-not (Test-SyncMirrorAllowed $T 'mirror.extra' ([bool]$onDisk))) { continue }
          $bakFile = Join-Path $exPruneRoot $rel
          [void](Remove-SyncTrackedWithBackup $rf.FullName (Join-Path $exPruneRoot (Split-Path -Parent $rel)) ('extra deleted from repo, backup: ' + $bakFile))
          $changed.Add('extra\' + $p.id + '\' + $rel + '（删除）') | Out-Null
        }
      }
      # 0.4.46: 额外路径目录同样走分包 —— 指纹源=本机源目录，打包源=仓库侧归一化目录
      $exBundleFirst = (Test-BundleEnabled $T) -and (-not $exBundleState.IsBundle) -and (Test-BundleCandidatePath $itemDst $T $exKey)
      if ($exBundleFirst -or ($exBundleState.IsBundle -and $exBundleState.Changed)) {
        $bm = Sync-BundleSlot $RepoRoot $p.id $itemDst $DshHome $T 'active' '' 'extra' $srcPath
        if ($bm) {
          Say ('  已打包额外路径「{0}」：{1} 个包 / {2} 个文件（缓存命中 {3}）' -f $p.id, (@($bm.Packages).Count), ($bm.ReusedFiles + $bm.ChangedFiles), $bm.ReusedFiles)
          $changed.Add(('workspace/bundles/{0}（extra bundle，{1} 个）' -f $exKey, @($bm.Packages).Count)) | Out-Null
          if (Test-SyncToggle $T 'bundle.autoRelease') {
            $gone = Set-BundleSlotActive $RepoRoot $p.id '' 'extra' $itemDst
            if ($gone) { Warn ('已按 bundle.autoRelease 删除额外路径「{0}」的逐文件副本（可从上一 commit 回退）' -f $p.id) }
          }
        }
      }
      Ok ('额外路径 ' + $p.id + '：目录，' + $nFiles + ' 个文件' + $(if ($exTrunc) { '（已达枚举上限）' } else { '' }))
    } else {
      $itemDst = Join-Path $exDst ($p.id + ([IO.Path]::GetExtension([string]$srcPath)))
      if ((Test-Path -LiteralPath $itemDst) -and (Get-Item -LiteralPath $itemDst -Force).PSIsContainer) { Remove-Item -LiteralPath $itemDst -Recurse -Force }
      if (Test-SyncExtraSecret $srcPath) {
        # 你自己加进来的路径：尊重设置照抓，但提醒一句（进仓库就等于进了远端历史）
        Warn ('额外路径 ' + $p.id + '：文件内容含凭据（accessToken / apiKey / password 等），建议别同步；本次仍按你的设置抓取')
      }
      CopyTrackedTokens $srcPath $itemDst ('extra\' + (Split-Path -Leaf $itemDst)) $exRoots
      $nFiles = 1; $nBytes = (Get-Item -LiteralPath $srcPath).Length
      Ok ('额外路径 ' + $p.id + '：单个文件 ' + (Split-Path -Leaf $srcPath))
    }
    [void]$exItems.Add([ordered]@{
      id    = $p.id
      label = $p.label
      src   = (ConvertTo-TokenText $srcPath $exRoots)
      kind  = $(if ($isDir) { 'dir' } else { 'file' })
      files = $nFiles
      bytes = [int64]$nBytes
    })
  }
  $exManifestPath = Join-Path $exDst 'manifest.json'
  $exManifestText = ([ordered]@{ version = 1; items = @($exItems) } | ConvertTo-Json -Depth 6)
  if (Test-Path -LiteralPath $exManifestPath) {
    if ((Get-RepoText $exManifestPath) -cne $exManifestText) {
      [IO.File]::WriteAllText($exManifestPath, $exManifestText, (New-Object Text.UTF8Encoding($false)))
      $changed.Add('extra\manifest.json') | Out-Null; Ok '更新 extra\manifest.json'
    } else { Say '  =  extra\manifest.json（无变化）' }
  } else {
    [IO.File]::WriteAllText($exManifestPath, $exManifestText, (New-Object Text.UTF8Encoding($false)))
    $changed.Add('extra\manifest.json') | Out-Null; Ok '新增 extra\manifest.json'
  }
}


# 7) 工作区 + 会话同步（默认全量；放在最后，前面的配置都抓完再抓资料）
if (-not $SkipWorkspace) {
  if (Test-SyncGroupEnabled $Scope 'workspace') { Sync-WorkspaceCapture }
  else { Skip-SyncGroup $Scope $RepoRoot 'workspace' }
  if (Test-SyncGroupEnabled $Scope 'conversations') { Sync-ConversationCapture }
  else { Skip-SyncGroup $Scope $RepoRoot 'conversations' }
} else {
  Warn "已指定 -SkipWorkspace，跳过全部工作区与会话同步"
}

Say ""
if ($changed.Count -eq 0) {
  Ok "本机配置与仓库一致，无需提交"
} else {
  Say "本次有 $($changed.Count) 处变更："
  $changed | ForEach-Object { Say "  - $_" }
  Say ""
  Say "接着执行（二选一）："
  Say "  powershell -File .\sync.ps1 push     # 抓取 + 提交 + 推送，一条命令"
  Say "  或手动：git add -A ; git commit -m `"sync from <机器名>`" ; git push"
  Say "另一台机器：powershell -File .\sync.ps1 pull"
}

# 7) 根外绝对路径体检（0.3.36 起）
#    仓库里的配置本该只剩占位符；如果还留着「不属于任何已确认根」的绝对路径，
#    换台机器 pull 下来就是一条死路径（比如 F:\workspace）。这里扫一遍记成清单，
#    面板「本机路径」卡会把它列出来 —— 不拦提交，只让人看见。

# 0.4.28（issue #3）：把本轮因「路径过长 / 枚举失败」跳过的目录写成 skipped notice，
# 面板与退出小结里能看见，而不是让它们静默地没同步。放在最后：所有枚举都跑完了。
Write-SyncLongPathSkips $DshHome '抓取'
# 0.4.111（P1-3）：push 结束处汇总 Defender 未入库文件并给出排除项引导
if ($script:DefenderCaptureSkipped.Count -gt 0) {
  Warn ('本次抓取共 {0} 个文件因 Windows Defender 拦截未入库；请在 Windows 安全中心 → 病毒和威胁防护 → 排除项 添加工作区目录与配置同步仓库目录后重跑 capture。' -f $script:DefenderCaptureSkipped.Count)
  foreach ($ds in @($script:DefenderCaptureSkipped | Select-Object -First 10)) { Warn ('  - ' + $ds.Path) }
  if ($script:DefenderCaptureSkipped.Count -gt 10) { Warn ('  … 其余 ' + ($script:DefenderCaptureSkipped.Count - 10) + ' 项见同步提示') }
}

# 0.4.106 阻断式一致性门禁 A：commit/push 之前核对本机↔仓库数据完整性。
# 任何坏档、跳号、清单损坏、bundle 缺失/SHA 不符、护栏未启用都直接 Die，阻止带病推送。
if (-not $SkipWorkspace) {
  $gate = Invoke-ConsistencyGate -Mode capture -RepoRoot $RepoRoot -AppRoot $AppRoot -ScriptRoot $PSScriptRoot -Guard $script:LastSessionLogGuard
  if ($gate.Skipped) {
    Warn ("阻断式一致性门禁跳过（{0}）" -f $gate.Reason)
  } elseif (-not $gate.Ok) {
    Die ("阻断式一致性门禁未通过，已停止（未提交/未推送）：{0}；报告：{1}" -f $gate.Reason, $gate.ReportPath)
  } else {
    Ok ("阻断式一致性门禁通过：会话日志/清单/bundle 完整，报告 {0}" -f $gate.ReportPath)
  }
}

exit 0
