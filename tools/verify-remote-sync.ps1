<#
.SYNOPSIS
    Remote machine sync verification script (PowerShell version)
    Checks if another machine's dsh-config-sync sync is complete and correct

.DESCRIPTION
    Verifies another machine's dsh-config-sync sync status after running sync.
    Focuses on 0.4.34 fixes: JSON validity, token expansion, version consistency.

.PARAMETER DshHome
    DSH_HOME path, default $env:USERPROFILE\.dsh

.PARAMETER RepoPath
    Sync repository path, default $DshHome\config-sync

.PARAMETER Verbose
    Show detailed output

.EXAMPLE
    .\verify-remote-sync.ps1

.EXAMPLE
    .\verify-remote-sync.ps1 -DshHome "C:\Users\xxx\.dsh" -RepoPath "C:\Users\xxx\.dsh\config-sync" -Verbose

.NOTES
    Exit codes: 0=all pass, 1=has failures, 2=script error
    Works with PowerShell 5.1+
#>

[CmdletBinding()]
param(
    [string]$DshHome = "$env:USERPROFILE\.dsh",
    [string]$RepoPath = "$DshHome\config-sync",
    [switch]$Verbose
)

# ============ Constants ============
$EXPECTED_VERSION = '0.4.34'
$EXPECTED_PLUGIN_VERSION = '0.4.34'

# Critical paths to check (ASCII only to avoid encoding issues)
$CRITICAL_PATHS = @{
    mnemon = @{
        'runtime/memories.json'        = @{ type='json'; required=$true; desc='Runtime memory' }
        'runtime/config.json'          = @{ type='json'; required=$false; desc='Runtime config' }
        'runtime/runtime-note.txt'     = @{ type='text'; required=$false; desc='Runtime note' }
        'documents/notes/readme.md'    = @{ type='text'; required=$false; desc='Document note' }
        'documents/dsh-path.json'      = @{ type='json'; required=$true; desc='DSH path record' }
        'data/store.bin'               = @{ type='binary'; required=$false; desc='Binary storage' }
        'skills/trajectories/'         = @{ type='dir'; required=$true; desc='Skill trajectories dir' }
        'skills/versions/'             = @{ type='dir'; required=$true; desc='Skill versions dir' }
        'skills/evals.json'            = @{ type='json'; required=$true; desc='Skill evaluations' }
        'skills/ledger.json'           = @{ type='json'; required=$true; desc='Skill ledger' }
        'skills/preferences.json'      = @{ type='json'; required=$true; desc='Skill preferences' }
        'skills/auto-adoption-budget.json' = @{ type='json'; required=$true; desc='Auto adoption budget' }
        'skills/market/'               = @{ type='dir'; required=$true; desc='Skill market dir' }
        'state/memory-providers.json'  = @{ type='json'; required=$true; desc='Memory providers state' }
        'data/.dsh-memory-bodies.json' = @{ type='json'; required=$true; desc='Memory bodies metadata' }
    }
    pluginData = @{
        'dsh-pet/logs.txt'         = @{ type='text'; required=$false; desc='Pet logs' }
        'dsh-purge/desktop-install.txt' = @{ type='text'; required=$false; desc='Purge install record' }
        'dsh-purge/last-cwd.txt'   = @{ type='text'; required=$false; desc='Last working dir' }
        'dsh-windows-mcp/'         = @{ type='dir'; required=$true; desc='Windows MCP data' }
        'integrations/'            = @{ type='dir'; required=$false; desc='Integration data' }
        'redteam/'                 = @{ type='dir'; required=$false; desc='Redteam data' }
        'task-board/'              = @{ type='dir'; required=$false; desc='Task board' }
    }
    settings = @{
        'dsh-workspaces.json'       = @{ type='json'; required=$true; desc='Workspace config' }
        'dsh-qq-workspaces.json'    = @{ type='json'; required=$false; desc='QQ workspace' }
        'redteam-preset-declare.json' = @{ type='json'; required=$false; desc='Redteam preset' }
    }
    profile = @{
        'package.json'     = @{ type='json'; required=$true; desc='Profile package' }
        'cordis.patch.yml' = @{ type='yaml'; required=$true; desc='Cordis patch config' }
        'pnpm-lock.yaml'   = @{ type='yaml'; required=$true; desc='pnpm lock file' }
    }
    skills = @{
        'e2e-skill/SKILL.md' = @{ type='text'; required=$false; desc='E2E skill doc' }
    }
}

