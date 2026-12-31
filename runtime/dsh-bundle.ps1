# DSH 配置同步 —— 静态大目录分包同步核心（PowerShell 5.1）
#
# 由 capture.ps1 / apply.ps1 点源引入：
#   . (Join-Path $PSScriptRoot 'dsh-bundle.ps1')
#
# 设计要点：
#   1) 大目录先算「本地缓存索引」：size + mtimeUtc.Ticks 完全一致就复用缓存 sha，热点轮次 0 次深哈希。
#   2) 内容寻址指纹：所有 "rel:sha" 排序拼接后取 SHA256，任何内容变化都会换指纹。
#   3) 静态 SHA256 实例复用；PS 5.1 兼容，无 PS7 专属语法。
#   4) 打包用系统 tar.exe；tar 不接超长命令行，用硬链接把当前分片放暂存目录，再用 -T 清单打 -czf。
#   5) 包内 __bundle_mtimes.json 记录相对路径 → LastWriteTimeUtc.Ticks，解包后逐文件还原 mtime。
#
# 所有写 JSON 的路径都走「临时文件 + Move」原子替换；UTF-8 无 BOM 是数据文件约定。
# 本文件自身落盘时额外补 UTF-8 BOM，避免中文注释被 PS5.1 按 GBK 解析崩掉。

if (-not (Get-Variable -Name BS -Scope Script -ValueOnly -ErrorAction SilentlyContinue)) {
  $script:BS = [string][char]92
}
if (-not (Get-Command Get-FileHash -ErrorAction SilentlyContinue)) {
  function Get-FileHash {
    param(
      [Parameter(Mandatory = $true)][string]$LiteralPath,
      [ValidateSet('SHA256', 'SHA1', 'MD5')][string]$Algorithm = 'SHA256'
    )
    $algo = [Security.Cryptography.HashAlgorithm]::Create($Algorithm)
    $fs = [System.IO.File]::Open($LiteralPath, 'Open', 'Read', 'ReadWrite')
    try { $bytes = $algo.ComputeHash($fs) } finally { $fs.Dispose(); $algo.Dispose() }
    [pscustomobject]@{
      Algorithm = $Algorithm
      Hash      = (($bytes | ForEach-Object { $_.ToString('X2') }) -join '')
      Path      = $LiteralPath
    }
  }
}

$script:DshBundleSha = [Security.Cryptography.SHA256]::Create()
# 0.4.108：bundle 编解码/指纹版本。历史缓存包是旧代码用宽松 UTF8 + CRLF 归一生成的，
# 内容已损坏（EF BF BD / 丢 CRLF）却与本机源指纹"一致"，必须靠版本字段强制失效重建。
$script:BundleCodecVersion = '0.4.109-binary-faithful'
$script:DshBundleDefaultBinaryExts = @(
  '.zst', '.zstd', '.tgz', '.zip', '.7z', '.gz', '.tar',
  '.png', '.jpg', '.jpeg', '.gif', '.ico', '.bmp', '.webp',
  '.exe', '.dll', '.node', '.wasm', '.pdb', '.so', '.dylib',
  '.pdf', '.dat', '.woff', '.woff2', '.ttf', '.otf',
  '.asar', '.pak', '.bin', '.sqlite', '.db', '.db-wal', '.db-shm',
  '.pyc', '.class', '.jar', '.o', '.a', '.lib', '.obj', '.pyd', '.msg', '.enc', '.tcl', '.pyi', '.h', '.py', '.emf', '.ppm'
)

function Get-BundleUtcTicks([string]$path) {
  return ([long]([IO.File]::GetLastWriteTimeUtc($path).Ticks))
}

function Set-BundleUtcTicks([string]$path, [long]$ticks) {
  [IO.File]::SetLastWriteTimeUtc($path, ([DateTime]::new($ticks, [DateTimeKind]::Utc)))
}

