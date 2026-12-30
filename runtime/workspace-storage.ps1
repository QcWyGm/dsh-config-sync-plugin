<#
DSH 配置同步 —— 工作区存储（面板「工作区存储」卡的后端）

只做三件事，全部可从面板点出来，不需要手工改文件：
  inspect     体检：数据根、记忆目录、每个工作区的落点与风险标签
  migrate     把指定工作区搬到数据根（复制 → 校验 → 改登记表 → 原位置留链接，绝不删源）
  setpolicy   默认工作区策略：keep（保留本机）| unify（统一到数据根）
  setcompat   高级兼容开关（roots.json 的 compat 段）

输出统一是**一行 JSON**（stdout），由 index.js 解析；人类可读的进度写在 stderr。
#>
param(
  [string]$Action = 'inspect',
  [string]$DshHome = $(Join-Path $env:USERPROFILE '.dsh'),
  [string]$ProfileName = 'desktop',
  [string]$AppRoot = '',
  [string]$Ids = '',
  [string]$DataRoot = '',
  [string]$Policy = '',
  [string]$Compat = '',
  [switch]$KeepLink,
  [switch]$MoveDefault
)

$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'dsh-sync-common.ps1')

function Write-Result($obj) {
  $json = ($obj | ConvertTo-Json -Depth 12 -Compress)
  [Console]::Out.Write($json)
}
function Write-Note([string]$m) { [Console]::Error.WriteLine($m) }

$resolved = Resolve-DshAppRoot $AppRoot
if ($resolved) { $AppRoot = $resolved }