# Bare token check patterns
$BAD_TOKEN_PATTERNS = @(
    @{ pattern = '\{\{DSH_HOME\}\}(?![\\/])'; name = 'bare DSH_HOME token' }
    @{ pattern = '\{\{APP_ROOT\}\}(?![\\/])';  name = 'bare APP_ROOT token' }
    @{ pattern = '\{\{WORKSPACE_HOME\}\}(?![\\/])'; name = 'bare WORKSPACE_HOME token' }
)

# ============ Result Collection ============
$script:results = @{
    passed = 0
    failed = 0
    warnings = 0
    details = @()
}

function Write-Log {
    param([string]$Message, [ValidateSet('info','ok','error','warn')][string]$Type = 'info')
    $prefix = switch ($Type) {
        'ok'    { 'OK: ' }
        'error' { 'ERROR: ' }
        'warn'  { 'WARN: ' }
        default { 'INFO: ' }
    }
    Write-Host "$prefix$Message"
}

function Record-Result {
    param([bool]$Passed, [string]$Message, [string]$Type = 'info')
    if ($Passed) {
        $script:results.passed++
        Write-Host "OK: $Message"
    } else {
        $script:results.failed++
        Write-Host "ERROR: $Message"
    }
    $script:results.details += @{ passed=$Passed; message=$Message; type=$Type }
}

function Test-JsonValid {
    param([string]$File, [string]$Label)
    try {
        $content = Get-Content -LiteralPath $File -Raw -Encoding UTF8
        $json = $content | ConvertFrom-Json -ErrorAction Stop
        return @{ ok=$true; data=$json; raw=$content }
    } catch {
        return @{ ok=$false; error=$_.Exception.Message; raw=(Get-Content -LiteralPath $File -Raw -Encoding UTF8) }
    }
}

function Test-NoBadTokens {
    param([string]$File, [string]$Label)
    $content = Get-Content -LiteralPath $File -Raw -Encoding UTF8
    $bad = @()
    foreach ($p in $BAD_TOKEN_PATTERNS) {
        if ($content -match $p.pattern) { $bad += $p.name }
    }
    if ($bad.Count -gt 0) {
        $badList = $bad -join ', '
        $msg = "$Label: found bare tokens: $badList"
        return @{ ok=$false; msg=$msg }
    }
    return @{ ok=$true }
}

function Get-DirectoryFiles {
    param([string]$Root)
    if (-not (Test-Path -LiteralPath $Root)) { return @() }
    $files = @()
    $stack = @($Root)
    while ($stack.Count -gt 0) {
        $dir = $stack.Pop()
        try {
            $entries = Get-ChildItem -LiteralPath $dir -Force -ErrorAction SilentlyContinue
            foreach ($e in $entries) {
                if ($e.PSIsContainer) { $stack += $e.FullName }
                else { $files += $e.FullName }
            }
        } catch { }
    }
    return $files
}