function Get-BundleRelPath([string]$base, [string]$full) {
  $b = $base.TrimEnd('\', '/')
  $f = [string]$full
  if ($f.StartsWith($b + '\', [StringComparison]::OrdinalIgnoreCase)) { return $f.Substring($b.Length + 1) }
  if ($f.StartsWith($b + '/', [StringComparison]::OrdinalIgnoreCase)) { return $f.Substring($b.Length + 1).Replace('/', '\') }
  return $null
}

function Get-BundleSafeJoin([string]$root, [string]$relative) {
  # 解包安全：拒绝 .. 段、绝对路径、盘符根、UNC 和任何会逃出 $root 的相对路径。
  if (-not $relative) { return $null }
  $r = [string]$relative
  if ($r.StartsWith('\') -or $r.StartsWith('/')) { return $null }
  if ($r -match '^[A-Za-z]:') { return $null }
  if ($r.StartsWith('\\') -or $r.StartsWith('//')) { return $null }
  $parts = @($r -split '[\\/]' | Where-Object { $_ -ne '' -and $_ -ne '.' })
  if ($parts.Count -eq 0) { return $null }
  if ($parts -contains '..') { return $null }
  $joined = Join-Path $root ($parts -join '\')
  $full = [IO.Path]::GetFullPath($joined)
  $rootFull = [IO.Path]::GetFullPath($root).TrimEnd('\')
  if (-not $full.StartsWith($rootFull + '\', [StringComparison]::OrdinalIgnoreCase)) { return $null }
  return $full
}

function Write-BundleJsonAtomic([string]$path, [string]$text) {
  $dir = Split-Path -Parent $path
  if ($dir -and -not (Test-Path -LiteralPath $dir)) { New-Item -ItemType Directory -Path $dir -Force | Out-Null }
  $tmp = Join-Path $dir ('.' + [IO.Path]::GetFileName($path) + '.' + [guid]::NewGuid().ToString('N') + '.tmp')
  [IO.File]::WriteAllText($tmp, $text, (New-Object Text.UTF8Encoding($false)))
  Move-Item -LiteralPath $tmp -Destination $path -Force
}

function Get-BundleSha256Text([string]$text) {
  return ([BitConverter]::ToString($script:DshBundleSha.ComputeHash([Text.Encoding]::UTF8.GetBytes($text))).Replace('-', ''))
}

function Get-BundleTarExe() {
  $sys = Join-Path $env:SystemRoot 'System32\tar.exe'
  if ($sys -and (Test-Path -LiteralPath $sys)) { return $sys }
  $cmd = Get-Command tar.exe -ErrorAction SilentlyContinue
  if ($cmd) { return $cmd.Source }
  return 'tar'
}

function Get-BundleBinaryExts([hashtable]$T) {
  $exts = @()
  if ($T -and $T.ContainsKey('compare.binaryExts')) { $exts = @($T['compare.binaryExts']) }
  if ($exts.Count -eq 0) { $exts = @($script:DshBundleDefaultBinaryExts) }
  return @($exts | ForEach-Object { ([string]$_).ToLowerInvariant() })
}

function Get-BundleNormalizedHash([string]$path, [string[]]$binaryExts) {
  # 0.4.62（issue #4 复现）：被 FileShare.None 独占的文件在这里也会炸 —— Get-FileHash 与
  # ReadAllBytes 都会往错误流写一条 "文件正由另一进程使用"，在 EAP=Stop 下就是终止错误。
  # 先探测可读性：读不到直接给固定哨兵值，既不出噪声，又保证「锁住→解锁」会改变指纹。
  if (-not (Test-BundleFileReadable $path)) { return 'unreadable' }
  # 0.4.108：扩展名只作快路径，内容判定优先。复用 dsh-sync-common.ps1 的
  # Test-SyncBinaryBytes（魔数 + NUL + 严格 UTF-8），拦住 .pyd/.msg/.enc/.tcl/.pyi/.h/.py
  # 以及无扩展名 tzdata 等未知二进制；二进制一律按原始字节 SHA256，绝不经过 UTF8.GetString/CRLF 归一。
  $ext = ([IO.Path]::GetExtension($path)).ToLowerInvariant()
  $bytes = [IO.File]::ReadAllBytes($path)
  $isBinary = ($binaryExts -contains $ext)
  if (-not $isBinary -and (Get-Command Test-SyncBinaryBytes -ErrorAction SilentlyContinue)) {
    $isBinary = [bool](Test-SyncBinaryBytes $bytes)
  }
  if ($isBinary) {
    return ((Get-FileHash -LiteralPath $path -Algorithm SHA256).Hash)
  }
  # 文本才做占位符/行尾归一，且用严格 UTF-8；超出 64KB 仍有非法字节时回退原始字节哈希。
  try {
    $strictUtf8 = New-Object System.Text.UTF8Encoding -ArgumentList $false, $true
    $text = $strictUtf8.GetString($bytes)
  } catch [System.Text.DecoderFallbackException] {
    return ((Get-FileHash -LiteralPath $path -Algorithm SHA256).Hash)
  }
  $norm = $text.Replace("`r`n", "`n")
  return (Get-BundleSha256Text $norm)
}

# 1) 扫描 workspace\<slot>\ 候选（只读）
function Get-BundleCandidates([string]$RepoRoot, [int]$MinFiles = 2000, [hashtable]$T = @{}) {
  $wsRoot = Join-Path $RepoRoot 'workspace'
  if (-not (Test-Path -LiteralPath $wsRoot)) { return @() }
  # bundle.autoDetect（默认 true）：关闭时跳过 structure/many-static 自动识别，只保留显式 bundle.includeSlots 指定的槽
  $autoDetect = $true
  if ($T -and $T.Contains('bundle.autoDetect')) { $autoDetect = [bool]$T['bundle.autoDetect'] }
  elseif (Get-Command Test-SyncToggle -ErrorAction SilentlyContinue) { $autoDetect = [bool](Test-SyncToggle $T 'bundle.autoDetect') }
  $incl = @()
  if ($T -and $T.Contains('bundle.includeSlots')) { $incl = @($T['bundle.includeSlots'] | ForEach-Object { [string]$_ }) }
  $structureNames = @('pyproject.toml', 'requirements.txt', 'package.json', '.git')
  $structurePaths = @('site-packages', 'vendor', 'exploitdb', 'toolchain')
  $out = New-Object System.Collections.ArrayList
  foreach ($dir in @(Get-ChildItem -LiteralPath $wsRoot -Directory -Force)) {
    $slot = $dir.Name
    $files = 0
    $bytes = [long]0
    foreach ($f in @([IO.Directory]::EnumerateFiles($dir.FullName, '*', [IO.SearchOption]::AllDirectories))) {
      try {
        $fi = [IO.FileInfo]::new($f)
        $files++
        $bytes += [long]$fi.Length
      } catch { }
    }
    if ($files -eq 0) { continue }
    $reason = ''
    if ($autoDetect) {
      foreach ($n in $structureNames) {
        if (Test-Path -LiteralPath (Join-Path $dir.FullName $n)) { $reason = 'structure'; break }
      }
      if (-not $reason) {
        foreach ($p in $structurePaths) {
          if ([string]$dir.FullName.Replace($script:BS, '/').ToLowerInvariant().Contains('/' + $p.ToLowerInvariant() + '/')) { $reason = 'structure'; break }
        }
      }
      if (-not $reason -and $files -ge $MinFiles) { $reason = 'many-static' }
    }
    # 自动识别关闭时，只保留显式白名单指定的槽（白名单口径对齐 Test-BundleCandidatePath）
    if (-not $reason -and -not $autoDetect -and $incl -contains $slot) { $reason = 'included' }
    if (-not $reason) { continue }
    [void]$out.Add([pscustomobject]@{
      Slot = $slot
      Title = $slot
      Files = $files
      Bytes = $bytes
      Reason = $reason
    })
  }
  return @($out)
}

# 2) 本地缓存索引路径（放 DshHome，不进仓库）
function Get-BundleCachePath([string]$DshHome) {
  if (-not $DshHome) { $DshHome = Join-Path $env:USERPROFILE '.dsh' }
  return (Join-Path $DshHome 'config-sync-bundle-cache.json')
}

# 0.4.106 性能：单文件缓存随槽位增多膨胀到 13.58MB，Get-DirFingerprint 每槽都要
# ConvertFrom-Json + ConvertTo-Json 全量读写一次，16 个 conversations 分片单轮耗时 ~48s。
# 改为按 slot key 分文件（每文件仅 ~10KB），首次使用时从旧的单文件缓存懒迁移该 key，
# 不丢历史 sha 缓存，也不会触发 925MB 全量重哈希。
function Get-BundleSlotCachePath([string]$DshHome, [string]$Key) {
  if (-not $DshHome) { $DshHome = Join-Path $env:USERPROFILE '.dsh' }
  $dir = Join-Path $DshHome 'config-sync-bundle-cache'
  $safe = [string]$Key
  foreach ($c in [IO.Path]::GetInvalidFileNameChars()) { $safe = $safe.Replace([string]$c, '_') }
  $path = Join-Path $dir ($safe + '.json')
  if (Test-Path -LiteralPath $path) { return $path }
  if (-not (Test-Path -LiteralPath $dir)) { New-Item -ItemType Directory -Path $dir -Force | Out-Null }
  $legacy = Join-Path $DshHome 'config-sync-bundle-cache.json'
  if (Test-Path -LiteralPath $legacy) {
    if (-not (Test-Path -LiteralPath 'variable:BundleLegacyCacheObj')) {
      try { $script:BundleLegacyCacheObj = [IO.File]::ReadAllText($legacy, [Text.Encoding]::UTF8) | ConvertFrom-Json }
      catch { $script:BundleLegacyCacheObj = $null }
    }
    $lg = $script:BundleLegacyCacheObj
    if ($lg) {
      $prop = $lg.PSObject.Properties[$Key]
      if ($prop -and $prop.Value -and $prop.Value.files) {
        $wrap = [ordered]@{}
        $wrap[$Key] = $prop.Value
        Write-BundleJsonAtomic $path ($wrap | ConvertTo-Json -Depth 12 -Compress)
      }
    }
  }
  return $path
}

# 3) 目录指纹（核心提速）：size+mtime 命中缓存直接复用 sha，只对新/变文件深哈希
# 0.4.46：$CacheKey 可选，用于区分不同分区下同名槽的缓存条目（缺省仍用目录叶子名，向后兼容）
function Get-DirFingerprint([string]$Root, [string]$CachePath, [hashtable]$T, [string]$CacheKey = '') {
  $sw = [Diagnostics.Stopwatch]::StartNew()
  $binaryExts = Get-BundleBinaryExts $T
  $cache = $null
  if ($CachePath -and (Test-Path -LiteralPath $CachePath)) {
    try { $cache = [IO.File]::ReadAllText($CachePath) | ConvertFrom-Json } catch { $cache = $null }
  }
  if (-not $cache) { $cache = [pscustomobject]@{} }

  $slotKey = $CacheKey
  if (-not $slotKey) {
    $slotKey = Split-Path -Leaf ([string]$Root).TrimEnd('\', '/')
  }
  if (-not $slotKey) { $slotKey = 'root' }
  $cachedEntry = $null
  $cachedFiles = $null
  if ($cache.PSObject.Properties[$slotKey]) {
    $cachedEntry = $cache.PSObject.Properties[$slotKey].Value
    # 0.4.108：旧缓存条目的 sha 由宽松 UTF8+CRLF 归一算出，一律作废重算。
    if ($cachedEntry -and $cachedEntry.files -and ([string]$cachedEntry.codecVersion -eq $script:BundleCodecVersion)) {
      $cachedFiles = $cachedEntry.files
    }
  }

  $newFiles = [ordered]@{}
  $changed = 0
  $reused = 0
  $totalBytes = [long]0
  $count = 0

  foreach ($f in @([IO.Directory]::EnumerateFiles($Root, '*', [IO.SearchOption]::AllDirectories))) {
    try {
      $fi = [IO.FileInfo]::new($f)
      $rel = Get-BundleRelPath $Root $fi.FullName
      if (-not $rel) { continue }
      $size = [long]$fi.Length
      $mtime = Get-BundleUtcTicks $fi.FullName
      $totalBytes += $size
      $count++
      $hit = $null
      if ($cachedFiles) {
        $prop = $cachedFiles.PSObject.Properties[$rel]
        if ($prop) {
          $c = $prop.Value
          if ($c -and ([long]$c.size -eq $size) -and ([long]$c.mtime -eq $mtime) -and $c.sha) { $hit = $c }
        }
      }
      if ($hit) {
        $sha = [string]$hit.sha
        $reused++
      } else {
        $sha = Get-BundleNormalizedHash $fi.FullName $binaryExts
        $changed++
      }
      $newFiles[$rel] = [ordered]@{ size = $size; mtime = $mtime; sha = $sha }
    } catch { }
  }

  $parts = New-Object System.Collections.Generic.List[string]
  foreach ($k in @($newFiles.Keys | Sort-Object)) {
    $parts.Add(($k + ':' + [string]$newFiles[$k].sha))
  }
  $fingerprint = Get-BundleSha256Text ([string]::Join("`n", $parts))

  if ($CachePath) {
    $cacheEntry = [ordered]@{ files = $newFiles; fingerprint = $fingerprint; codecVersion = $script:BundleCodecVersion }
    $cache | Add-Member -NotePropertyName $slotKey -NotePropertyValue $cacheEntry -Force
    Write-BundleJsonAtomic $CachePath (($cache | ConvertTo-Json -Depth 12 -Compress))
  }
  $sw.Stop()
  return [pscustomobject]@{
    Fingerprint   = $fingerprint
    Files         = $count
    Bytes         = $totalBytes
    ChangedFiles  = $changed
    ReusedFiles   = $reused
    ElapsedMs     = [long]$sw.ElapsedMilliseconds
  }
}

# 3.9) 文件能否被本进程读到（用于打包前筛掉被独占占用的文件）
# 为什么不能用「建硬链接会不会抛」来判：New-Item -ItemType HardLink 只建目录项，
# 不打开文件数据，被 FileShare.None 独占的文件照样建链成功，等到 tar 读内容才 Permission denied。
# 唯一可靠的判据是真去开一个只读句柄：读得到才算能打包。
function Test-BundleFileReadable([string]$Path) {
  if (-not $Path) { return $false }
  try {
    $fs = [IO.File]::Open($Path, [IO.FileMode]::Open, [IO.FileAccess]::Read, [IO.FileShare]::ReadWrite)
    try { } finally { $fs.Dispose() }
    return $true
  } catch {
    return $false
  }
}

# 4) 按目录相对路径排序贪心分包 + tar -czf 打包
function New-BundlePackages([string]$SrcRoot, [string]$OutDir, [string]$Slot, [string]$Fingerprint, [int]$TargetMB = 80, [int]$HardMB = 90) {
  $ErrorActionPreference = 'Stop'
  if (-not (Test-Path -LiteralPath $SrcRoot)) { return @() }
  if (-not (Test-Path -LiteralPath $OutDir)) { New-Item -ItemType Directory -Path $OutDir -Force | Out-Null }
  $target = [long]$TargetMB * 1MB
  $hard = [long]$HardMB * 1MB
  $safeSlot = ($Slot -replace '[\\/:*?<>|" ]', '_')
  if (-not $safeSlot) { $safeSlot = 'slot' }
  $fpShort = ([string]$Fingerprint).Substring(0, [Math]::Min(12, ([string]$Fingerprint).Length)).ToLowerInvariant()

  # 枚举并排序（排序保证同样的输入总是产生同样的包边界）
  $all = New-Object System.Collections.Generic.List[psobject]
  foreach ($f in @([IO.Directory]::EnumerateFiles($SrcRoot, '*', [IO.SearchOption]::AllDirectories))) {
    $rel = Get-BundleRelPath $SrcRoot $f
    if (-not $rel) { continue }
    $fi = [IO.FileInfo]::new($f)
    [void]$all.Add([pscustomobject]@{ Rel = $rel; Full = $fi.FullName; Bytes = [long]$fi.Length; Ticks = (Get-BundleUtcTicks $fi.FullName) })
  }
  $sorted = @($all | Sort-Object Rel)

  # 贪心分片：单文件 > HardMB 单独成包并标 oversize；其余累加到 TargetMB 封包
  $groups = New-Object System.Collections.ArrayList
  $current = New-Object System.Collections.ArrayList
  $currentBytes = [long]0
  foreach ($it in $sorted) {
    if ($it.Bytes -gt $hard) {
      if ($current.Count -gt 0) {
        [void]$groups.Add([pscustomobject]@{ Items = @($current); Bytes = $currentBytes; Oversize = $false })
        $current = New-Object System.Collections.ArrayList
        $currentBytes = [long]0
      }
      [void]$groups.Add([pscustomobject]@{ Items = @($it); Bytes = $it.Bytes; Oversize = $true })
      continue
    }
    [void]$current.Add($it)
    $currentBytes += $it.Bytes
    if ($currentBytes -ge $target) {
      [void]$groups.Add([pscustomobject]@{ Items = @($current); Bytes = $currentBytes; Oversize = $false })
      $current = New-Object System.Collections.ArrayList
      $currentBytes = [long]0
    }
  }
  if ($current.Count -gt 0) {
    [void]$groups.Add([pscustomobject]@{ Items = @($current); Bytes = $currentBytes; Oversize = $false })
  }

  $tar = Get-BundleTarExe
  $results = New-Object System.Collections.ArrayList
  $seq = 0
  foreach ($g in $groups) {
    $seq++
    $name = ('bundle-{0}-{1:d4}-{2}.tgz' -f $safeSlot, $seq, $fpShort)
    $pkg = Join-Path $OutDir $name
    $stage = Join-Path $OutDir ('.bundle-stage-' + [guid]::NewGuid().ToString('N'))
    New-Item -ItemType Directory -Path $stage -Force | Out-Null
    try {
      $mtimes = [ordered]@{}
      $staged = 0
      $skipped = 0
      foreach ($it in $g.Items) {
        $dst = Get-BundleSafeJoin $stage $it.Rel
        if (-not $dst) { continue }
        # 0.4.62（issue #4 二次复现）：建硬链接不读文件内容，被独占锁住的文件（正在写的日志、
        # 正在下载的 .part、SQLite 的 -wal/-shm 等）建链照样成功，等到 tar 去读才报
        # "Couldn't open ./x: Permission denied"，整个包 exit=1 → 整个槽退回逐文件。
        # 0.4.61 只在建链/复制抛异常时降级，而建链根本不抛，所以降级分支永远进不去。
        # 正确做法：建链之前先做可读性探测，读不到就跳过这个文件（记 skipped 通知）。
        if (-not (Test-BundleFileReadable $it.Full)) {
          $skipped++
          Add-SyncNotice -Kind 'skipped' -Path $it.Full -Reason '文件被独占占用（无法读取），本次打包跳过'
          continue
        }
        $mtimes[$it.Rel] = [long]$it.Ticks
        $dstDir = Split-Path -Parent $dst
        if (-not (Test-Path -LiteralPath $dstDir)) { New-Item -ItemType Directory -Path $dstDir -Force | Out-Null }
        # 硬链接暂存：不复制 208MB 内容；tar 从 stage 读到的仍是原文件字节。
        $linked = $false
        try { New-Item -ItemType HardLink -Path $dst -Target $it.Full -Force -ErrorAction Stop | Out-Null; $linked = $true }
        catch { $linked = $false }
        if (-not $linked) {
          try { Copy-Item -LiteralPath $it.Full -Destination $dst -Force -ErrorAction Stop }
          catch {
            Remove-Item -LiteralPath $dst -Force -ErrorAction SilentlyContinue
            $skipped++
            Add-SyncNotice -Kind 'skipped' -Path $it.Full -Reason ('文件被占用，本次打包跳过：' + [string]$_.Exception.Message)
            continue
          }
        }
        $staged++
      }
      # 整包文件全被占用时不要打空包：空包会被 manifest 记住并当成"已同步"，
      # 下次 pull 解出空目录、数据直接丢。这里直接跳过该组，交回逐文件同步。
      if ($staged -eq 0) {
        Add-SyncNotice -Kind 'skipped' -Path $Slot -Reason ('该分组 ' + $g.Items.Count + ' 个文件全部被占用，跳过打包')
        continue
      }
      $mtimeFile = Join-Path $stage '__bundle_mtimes.json'
      [IO.File]::WriteAllText($mtimeFile, (($mtimes | ConvertTo-Json -Depth 8 -Compress)), (New-Object Text.UTF8Encoding($false)))
      # 0.4.43 修复：不再用 tar -T 清单（文件列表里含中文名时，Windows tar.exe 按系统 locale
      # 解码 UTF-8 清单失败 → "Can't convert a path to a wchar_t string"，DSH破甲 10 个中文文件名触发）。
      # 改为：stage 里已经只硬链接了当前包的文件，直接 tar 整个 stage（用 .），完全绕开清单文件的编码问题。
      # tar 递归 stage 时会把中文路径按 UTF-8 原样写入归档，解包侧 Get-BundleSafeJoin 仍做路径安全校验。
      Push-Location -LiteralPath $stage
      try {
        # 0.4.61（issue #4）：tar 在 Windows 上必然往 stderr 写提示（最典型的是
        # "tar.exe: Removing leading drive letter from member names"），本脚本开头设了
        # $ErrorActionPreference='Stop'，`2>&1` 会把这行 NativeCommandError 提升成终止错误，
        # 整次 push 就在"tar 明明成功"的地方崩掉，还留下半截 .tgz。
        # 正确做法：只在 tar 这一段临时放回 Continue，stderr 自己收集，成败一律看 $LASTEXITCODE。
        $eapPrev = $ErrorActionPreference
        $ErrorActionPreference = 'Continue'
        $tarErr = @()
        try {
          & $tar -czf $pkg . 2>&1 | ForEach-Object {
            if ($_ -is [System.Management.Automation.ErrorRecord]) { $tarErr += [string]$_.Exception.Message }
            elseif ($_ -is [string] -and $_.Trim()) { $tarErr += $_ }
          }
        } finally { $ErrorActionPreference = $eapPrev }
      }
      finally { Pop-Location }
      if ($LASTEXITCODE -ne 0) {
        # 失败必须删掉半截包：留着会被当成"已存在且可用"的旧包复用，下一次 pull 直接解出损坏内容。
        if (Test-Path -LiteralPath $pkg) { Remove-Item -LiteralPath $pkg -Force -ErrorAction SilentlyContinue }
        $tail = ''
        if ($tarErr -and $tarErr.Count) { $tail = ' stderr=' + (($tarErr | Select-Object -Last 3) -join ' | ') }
        throw ('tar 打包失败：exit=' + $LASTEXITCODE + ' pkg=' + $name + $tail)
      }
      if (-not (Test-Path -LiteralPath $pkg)) { throw ('tar 退出码为 0 但没有产出包：' + $name) }
      $fi = [IO.FileInfo]::new($pkg)
      # Files 必须是真正进包的数量：以前写的是分组里的候选数，被占用跳过的文件也计入，
      # manifest 与包内容就对不上（pull 侧按 Files 判断完整性会误判）。
      if ($skipped -gt 0) {
        Add-SyncNotice -Kind 'skipped' -Path $Slot -Reason ('包 ' + $name + ' 有 ' + $skipped + ' 个文件被占用未入包，其余 ' + $staged + ' 个已打包')
      }
      [void]$results.Add([pscustomobject]@{
        Name = $name
        Sha256 = ((Get-FileHash -LiteralPath $pkg -Algorithm SHA256).Hash)
        Bytes = [long]$fi.Length
        Files = [int]$staged
        Fingerprint = $Fingerprint
        Oversize = [bool]$g.Oversize
        UncompressedBytes = [long]$g.Bytes
        Skipped = [int]$skipped
      })
    } finally {
      Remove-Item -LiteralPath $stage -Recurse -Force -ErrorAction SilentlyContinue
    }
  }
  return @($results)
}

# 5) 维护 bundle-manifest.json（保留其它 slot）
function Write-BundleManifest([string]$OutDir, [string]$Slot, [string]$Fingerprint, [array]$Packages, [string]$Status = 'active', [string]$RollbackRef = '', [string]$CodecVersion = '') {
  if (-not (Test-Path -LiteralPath $OutDir)) { New-Item -ItemType Directory -Path $OutDir -Force | Out-Null }
  $path = Join-Path $OutDir 'bundle-manifest.json'
  $bundles = [ordered]@{}
  $path = Join-Path $OutDir 'bundle-manifest.json'
  if (Test-Path -LiteralPath $path) {
    try {
      $existing = [IO.File]::ReadAllText($path) | ConvertFrom-Json
      if ($existing -and $existing.bundles) {
        foreach ($p in $existing.bundles.PSObject.Properties) { $bundles[$p.Name] = $p.Value }
      }
    } catch { }
  }
  $pkgs = @()
  foreach ($p in @($Packages)) {
    $pkgs += [ordered]@{
      name = [string]$p.Name
      sha256 = [string]$p.Sha256
      bytes = [long]$p.Bytes
      files = [int]$p.Files
    }
  }
  # 缺省沿用旧条目的 codecVersion（Set-BundleSlotActive 只切换状态，不得把旧包冒充为新编解码）。
  if (-not $CodecVersion -and $bundles[$Slot] -and $bundles[$Slot].codecVersion) {
    $CodecVersion = [string]$bundles[$Slot].codecVersion
  }
  $bundles[$Slot] = [ordered]@{
    status = $Status
    fingerprint = $Fingerprint
    codecVersion = [string]$CodecVersion
    migratedAt = ([DateTimeOffset]::UtcNow.ToString('o'))
    rollbackRef = $RollbackRef
    packages = @($pkgs)
  }
  $out = [ordered]@{ version = 1; bundles = $bundles }
  Write-BundleJsonAtomic $path (($out | ConvertTo-Json -Depth 12 -Compress))
  return $out
}

# 6) 读 manifest（不存在时返回空结构）
function Read-BundleManifest([string]$OutDir) {
  $path = Join-Path $OutDir 'bundle-manifest.json'
  if (-not (Test-Path -LiteralPath $path)) { return [pscustomobject]@{ version = 1; bundles = [pscustomobject]@{} } }
  try { return ([IO.File]::ReadAllText($path) | ConvertFrom-Json) } catch { return [pscustomobject]@{ version = 1; bundles = [pscustomobject]@{} } }
}

# 7) 校验包 SHA256
function Test-BundlePackage([string]$PkgPath, [string]$ExpectSha256) {
  if (-not $PkgPath -or -not (Test-Path -LiteralPath $PkgPath)) { return $false }
  if (-not $ExpectSha256) { return $false }
  $actual = [string](Get-FileHash -LiteralPath $PkgPath -Algorithm SHA256).Hash
  return ([string]::Equals($actual.ToUpperInvariant(), ([string]$ExpectSha256).ToUpperInvariant(), [StringComparison]::Ordinal))
}

# 8) 解包 + 路径安全校验 + mtime 还原（apply 侧）
# 0.4.107：Windows Defender 实时保护可能在落盘单个文件时抛 ERROR_VIRUS_INFECTED(225 / 0x800700E1)；
# 只把这类反病毒拦截降级为 warn + notice + 跳过台账，其余权限/占用/磁盘满等 IO 错误照旧抛出。
if (-not (Get-Variable -Name BundleApplySkipped -Scope Script -ValueOnly -ErrorAction SilentlyContinue)) {
  $script:BundleApplySkipped = New-Object System.Collections.ArrayList
}
# 0.4.109：记录 Copy-Item 成功返回的文件完整目标，供落地后复核 Defender 事后删除。
if (-not (Get-Variable -Name BundleApplyLanded -Scope Script -ValueOnly -ErrorAction SilentlyContinue)) {
  $script:BundleApplyLanded = New-Object System.Collections.ArrayList
}
function Test-BundleDefenderBlock($err) {
  $cur = $err
  while ($null -ne $cur) {
    $ex = if ($cur -is [System.Management.Automation.ErrorRecord]) { $cur.Exception } else { $cur }
    if ($ex) {
      $hr = [uint32]($ex.HResult -band 0xFFFFFFFFL)
      # ERROR_VIRUS_INFECTED=225(0x800700E1 / Int32 -2147024671), ERROR_VIRUS_DELETED=226(0x800700E2 / Int32 -2147024670)
      # PowerShell 的 0x800700E1 字面量是负 Int32，需先 & 0xFFFFFFFFL 转无符号再比较
      if ($hr -eq [uint32](0x800700E1 -band 0xFFFFFFFFL) -or $hr -eq [uint32](0x800700E2 -band 0xFFFFFFFFL)) { return $true }
      if ($ex -is [System.ComponentModel.Win32Exception] -and ($ex.NativeErrorCode -eq 225 -or $ex.NativeErrorCode -eq 226)) { return $true }
      $msg = [string]$ex.Message
      if ($msg -match '病毒|潜在的垃圾软件|contains a virus|potentially unwanted|Windows Defender[^\r\n]*(阻止|拦截|blocked|detected|found)|Antimalware') { return $true }
      if ($ex.InnerException) { $cur = $ex.InnerException; continue }
    }
    break
  }
  return $false
}
function Add-BundleApplySkip([string]$Rel, [string]$Target, [string]$Why, [string]$TargetFile = '') {
  # 0.4.108：按 Rel|Target 去重，避免同一文件在 Expand-BundlePackage 与 Copy-FileSafe 两处重复记账。
  if (-not (Get-Variable -Name BundleApplySkipKeys -Scope Script -ValueOnly -ErrorAction SilentlyContinue)) {
    $script:BundleApplySkipKeys = @{}
  }
  $dedupeKey = ([string]$Rel) + '|' + ([string]$Target)
  if ($script:BundleApplySkipKeys.ContainsKey($dedupeKey)) { return }
  $script:BundleApplySkipKeys[$dedupeKey] = $true
  # 0.5.03：措辞跟真实原因走。走到这里的未必是 Defender（也可能是目标被占用/被文件占位），
  # 一律写「Defender 拦截」会让用户按错误方向排查。$TargetFile 非空表示是真实落盘文件。
  [void]$script:BundleApplySkipped.Add([pscustomobject]@{ Target = $Target; Rel = $Rel; Reason = $Why; TargetFile = $TargetFile })
  $isDef = $false
  try {
    $isDef = [bool](Test-BundleDefenderBlock ([pscustomobject]@{ Exception = [pscustomobject]@{ Message = $Why; HResult = 0 } }))
  } catch { $isDef = $false }
  $head = if ($isDef) { '疑似 Windows Defender 拦截单个文件' } else { '单个文件写入失败' }
  $msg = $head + '，已跳过并继续：' + $Rel + '（' + $Why + '）'
  if (Get-Command Warn -ErrorAction SilentlyContinue) { Warn $msg } else { Write-Host ('  [!]  ' + $msg) -ForegroundColor Yellow }
  if (Get-Command Add-SyncNotice -ErrorAction SilentlyContinue) {
    Add-SyncNotice -Kind 'skipped' -Path $Rel -Reason ($head + '，文件未落地：' + $Why)
  }
}
function Get-BundleResidualsLedgerPath {
  # 0.4.111：台账落在 <DshHome>\bundle-expand-residuals.json；调用方 dot-source 时脚本作用域有 $DshHome，独立点源回退默认路径。
  $dshHomeVal = $null
  if (Get-Variable -Name DshHome -Scope Script -ValueOnly -ErrorAction SilentlyContinue) { $dshHomeVal = $script:DshHome }
  if (-not $dshHomeVal) { $dshHomeVal = Join-Path $env:USERPROFILE '.dsh' }
  return Join-Path $dshHomeVal 'bundle-expand-residuals.json'
}
function Add-BundleExpandResidual([string]$Path, [string]$Why) {
  $ledger = Get-BundleResidualsLedgerPath
  $items = New-Object System.Collections.ArrayList
  if (Test-Path -LiteralPath $ledger) {
    try {
      $old = [IO.File]::ReadAllText($ledger) | ConvertFrom-Json
      $list = if ($old -is [array]) { @($old) } elseif ($old -and $old.residuals) { @($old.residuals) } else { @() }
      foreach ($it in $list) { if ($it -and $it.path) { [void]$items.Add($it) } }
    } catch { }
  }
  $keep = New-Object System.Collections.ArrayList
  foreach ($it in $items) {
    if (([string]$it.path).ToLowerInvariant() -ne $Path.ToLowerInvariant()) { [void]$keep.Add($it) }
  }
  [void]$keep.Add([pscustomobject]@{ path = $Path; reason = $Why; at = (Get-Date).ToString('o') })
  try {
    $dir = Split-Path -Parent $ledger
    if (-not (Test-Path -LiteralPath $dir)) { New-Item -ItemType Directory -Path $dir -Force | Out-Null }
    $tmpLedger = $ledger + '.tmp-' + [guid]::NewGuid().ToString('N')
    $json = ([ordered]@{ version = 1; residuals = @($keep) } | ConvertTo-Json -Depth 5)
    [IO.File]::WriteAllText($tmpLedger, $json, (New-Object Text.UTF8Encoding($false)))
    Move-Item -LiteralPath $tmpLedger -Destination $ledger -Force
  } catch {
    if (Get-Command Warn -ErrorAction SilentlyContinue) { Warn ('无法写 bundle 展开残留台账：' + $ledger + '（' + $_.Exception.Message + '）') }
  }
}
function Remove-BundleExpandResidualEntry([string]$Path) {
  $ledger = Get-BundleResidualsLedgerPath
  if (-not (Test-Path -LiteralPath $ledger)) { return }
  try {
    $old = [IO.File]::ReadAllText($ledger) | ConvertFrom-Json
    $list = if ($old -is [array]) { @($old) } elseif ($old -and $old.residuals) { @($old.residuals) } else { @() }
    $keep = @($list | Where-Object { $_ -and $_.path -and ([string]$_.path).ToLowerInvariant() -ne $Path.ToLowerInvariant() })
    $json = ([ordered]@{ version = 1; residuals = @($keep) } | ConvertTo-Json -Depth 5)
    [IO.File]::WriteAllText($ledger, $json, (New-Object Text.UTF8Encoding($false)))
  } catch { }
}
# 0.5.6-test.6：超长路径（>260 字符）Remove-Item 会报路径过长删不掉，留下一堆 .bundle-expand-* 垃圾。
# 这里用 cmd rd /s /q 走 \\?\ 前缀兜底；返回是否确实删干净。
function Remove-TreeLongPathSafe([string]$Path) {
  if (-not $Path) { return $false }
  $full = $Path
  try { $full = [IO.Path]::GetFullPath($Path) } catch { }
  $lp = if ($full.StartsWith('\\?\')) { $full } else { '\\?\' + $full }
  try { & cmd.exe /c rd /s /q "$lp" 2>$null | Out-Null } catch { }
  return (-not (Test-Path -LiteralPath $Path))
}
function Remove-BundleExpandResiduals([string]$TargetDir, [string]$Except = '') {
  # 0.4.111：历史 .bundle-expand-* 目录与台账登记路径都尝试重清；成功/失败都记日志，失败继续留台账。
  if ($TargetDir -and (Test-Path -LiteralPath $TargetDir)) {
    foreach ($d in @(Get-ChildItem -LiteralPath $TargetDir -Directory -Force -ErrorAction SilentlyContinue | Where-Object { $_.Name -like '.bundle-expand-*' })) {
      if ($Except -and $d.FullName -eq $Except) { continue }
      try {
        Remove-Item -LiteralPath $d.FullName -Recurse -Force -ErrorAction Stop
        if (Get-Command Say -ErrorAction SilentlyContinue) { Say ('已清理历史 .bundle-expand-* 残留：' + $d.FullName) }
        Remove-BundleExpandResidualEntry $d.FullName
      } catch {
        $why = $_.Exception.Message
        # 0.5.6-test.6：常规删除失败先走 \\?\ 超长路径兜底，删干净了就不必留台账
        if (Remove-TreeLongPathSafe $d.FullName) {
          if (Get-Command Say -ErrorAction SilentlyContinue) { Say ('已清理历史 .bundle-expand-* 残留（超长路径兜底）：' + $d.FullName) }
          Remove-BundleExpandResidualEntry $d.FullName
          continue
        }
        if (Get-Command Warn -ErrorAction SilentlyContinue) { Warn ('清理历史 .bundle-expand-* 残留失败，已记台账：' + $d.FullName + '（' + $why + '）') }
        Add-BundleExpandResidual $d.FullName $why
      }
    }
  }
  $ledger = Get-BundleResidualsLedgerPath
  if (-not (Test-Path -LiteralPath $ledger)) { return }
  $old = $null
  try { $old = [IO.File]::ReadAllText($ledger) | ConvertFrom-Json } catch { return }
  $list = if ($old -is [array]) { @($old) } elseif ($old -and $old.residuals) { @($old.residuals) } else { @() }
  foreach ($it in $list) {
    $p = if ($it) { [string]$it.path } else { '' }
    if (-not $p -or ($Except -and $p -eq $Except)) { continue }
    try {
      if (Test-Path -LiteralPath $p) { Remove-Item -LiteralPath $p -Recurse -Force -ErrorAction Stop }
      Remove-BundleExpandResidualEntry $p
      if (Get-Command Say -ErrorAction SilentlyContinue) { Say ('已清理台账中的历史残留：' + $p) }
    } catch {
      $why = $_.Exception.Message
      # 0.5.6-test.6：超长路径兜底重试，删干净就从台账移除
      if (Remove-TreeLongPathSafe $p) {
        Remove-BundleExpandResidualEntry $p
        if (Get-Command Say -ErrorAction SilentlyContinue) { Say ('已清理台账中的历史残留（超长路径兜底）：' + $p) }
        continue
      }
      if (Get-Command Warn -ErrorAction SilentlyContinue) { Warn ('台账残留再次清理失败，继续保留：' + $p + '（' + $why + '）') }
      Add-BundleExpandResidual $p $why
    }
  }
}
function Expand-BundlePackage([string]$PkgPath, [string]$TargetDir, [hashtable]$T = @{}) {
  $ErrorActionPreference = 'Stop'
  if (-not (Test-Path -LiteralPath $PkgPath)) { return 0 }
  if (-not (Test-Path -LiteralPath $TargetDir)) { New-Item -ItemType Directory -Path $TargetDir -Force | Out-Null }
  Remove-BundleExpandResiduals $TargetDir
  $tmp = Join-Path $TargetDir ('.bundle-expand-' + [guid]::NewGuid().ToString('N'))
  New-Item -ItemType Directory -Path $tmp -Force | Out-Null
  try {
    $tar = Get-BundleTarExe
    # 0.4.61（issue #4）：同一条 EAP 陷阱 —— 本函数开头就是 $ErrorActionPreference='Stop'，
    # 只要 tar 往 stderr 写一行提示，`2>&1` 就把它变成终止错误，解包整段被打死。
    # 这里同样只在 tar 调用期间放回 Continue，成败一律看 $LASTEXITCODE。
    $eapPrev = $ErrorActionPreference
    $ErrorActionPreference = 'Continue'
    try {
      $tf = & $tar -tf $PkgPath 2>&1 | ForEach-Object { if ($_ -is [string]) { $_ } }
    } finally { $ErrorActionPreference = $eapPrev }
    if ($LASTEXITCODE -ne 0) { throw ('tar 列包失败：exit=' + $LASTEXITCODE + ' pkg=' + $PkgPath) }
    foreach ($entry in @($tf)) {
      if ([string]::IsNullOrWhiteSpace($entry)) { continue }
      # 0.4.43：tar 整个 stage（用 .）打包时归档首条目是 './'（stage 根目录本身），
      # 它不是文件也不是越界路径，直接跳过；真正的 '..'/绝对路径/UNC 仍由 Get-BundleSafeJoin 拒绝。
      if ($entry -eq './' -or $entry -eq '.') { continue }
      if (-not (Get-BundleSafeJoin $tmp ([string]$entry))) {
        throw ('拒绝不安全 tar 条目：' + $entry)
      }
    }
    $eapPrev2 = $ErrorActionPreference
    $ErrorActionPreference = 'Continue'
    try {
      & $tar -xzf $PkgPath -C $tmp 2>&1 | ForEach-Object { if ($_ -is [System.Management.Automation.ErrorRecord]) { [string]$_.Exception.Message } }
    } finally { $ErrorActionPreference = $eapPrev2 }
    if ($LASTEXITCODE -ne 0) { throw ('tar 解包失败：exit=' + $LASTEXITCODE + ' pkg=' + $PkgPath) }

    $mtimeMap = $null
    $mtimePath = Join-Path $tmp '__bundle_mtimes.json'
    if (Test-Path -LiteralPath $mtimePath) {
      try { $mtimeMap = [IO.File]::ReadAllText($mtimePath) | ConvertFrom-Json } catch { $mtimeMap = $null }
    }

    $n = 0
    foreach ($f in @([IO.Directory]::EnumerateFiles($tmp, '*', [IO.SearchOption]::AllDirectories))) {
      $rel = Get-BundleRelPath $tmp $f
      if (-not $rel) { continue }
      if ($rel -eq '__bundle_mtimes.json') { continue }
      if (-not (Get-BundleSafeJoin $tmp $rel)) { throw ('拒绝不安全解包路径：' + $rel) }
      $dst = Get-BundleSafeJoin $TargetDir $rel
      if (-not $dst) { throw ('拒绝越界解包目标：' + $rel) }
      $dstDir = Split-Path -Parent $dst
      if (-not (Test-Path -LiteralPath $dstDir)) { New-Item -ItemType Directory -Path $dstDir -Force | Out-Null }
      try {
        Copy-Item -LiteralPath $f -Destination $dst -Force -ErrorAction Stop
      } catch {
        # 0.4.107：只降级 Defender 拦截；权限/占用/磁盘满等真实 IO 错误继续抛出。
        if (-not (Test-BundleDefenderBlock $_)) { throw }
        Add-BundleApplySkip $rel $TargetDir ([string]$_.Exception.Message) $dst
        continue
      }
      if ($mtimeMap) {
        $prop = $mtimeMap.PSObject.Properties[$rel]
        if ($prop) { try { Set-BundleUtcTicks $dst ([long]$prop.Value) } catch { } }
      }
      $n++
      [void]$script:BundleApplyLanded.Add($dst)
    }
    Remove-Item -LiteralPath $mtimePath -Force -ErrorAction SilentlyContinue
    return $n
  } finally {
    if (Test-Path -LiteralPath $tmp) {
      try {
        Remove-Item -LiteralPath $tmp -Recurse -Force -ErrorAction Stop
      } catch {
        $why = $_.Exception.Message
        if (Get-Command Warn -ErrorAction SilentlyContinue) { Warn ('清理 bundle 展开临时目录失败，已记残留台账：' + $tmp + '（' + $why + '）') }
        if (Get-Command Add-SyncNotice -ErrorAction SilentlyContinue) {
          Add-SyncNotice -Kind 'skipped' -Path $tmp -Reason ('bundle 展开临时目录清理失败，已记残留台账：' + $why)
        }
        Add-BundleExpandResidual $tmp $why
      }
    }
  }
}

# 9) 清理不再被 manifest 引用的旧包；每个 slot 按 LastWriteTime 保留最近 1 个历史包
function Remove-StaleBundles([string]$OutDir, [string]$KeepSlots) {
  if (-not (Test-Path -LiteralPath $OutDir)) { return 0 }
  $mf = Read-BundleManifest $OutDir
  $keep = @()
  if ($KeepSlots) { $keep = @($KeepSlots -split ',' | ForEach-Object { ([string]$_).Trim() } | Where-Object { $_ -ne '' }) }
  $referenced = @{}
  foreach ($p in $mf.bundles.PSObject.Properties) {
    $slot = $p.Name
    if ($keep.Count -gt 0 -and $keep -notcontains $slot) { continue }
    $entry = $p.Value
    if ($entry -and $entry.packages) {
      foreach ($pkg in @($entry.packages)) { $referenced[[string]$pkg.name] = $true }
    }
  }
  $all = @(Get-ChildItem -LiteralPath $OutDir -Filter 'bundle-*.tgz' -File)
  # 包名格式 bundle-<slot>-<seq>-<fingerprint12>.tgz，slot 段可能含 '-'，取首段之后到 fingerprint 前
  $bySlot = @{}
  foreach ($f in $all) {
    $name = $f.Name
    if ($referenced.ContainsKey($name)) { continue }
    $m = [regex]::Match($name, '^bundle-(.+)-\d{4}-[0-9a-fA-F]{12}\.tgz$')
    if (-not $m.Success) { continue }
    $slot = $m.Groups[1].Value
    if ($keep.Count -gt 0 -and $keep -notcontains $slot) { continue }
    if (-not $bySlot.ContainsKey($slot)) { $bySlot[$slot] = New-Object System.Collections.ArrayList }
    [void]$bySlot[$slot].Add($f)
  }
  $deleted = 0
  foreach ($slot in $bySlot.Keys) {
    $items = @($bySlot[$slot] | Sort-Object LastWriteTime -Descending)
    for ($i = 1; $i -lt $items.Count; $i++) {
      try { Remove-Item -LiteralPath $items[$i].FullName -Force; $deleted++ } catch { }
    }
  }
  return $deleted
}

# 10) 仓库总字节（含 .git，用于 Gitee 1GB 总量闸门）
function Get-BundleRepoBytes([string]$RepoRoot) {
  if (-not $RepoRoot -or -not (Test-Path -LiteralPath $RepoRoot)) { return [long]0 }
  $total = [long]0
  foreach ($f in @([IO.Directory]::EnumerateFiles($RepoRoot, '*', [IO.SearchOption]::AllDirectories))) {
    try { $fi=[IO.FileInfo]::new($f); $total += [long]$fi.Length } catch { }
  }
  return $total
}

# ---------------------------------------------------------------------------
# 11) capture 侧接入：判断一个工作区 slot 是否已被 bundle 接管、且指纹未变。
#     返回 [pscustomobject]@{ IsBundle; Fingerprint; Changed; Packages; Status }。
#     capture 主循环对 IsBundle 且 Status=active 且 Changed=false 的槽整槽跳过逐文件比对。
# ---------------------------------------------------------------------------
# 0.4.46：解出 manifest key。workspace 槽沿用纯名（向后兼容老仓库），
# 其它分区用 "<分区>:<槽名>"（如 plugin-data:xxx / extra:yyy），避免同名槽互相覆盖。
function Get-BundleManifestKey([string]$Partition, [string]$Slot) {
  if (-not $Partition -or $Partition -eq 'workspace') { return [string]$Slot }
  return ([string]$Partition + ':' + [string]$Slot)
}

# 0.4.46：bundle 输出目录。默认仍是 workspace\bundles（所有分区共用），
# 可通过 $BundleRoot 显式改到别的目录（保留扩展点）。
function Get-BundleOutDir([string]$RepoRoot, [string]$BundleRoot = '') {
  if ($BundleRoot) { return $BundleRoot }
  return (Join-Path $RepoRoot 'workspace\bundles')
}

function Test-BundleSlotCaptured([string]$RepoRoot, [string]$Slot, [string]$LocalPath, [string]$DshHome, [hashtable]$T, [string]$Partition = 'workspace') {
  $result = [pscustomobject]@{ IsBundle = $false; Fingerprint = ''; Changed = $true; Packages = @(); Status = ''; CodecVersion = ''; Files = 0; Bytes = [long]0 }
  if (-not (Test-BundleEnabled $T)) { return $result }
  $key = Get-BundleManifestKey $Partition $Slot
  # 手动黑名单：排除的槽永不走 bundle（0.4.46：支持带分区前缀 key 与最后一段名匹配）
  $excl = @()
  if ($T -and $T.Contains('bundle.excludeSlots')) { $excl = @($T['bundle.excludeSlots'] | ForEach-Object { [string]$_ }) }
  $slotLeaf = ([string]$Slot -split '[\\/]')[-1]
  if ($excl -contains $key -or $excl -contains $Slot -or ($slotLeaf -and $excl -contains $slotLeaf)) { return $result }
  if (-not $RepoRoot -or -not $LocalPath -or -not (Test-Path -LiteralPath $LocalPath)) { return $result }
  $outDir = Get-BundleOutDir $RepoRoot ''
  $mf = Read-BundleManifest $outDir
  $entry = $null
  if ($mf.bundles -and $mf.bundles.PSObject.Properties[$key]) { $entry = $mf.bundles.PSObject.Properties[$key].Value }
  if (-not $entry) { return $result }
  $result.IsBundle = $true
  $result.Status = [string]$entry.status
  $result.CodecVersion = [string]$entry.codecVersion
  # 0.4.108：指纹一致仍须检查 codecVersion；旧包是宽松 UTF8/CRLF 归一时代的损坏产物，必须重抓重建。
  $fp = Get-DirFingerprint $LocalPath (Get-BundleSlotCachePath $DshHome $key) $T $key
  $result.Fingerprint = $fp.Fingerprint
  $result.Changed = (([string]$entry.fingerprint -ne $fp.Fingerprint) -or ($result.CodecVersion -ne $script:BundleCodecVersion))
  $result.Packages = @($entry.packages)
  $result.Files = $fp.Files
  $result.Bytes = $fp.Bytes
  return $result
}

# 判定本机源目录是否值得打成 bundle（只枚举计数，不算哈希；达到 minFiles 即 True）
# 0.4.46：$Slot 支持带分区前缀 key（如 plugin-data:xxx），白/黑名单按「完整 key / 纯槽名 / 最后一段」三种口径匹配
function Test-BundleCandidatePath([string]$LocalPath, [hashtable]$T, [string]$Slot = '') {
  if (-not $LocalPath -or -not (Test-Path -LiteralPath $LocalPath)) { return $false }
  $excl = @()
  if ($T -and $T.Contains('bundle.excludeSlots')) { $excl = @($T['bundle.excludeSlots'] | ForEach-Object { [string]$_ }) }
  $incl = @()
  if ($T -and $T.Contains('bundle.includeSlots')) { $incl = @($T['bundle.includeSlots'] | ForEach-Object { [string]$_ }) }
  $slotLeaf = ([string]$Slot -split '[\\/:]')[-1]
  $slotNoPrefix = ([string]$Slot -split ':', 2)[-1]
  $hitExcl = ($Slot -and ($excl -contains $Slot -or $excl -contains $slotNoPrefix -or ($slotLeaf -and $excl -contains $slotLeaf)))
  if ($hitExcl) { return $false }
  # 手动白名单：强制分包的槽直接 True（跳过文件数门槛）
  if ($Slot -and ($incl -contains $Slot -or $incl -contains $slotNoPrefix -or ($slotLeaf -and $incl -contains $slotLeaf))) { return $true }
  $min = Get-BundleNum $T 'bundle.minFiles' 2000
  $n = 0
  try {
    foreach ($f in [IO.Directory]::EnumerateFiles($LocalPath, '*', [IO.SearchOption]::AllDirectories)) {
      $n++
      if ($n -ge $min) { return $true }
    }
  } catch { }
  return $false
}

# 把某槽切成 active（删除仓库里的逐文件副本，只留包）；rollbackRef 供人工回退。
# 0.4.46：$Partition 决定 manifest key；$RepoSlotDir 指定要删除的逐文件副本目录（缺省仍按 workspace 推导）。
function Set-BundleSlotActive([string]$RepoRoot, [string]$Slot, [string]$RollbackRef = '', [string]$Partition = 'workspace', [string]$RepoSlotDir = '') {
  $outDir = Get-BundleOutDir $RepoRoot ''
  $key = Get-BundleManifestKey $Partition $Slot
  $mf = Read-BundleManifest $outDir
  if (-not $mf.bundles -or -not $mf.bundles.PSObject.Properties[$key]) { return 0 }
  $entry = $mf.bundles.PSObject.Properties[$key].Value
  $pkgs = @($entry.packages)
  Write-BundleManifest $outDir $key ([string]$entry.fingerprint) $pkgs 'active' $RollbackRef | Out-Null
  # 删除逐文件副本（包在 workspace\bundles\，不受影响）
  $dstSlot = $RepoSlotDir
  if (-not $dstSlot) { $dstSlot = Join-Path (Join-Path $RepoRoot 'workspace') $Slot }
  $deleted = 0
  if (Test-Path -LiteralPath $dstSlot) {
    try { Remove-Item -LiteralPath $dstSlot -Recurse -Force; $deleted = 1 } catch { }
  }
  return $deleted
}

# 0.4.94：bundle 包恢复入库（方案1）。仓库 .gitignore 固定规则改为
#   workspace/bundles/* + !workspace/bundles/bundle-manifest.json + !workspace/bundles/bundle-*.tgz
# 通配放行所有 bundle 包，不再需要逐包写白名单；本函数保留签名改为 no-op，
# 防止旧调用点报命令不存在。仓库根目录下 runtime 里的本文件由 sync.ps1 骨架同步刷新。
function Ensure-BundlePackageTracked([string]$RepoRoot, $PackageNames) {
  return 0
}

# 12) capture 侧：把候选大目录打成包并更新 manifest（active）。首次迁移时可传 migrating。
# 0.4.46：$Partition 决定 manifest key，包名带分区前缀，缓存索引用完整 key 避免同名冲突。
#        $FingerprintPath 可选：指纹源目录（缺省=打包源 $LocalPath）。plugin-data/extra 用「本机源目录算指纹、
#        仓库侧归一化目录打包」分离，避免 autoRelease 后逐文件副本被反复写回又删除。
function Sync-BundleSlot([string]$RepoRoot, [string]$Slot, [string]$LocalPath, [string]$DshHome, [hashtable]$T, [string]$Status = 'active', [string]$RollbackRef = '', [string]$Partition = 'workspace', [string]$FingerprintPath = '') {
  $outDir = Get-BundleOutDir $RepoRoot ''
  if (-not (Test-Path -LiteralPath $outDir)) { New-Item -ItemType Directory -Path $outDir -Force | Out-Null }
  if (-not (Test-BundleEnabled $T)) { return $null }
  $targetMB = Get-BundleNum $T 'bundle.targetMB' 80
  $hardMB = Get-BundleNum $T 'bundle.hardMB' 94
  $key = Get-BundleManifestKey $Partition $Slot
  $fpPath = if ($FingerprintPath) { $FingerprintPath } else { $LocalPath }
  $fp = Get-DirFingerprint $fpPath (Get-BundleSlotCachePath $DshHome $key) $T $key
  # 0.4.46: 指纹未变且 manifest 已有该 key → 复用已有包，不重复 tar。
  # 这让 plugin-data/extra 每轮都能安全调用（源目录变化会先经逐文件同步落到仓库侧目录，反映到指纹）。
  $mfNow = Read-BundleManifest $outDir
  if ($mfNow.bundles -and $mfNow.bundles.PSObject.Properties[$key]) {
    $prev = $mfNow.bundles.PSObject.Properties[$key].Value
    if ($prev -and $prev.packages -and ([string]$prev.fingerprint -eq $fp.Fingerprint) -and ([string]$prev.codecVersion -eq $script:BundleCodecVersion)) {
      # 0.4.81：缓存命中也要保证白名单在（升级前漏加过的组，重跑一次即可自愈）
      Ensure-BundlePackageTracked $RepoRoot @($prev.packages | ForEach-Object { [string]$_.name }) | Out-Null
      # 0.4.82: 清理历史遗留 stale 包（指纹变化后旧包不自动删，实测累积 901MB 撑爆 Gitee 配额）
      Remove-StaleBundles $outDir '' | Out-Null
      return [pscustomobject]@{ Slot = $Slot; Key = $key; Partition = $Partition; Fingerprint = $fp.Fingerprint; Packages = @($prev.packages); ChangedFiles = 0; ReusedFiles = $fp.Files; ElapsedMs = $fp.ElapsedMs; Cached = $true; CodecVersion = $script:BundleCodecVersion }
    }
  }
  # 0.4.61（issue #4）：单包失败不再打死整次 push。sync.ps1 的 bundle 段是"能打就打，
  # 打不出来退回逐文件"，所以这里 catch 住返回 $null，由调用方回退。
  $pkgs = @()
  try { $pkgs = @(New-BundlePackages $LocalPath $outDir $key $fp.Fingerprint $targetMB $hardMB) }
  catch {
    if (Get-Command Add-SyncNotice -ErrorAction SilentlyContinue) {
      Add-SyncNotice -Kind 'skipped' -Path $Slot -Reason ('bundle 打包失败，本槽退回逐文件同步：' + [string]$_.Exception.Message)
    }
    return $null
  }
  if ($pkgs.Count -eq 0) { return $null }
  Write-BundleManifest $outDir $key $fp.Fingerprint $pkgs $Status $RollbackRef $script:BundleCodecVersion | Out-Null
  # 0.4.81：新包落盘后立即放行 .gitignore，确保 git add -A 能把它们收进索引并 push。
  # 0.4.82: 新包落盘后清理旧指纹包，避免每次指纹变化累积一份完整副本（撑爆 Gitee 1GB 配额）
  $staleRemoved = Remove-StaleBundles $outDir ''
  if ($staleRemoved -gt 0 -and (Get-Command Add-SyncNotice -ErrorAction SilentlyContinue)) {
    Add-SyncNotice -Kind 'skipped' -Path $Slot -Reason ('已清理 {0} 个过期 bundle 包，避免仓库配额膨胀' -f $staleRemoved)
  }
  $allowed = Ensure-BundlePackageTracked $RepoRoot @($pkgs | ForEach-Object { [string]$_.name })
  if ($allowed -gt 0 -and (Get-Command Add-SyncNotice -ErrorAction SilentlyContinue)) {
    Add-SyncNotice -Kind 'skipped' -Path $Slot -Reason ('已自动放行 {0} 个 bundle 包的 .gitignore 白名单' -f $allowed)
  }
  return [pscustomobject]@{ Slot = $Slot; Key = $key; Partition = $Partition; Fingerprint = $fp.Fingerprint; Packages = @($pkgs); ChangedFiles = $fp.ChangedFiles; ReusedFiles = $fp.ReusedFiles; ElapsedMs = $fp.ElapsedMs; Cached = $false; CodecVersion = $script:BundleCodecVersion }
}

# 13) apply 侧通用解包：按分区把某槽的所有 bundle 包还原到 $TargetDir。
#     返回 $null 表示该槽没有 bundle 条目（调用方走逐文件还原）；
#     否则返回 [pscustomobject]@{ Files; Bad; Packages }。
# 0.4.46：新增，plugin-data/extra 与 workspace 共用，key 由分区 + 槽名推导。
function Expand-BundlePartition([string]$RepoRoot, [string]$Partition, [string]$Slot, [string]$TargetDir, $T = $null) {
  if (-not $T) { $T = Get-SyncToggles '' }
  $outDir = Get-BundleOutDir $RepoRoot ''
  $key = Get-BundleManifestKey $Partition $Slot
  $mf = Read-BundleManifest $outDir
  if (-not $mf.bundles -or -not $mf.bundles.PSObject.Properties[$key]) { return $null }
  $entry = $mf.bundles.PSObject.Properties[$key].Value
  if (-not $entry -or -not $entry.packages) { return $null }
  $extracted = 0
  $badPkg = 0
  foreach ($pkg in @($entry.packages)) {
    $pkgPath = Join-Path $outDir ([string]$pkg.name)
    if (-not (Test-BundlePackage $pkgPath ([string]$pkg.sha256))) { $badPkg++; continue }
    $extracted += Expand-BundlePackage $pkgPath $TargetDir $T
  }
  return [pscustomobject]@{ Files = $extracted; Bad = $badPkg; Packages = @($entry.packages).Count }
}

# 私有 helper：读 bundle 开关值。避免覆盖 dsh-sync-common.ps1 的 Test-SyncToggle/Get-SyncToggleNum。
# $T 来自 Get-SyncToggles（含全部默认值），所以 key 一定在；单独点源 smoke test 时用 fallback。
function Test-BundleEnabled([hashtable]$T) {
  if ($T -and $T.Contains('bundle.enabled')) { return [bool]$T['bundle.enabled'] }
  if (Get-Command Test-SyncToggle -ErrorAction SilentlyContinue) { return (Test-SyncToggle $T 'bundle.enabled') }
  # 0.4.84：bundle 默认关闭（opt-in），单独点源 smoke test 时也按关闭处理。
  return $false
}
function Get-BundleNum([hashtable]$T, [string]$Id, [int]$Fallback) {
  if ($T -and $T.Contains($Id)) {
    $v = 0
    if ([int]::TryParse([string]$T[$Id], [ref]$v)) { return $v }
  }
  return $Fallback
}