try {
  if ($Action -eq 'inspect') {
    $dr = Resolve-DataRoot $DshHome $AppRoot ''
    $rootPath = [string]$dr.Path
    if ($DataRoot) {
      $chk = Test-DataRootPath $DataRoot $AppRoot $DshHome
      if ($chk.Ok) { $rootPath = $DataRoot.TrimEnd('\', '/') }
      else { Write-Note ('忽略传入的数据根 {0}：{1}' -f $DataRoot, $chk.Reason) }
    }
    $profile = Get-WorkspaceStorageProfile $DshHome
    $rows = @()
    $defaultId = ''
    $regPath = Get-WorkspaceRegistryFilePath $DshHome
    if (Test-Path -LiteralPath $regPath) {
      $reg = $null
      try { $reg = Get-Content -LiteralPath $regPath -Raw -Encoding UTF8 | ConvertFrom-Json } catch { $reg = $null }
      if ($reg) {
        if ($reg.global) { $defaultId = [string]$reg.global.defaultWorkspaceId }
        $map = Get-WorkspacePathMap $reg
        foreach ($k in @($map.Keys)) {
          $p = [string]$map[$k]
          $title = [string]$k
          if ($reg.tables -and $reg.tables.workspaces) {
            $wp = $reg.tables.workspaces.PSObject.Properties[$k]
            if ($wp -and $wp.Value.title) { $title = [string]$wp.Value.title }
          }
          $exists = $false
          if ($p) { $exists = [bool](Test-Path -LiteralPath $p) }
          $inApp = $false; $inRoot = $false
          if ($p -and $AppRoot) {
            $pf = $p.Replace('\', '/'); $af = $AppRoot.Replace('\', '/').TrimEnd('/')
            $inApp = ($pf -ieq $af) -or $pf.StartsWith($af + '/', [System.StringComparison]::OrdinalIgnoreCase)
          }
          if ($p -and $rootPath) {
            $pf = $p.Replace('\', '/'); $rf = $rootPath.Replace('\', '/').TrimEnd('/')
            $inRoot = ($pf -ieq $rf) -or $pf.StartsWith($rf + '/', [System.StringComparison]::OrdinalIgnoreCase)
          }
          $tag = 'other'
          if ($inApp) { $tag = 'in-app-root' }
          elseif ($inRoot) { $tag = 'in-data-root' }
          if (-not $exists) { $tag = 'missing' }
          $files = 0; $bytes = [long]0
          if ($exists) {
            try {
              foreach ($f in @(Get-TreeFiles -Root $p -Quiet -SkipReparse)) { $files++; $bytes += [long]$f.Length }
            } catch { }
          }
          $rows += [pscustomobject]@{
            id = [string]$k; title = $title; path = $p; tag = $tag; exists = $exists
            inAppRoot = $inApp; inDataRoot = $inRoot; files = $files; sizeBytes = $bytes
            isDefault = ([string]$k -eq $defaultId)
            target = $(if ($rootPath) { Join-Path $rootPath (Split-Path -Leaf ($p.TrimEnd('\', '/'))) } else { '' })
          }
        }
      }
    }
    $mn = Get-MnemonDataDirInfo $AppRoot $DshHome $ProfileName
    $migrateDefault = $false
    $rf = Get-SyncRootsPath $DshHome
    if (Test-Path -LiteralPath $rf) {
      try {
        $rj = Get-Content -LiteralPath $rf -Raw -Encoding utf8 | ConvertFrom-Json
        if ($null -ne $rj.PSObject.Properties['migrateDefaultWorkspace']) { $migrateDefault = [bool]$rj.migrateDefaultWorkspace }
      } catch { }
    }
    Write-Result ([ordered]@{
        ok = $true
        action = 'inspect'
        appRoot = $AppRoot
        dataRoot = $rootPath
        dataRootSource = $(if ($DataRoot -and $rootPath -eq $DataRoot.TrimEnd('\', '/')) { 'panel' } else { [string]$dr.Source })
        dataRootRejected = @($dr.Rejected)
        schema = $profile.Schema
        schemaBroken = $profile.Broken
        gaps = @($profile.Gaps)
        mnemonDir = [string]$mn.Path
        mnemonSource = [string]$mn.Source
        defaultWsPolicy = $(if ($migrateDefault) { 'unify' } else { 'keep' })
        defaultWorkspaceId = $defaultId
        compat = (Get-CompatFlags $DshHome)
        rows = @($rows)
      })
    return
  }

  if ($Action -eq 'migrate') {
    $dr = Resolve-DataRoot $DshHome $AppRoot ''
    $rootPath = [string]$dr.Path
    if ($DataRoot) {
      $chk = Test-DataRootPath $DataRoot $AppRoot $DshHome
      if (-not $chk.Ok) { Write-Result ([ordered]@{ ok = $false; action = 'migrate'; error = ('数据根不可用：' + $chk.Reason) }); return }
      $rootPath = $DataRoot.TrimEnd('\', '/')
    }
    if (-not $rootPath) { Write-Result ([ordered]@{ ok = $false; action = 'migrate'; error = '解析不到数据根' }); return }
    if (-not (Test-Path -LiteralPath $rootPath)) { New-Item -ItemType Directory -Path $rootPath -Force | Out-Null }
    $idList = @($Ids -split ',' | ForEach-Object { $_.Trim() } | Where-Object { $_ })
    $results = @()
    foreach ($id in $idList) {
      $slot = ''
      $regPath = Get-WorkspaceRegistryFilePath $DshHome
      if (Test-Path -LiteralPath $regPath) {
        try {
          $reg = Get-Content -LiteralPath $regPath -Raw -Encoding UTF8 | ConvertFrom-Json
          $wp = $reg.tables.workspaces.PSObject.Properties[$id]
          if ($wp -and $wp.Value.title) { $slot = [string]$wp.Value.title }
        } catch { }
      }
      if (-not $slot) { $slot = [string]$id }
      $slot = ($slot -replace '[\\/:*?<>|]', '_').Trim().TrimEnd('.')
      Write-Note ('迁移中：' + $id + ' → ' + $slot)
      $r = Move-WorkspaceToDataRoot $DshHome $rootPath $id $slot -KeepLink:$KeepLink
      $results += [pscustomobject]@{
        id = $id; slot = $slot; ok = [bool]$r.Ok; from = [string]$r.From; to = [string]$r.To
        files = [int]$r.Files; bytes = [long]$r.Bytes; link = [string]$r.Link; reason = [string]$r.Reason
      }
    }
    $okAll = $true
    foreach ($x in $results) { if (-not $x.ok) { $okAll = $false } }
    Write-Result ([ordered]@{ ok = $okAll; action = 'migrate'; dataRoot = $rootPath; results = @($results) })
    return
  }

  if ($Action -eq 'setpolicy') {
    $v = ($Policy -eq 'unify')
    $rf = Get-SyncRootsPath $DshHome
    $j = [ordered]@{}
    if (Test-Path -LiteralPath $rf) {
      try {
        $e = Get-Content -LiteralPath $rf -Raw -Encoding utf8 | ConvertFrom-Json
        foreach ($q in $e.PSObject.Properties) { $j[$q.Name] = $q.Value }
      } catch { }
    }
    if (-not $j.Contains('dshHome')) { $j['dshHome'] = $DshHome }
    $j['migrateDefaultWorkspace'] = $v
    $j['updatedAt'] = (Get-Date).ToString('s')
    Write-TextAtomic $rf (($j | ConvertTo-Json -Depth 8) + "`n")
    Write-Result ([ordered]@{ ok = $true; action = 'setpolicy'; defaultWsPolicy = $(if ($v) { 'unify' } else { 'keep' }) })
    return
  }

  if ($Action -eq 'setcompat') {
    $patch = [ordered]@{}
    if ($Compat) {
      try { $o = $Compat | ConvertFrom-Json } catch { Write-Result ([ordered]@{ ok = $false; action = 'setcompat'; error = 'Compat 不是合法 JSON' }); return }
      foreach ($q in $o.PSObject.Properties) { $patch[$q.Name] = [bool]$q.Value }
    }
    $rf = Get-SyncRootsPath $DshHome
    $j = [ordered]@{}
    if (Test-Path -LiteralPath $rf) {
      try {
        $e = Get-Content -LiteralPath $rf -Raw -Encoding utf8 | ConvertFrom-Json
        foreach ($q in $e.PSObject.Properties) { $j[$q.Name] = $q.Value }
      } catch { }
    }
    $compatNow = [ordered]@{}
    if ($j.Contains('compat') -and $j['compat']) {
      foreach ($q in $j['compat'].PSObject.Properties) { $compatNow[$q.Name] = [bool]$q.Value }
    }
    foreach ($k in $patch.Keys) { $compatNow[$k] = [bool]$patch[$k] }
    $j['compat'] = $compatNow
    $j['updatedAt'] = (Get-Date).ToString('s')
    Write-TextAtomic $rf (($j | ConvertTo-Json -Depth 8) + "`n")
    Write-Result ([ordered]@{ ok = $true; action = 'setcompat'; compat = (Get-CompatFlags $DshHome) })
    return
  }

  Write-Result ([ordered]@{ ok = $false; error = ('未知 action：' + $Action) })
} catch {
  Write-Result ([ordered]@{ ok = $false; action = $Action; error = [string]$_.Exception.Message })
}