# ============ Main Logic ============
try {
    Write-Host "=== Remote Sync Verification v$EXPECTED_VERSION (PowerShell) ==="
    Write-Host "DSH_HOME: $DshHome"
    Write-Host "REPO:     $RepoPath"
    Write-Host ""

    # 1. Plugin version check
    Write-Host "--- 1. Plugin Version Check ---"
    $pluginPkg = Join-Path $DshHome 'profiles\desktop\node_modules\dsh-config-sync-plugin\package.json'
    if (Test-Path -LiteralPath $pluginPkg) {
        $r = Test-JsonValid $pluginPkg 'Plugin package.json'
        if ($r.ok) {
            if ($r.data.version -eq $EXPECTED_PLUGIN_VERSION) {
                Record-Result $true "Plugin version correct: $($r.data.version)"
            } else {
                Record-Result $false "Plugin version mismatch: expected $EXPECTED_PLUGIN_VERSION, got $($r.data.version)"
            }
        } else {
            Record-Result $false "Plugin package.json read failed: $($r.error)"
        }
    } else {
        Record-Result $false "Plugin package.json not found: $pluginPkg"
    }

    # 2. Repo version check
    Write-Host ""
    Write-Host "--- 2. Repo Version Check ---"
    $versionJson = Join-Path $RepoPath 'version.json'
    if (Test-Path -LiteralPath $versionJson) {
        $r = Test-JsonValid $versionJson 'Repo version.json'
        if ($r.ok) {
            if ($r.data.version -eq $EXPECTED_VERSION) {
                Record-Result $true "Repo version correct: $($r.data.version)"
            } else {
                Record-Result $false "Repo version mismatch: expected $EXPECTED_VERSION, got $($r.data.version)"
            }
        } else {
            Record-Result $false "Repo version.json read failed: $($r.error)"
        }
    } else {
        Record-Result $false "Repo version.json not found: $versionJson"
    }

    # 3. mnemon core data
    Write-Host ""
    Write-Host "--- 3. Mnemon Core Data Integrity ---"
    $mnemonRoot = Join-Path $RepoPath 'mnemon'
    if (-not (Test-Path -LiteralPath $mnemonRoot)) {
        Record-Result $false "mnemon directory not found: $mnemonRoot"
    } else {
        foreach ($rel in $CRITICAL_PATHS.mnemon.Keys) {
            $meta = $CRITICAL_PATHS.mnemon[$rel]
            $full = Join-Path $mnemonRoot $rel
            if (-not (Test-Path -LiteralPath $full)) {
                if ($meta.required) {
                    Record-Result $false "mnemon missing required: $rel ($($meta.desc))"
                } else {
                    Record-Result $true "mnemon optional missing (ok): $rel ($($meta.desc))" 'warn'
                    $script:results.warnings++
                }
                continue
            }
            $stat = Get-Item -LiteralPath $full
            if ($stat.PSIsContainer) {
                $files = @(Get-ChildItem -LiteralPath $full -Force -ErrorAction SilentlyContinue)
                if ($files.Count -eq 0) {
                    Record-Result $false "mnemon dir empty: $rel ($($meta.desc))"
                } else {
                    Record-Result $true "mnemon dir non-empty: $rel ($($files.Count) items)"
                }
            } elseif ($meta.type -eq 'json') {
                $jc = Test-JsonValid $full "mnemon/$rel"
                if (-not $jc.ok) {
                    Record-Result $false "mnemon JSON syntax error: $rel - $($jc.error)"
                } else {
                    Record-Result $true "mnemon JSON syntax OK: $rel"
                }
                $tc = Test-NoBadTokens $full "mnemon/$rel"
                if (-not $tc.ok) { Record-Result $false $tc.msg }
                else { Record-Result $true "mnemon no bare tokens: $rel" }
            } elseif ($meta.type -eq 'text') {
                $tc = Test-NoBadTokens $full "mnemon/$rel"
                if (-not $tc.ok) { Record-Result $false $tc.msg }
                else { Record-Result $true "mnemon text no bare tokens: $rel" }
            }
        }
    }

    # 4. plugin-data
    Write-Host ""
    Write-Host "--- 4. Plugin-data Integrity ---"
    $pluginDataRoot = Join-Path $RepoPath 'plugin-data'
    if (-not (Test-Path -LiteralPath $pluginDataRoot)) {
        Record-Result $false "plugin-data directory not found: $pluginDataRoot"
    } else {
        $manifestPath = Join-Path $pluginDataRoot 'manifest.json'
        $mf = Test-JsonValid $manifestPath 'plugin-data manifest'
        if ($mf.ok) {
            Record-Result $true "plugin-data manifest syntax OK"
            if ($mf.data.slots) { Record-Result $true "plugin-data slots: $($mf.data.slots.Count)" }
        } else {
            Record-Result $false "plugin-data manifest syntax error: $($mf.error)"
        }
        foreach ($rel in $CRITICAL_PATHS.pluginData.Keys) {
            $meta = $CRITICAL_PATHS.pluginData[$rel]
            $full = Join-Path $pluginDataRoot $rel
            if (-not (Test-Path -LiteralPath $full)) {
                if ($meta.required) { Record-Result $false "plugin-data missing required: $rel ($($meta.desc))" }
                else { Record-Result $true "plugin-data optional missing (ok): $rel" 'warn'; $script:results.warnings++ }
                continue
            }
            if ($meta.type -eq 'json') {
                $jc = Test-JsonValid $full "plugin-data/$rel"
                if (-not $jc.ok) { Record-Result $false "plugin-data JSON error: $rel - $($jc.error)" }
                else { Record-Result $true "plugin-data JSON OK: $rel" }
            }
        }
    }

    # 5. settings
    Write-Host ""
    Write-Host "--- 4. Settings Config ---"
    $settingsRoot = Join-Path $RepoPath 'settings'
    if (Test-Path -LiteralPath $settingsRoot) {
        foreach ($rel in $CRITICAL_PATHS.settings.Keys) {
            $meta = $CRITICAL_PATHS.settings[$rel]
            $full = Join-Path $settingsRoot $rel
            if (Test-Path -LiteralPath $full) {
                if ($meta.type -eq 'json') {
                    $jc = Test-JsonValid $full "settings/$rel"
                    if (-not $jc.ok) { Record-Result $false "settings JSON error: $rel - $($jc.error)" }
                    else { Record-Result $true "settings JSON OK: $rel" }
                } else { Record-Result $true "settings file exists: $rel" }
            } elseif ($meta.required) {
                Record-Result $false "settings missing required: $rel ($($meta.desc))"
            }
        }
    } else {
        Record-Result $false "settings directory not found"
    }

    # 5. profile
    Write-Host ""
    Write-Host "--- 5. Profile Core ---"
    $profileRoot = Join-Path $RepoPath 'profile'
    if (Test-Path -LiteralPath $profileRoot) {
        foreach ($rel in $CRITICAL_PATHS.profile.Keys) {
            $meta = $CRITICAL_PATHS.profile[$rel]
            $full = Join-Path $profileRoot $rel
            if (Test-Path -LiteralPath $full) {
                Record-Result $true "profile file exists: $rel"
                if ($meta.type -eq 'json') {
                    $jc = Test-JsonValid $full "profile/$rel"
                    if (-not $jc.ok) { Record-Result $false "profile JSON error: $rel - $($jc.error)" }
                }
            } elseif ($meta.required) {
                Record-Result $false "profile missing required: $rel ($($meta.desc))"
            }
        }
    } else {
        Record-Result $false "profile directory not found"
    }

    # 6. Local mnemon runtime data
    Write-Host ""
    Write-Host "--- 5. Local Mnemon Runtime Data ---"
    $localMnemonRuntime = Join-Path $DshHome 'mnemon\runtime'
    if (Test-Path -LiteralPath $localMnemonRuntime) {
        $localMemories = Join-Path $localMnemonRuntime 'memories.json'
        if (Test-Path -LiteralPath $localMemories) {
            $jc = Test-JsonValid $localMemories 'Local memories.json'
            if (-not $jc.ok) { Record-Result $false "Local memories.json JSON error: $($jc.error)" }
            else {
                Record-Result $true "Local memories.json JSON OK"
                $tc = Test-NoBadTokens $localMemories 'Local memories.json'
                if (-not $tc.ok) { Record-Result $false $tc.msg }
                else { Record-Result $true "Local memories.json no bare tokens" }
            }
        }
        $localSkills = Join-Path $DshHome 'mnemon\skills'
        if (Test-Path -LiteralPath $localSkills) {
            $evals = Join-Path $localSkills 'evals.json'
            if (Test-Path -LiteralPath $evals) {
                $jc = Test-JsonValid $evals 'Local evals.json'
                if (-not $jc.ok) { Record-Result $false "Local evals.json JSON error: $($jc.error)" }
                else { Record-Result $true "Local evals.json JSON OK" }
            }
            $ledger = Join-Path $localSkills 'ledger.json'
            if (Test-Path -LiteralPath $ledger) {
                $jc = Test-JsonValid $ledger 'Local ledger.json'
                if (-not $jc.ok) { Record-Result $false "Local ledger.json JSON error: $($jc.error)" }
                else { Record-Result $true "Local ledger.json JSON OK" }
            }
        }
    } else {
        Record-Result $false "Local mnemon/runtime directory not found"
    }

    # Summary
    Write-Host ""
    Write-Host "=== Verification Summary ==="
    Write-Host "Passed: $($script:results.passed)"
    Write-Host "Failed: $($script:results.failed)"
    Write-Host "Warnings: $($script:results.warnings)"

    if ($script:results.failed -gt 0) {
        Write-Host ""
        Write-Host "Failure Details:" -ForegroundColor Red
        foreach ($d in $script:results.details) {
            if (-not $d.passed) { Write-Host "  - $($d.message)" -ForegroundColor Red }
        }
        exit 1
    } else {
        Write-Host ""
        Write-Host "All critical checks passed, sync looks good!" -ForegroundColor Green
        exit 0
    }
} catch {
    Write-Error "Verification script error: $($_.Exception.Message)"
    exit 2
}