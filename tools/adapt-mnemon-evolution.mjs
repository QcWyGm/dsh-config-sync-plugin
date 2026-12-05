#!/usr/bin/env node
// adapt-mnemon-evolution.mjs — 0.4.58
//
// 跨机同步后，mnemon 技能进化台账（<AppRoot>/mnemon/skills/ledger.json）里的
// 项目级更新建议（skillKey=project-*，origin.path / origin.workspace 是源机绝对路径）
// 在目标机无法被 dsh-mnemon-source-skills 解析：后端 original() 用 origin.workspace
// 加载技能 catalog，并要求 resolve(c.path) === resolve(origin.path) 精确匹配；
// 目标机盘符/工作区不同（如源机 G:\DeepSeekHarness、目标机 D:\DeepSeekHarness），
// 匹配失败返回 resolution="missing"，进化页就显示
// 「原技能文件已删除、移动或无法读取」(evolution.skillGone) 黄条。
//
// 本脚本在 apply 还原 mnemon 之后运行：对「本机 origin.path 确实不存在」的
// pending 项目级 update 建议做确定性降级 —— status 置为 dismissed（记录与证据
// 保留、可逆），并把关联的 ready 草案置为 discarded（与 mnemon 插件
// dismissSuggestion 的联动行为一致）。改动前把原 ledger 备份到
// <DshHome>/backups/mnemon-cross-machine-<时间戳>/skills/ledger.json。
//
// 只改 ledger.json 一个文件，不删除任何技能/证据；user-dsh 建议默认不动
// （两机 ~/.dsh/skills 路径一致、通常可移植），加 --include-user 可一并处理。
//
// 用法：
//   node adapt-mnemon-evolution.mjs --ledger=<path-to-ledger.json> [--dry-run]
//       [--dsh-home=<DshHome>] [--backup-dir=<dir>] [--app-root=<AppRoot>]
//       [--include-user] [--no-drafts] [--out=<result.json>]
//   或 --mnemon-dir=<mnemon 目录>（ledger = <dir>/skills/ledger.json）
//
// 退出码：0 成功（含 dry-run / 无候选）；2 参数错误 / JSON 损坏 / IO 失败。

import fs from 'node:fs'
import path from 'node:path'

const VERSION = '0.4.58'

function parseArgs(argv) {
  const opts = {
    dryRun: false, includeUser: false, drafts: true,
    ledger: '', mnemonDir: '', dshHome: '', backupDir: '', appRoot: '', out: ''
  }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--dry-run') opts.dryRun = true
    else if (a === '--include-user') opts.includeUser = true
    else if (a === '--no-drafts') opts.drafts = false
    else if (a === '--help' || a === '-h') opts.help = true
    else if (a.startsWith('--')) {
      const eq = a.indexOf('=')
      let key, val
      if (eq >= 0) { key = a.slice(2, eq); val = a.slice(eq + 1) }
      else {
        key = a.slice(2)
        val = (i + 1 < argv.length && !argv[i + 1].startsWith('--')) ? argv[++i] : ''
      }
      if (key === 'ledger') opts.ledger = val
      else if (key === 'mnemon-dir') opts.mnemonDir = val
      else if (key === 'dsh-home') opts.dshHome = val
      else if (key === 'backup-dir') opts.backupDir = val
      else if (key === 'app-root') opts.appRoot = val
      else if (key === 'out') opts.out = val
    }
  }
  return opts
}

function emit(result, outPath) {
  const text = JSON.stringify(result, null, 2)
  if (outPath) {
    try {
      fs.mkdirSync(path.dirname(outPath), { recursive: true })
      fs.writeFileSync(outPath, text, 'utf8')
    } catch { /* 结果文件写失败不影响 stdout */ }
  }
  process.stdout.write(text + '\n')
}

function fail(message, code, outPath) {
  emit({ ok: false, error: message, code: code || 2, version: VERSION }, outPath)
  process.exit(code || 2)
}

function isFile(p) {
  try { return fs.existsSync(p) && fs.statSync(p).isFile() } catch { return false }
}

function stamp() {
  const d = new Date()
  const p = (n) => String(n).padStart(2, '0')
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`
}

function main() {
  const opts = parseArgs(process.argv.slice(2))
  if (opts.help) {
    emit({
      ok: true, version: VERSION, help: true,
      usage: 'node adapt-mnemon-evolution.mjs --ledger=<ledger.json> [--dry-run] [--dsh-home=] [--backup-dir=] [--include-user] [--no-drafts] [--out=]'
    }, opts.out)
    return
  }

  let ledgerPath = opts.ledger
  if (!ledgerPath && opts.mnemonDir) ledgerPath = path.join(opts.mnemonDir, 'skills', 'ledger.json')
  if (!ledgerPath) fail('缺少 --ledger 或 --mnemon-dir', 2, opts.out)
  if (!isFile(ledgerPath)) fail(`ledger 不存在：${ledgerPath}`, 2, opts.out)

  let ledger
  try {
    ledger = JSON.parse(fs.readFileSync(ledgerPath, 'utf8'))
  } catch (e) {
    fail(`ledger JSON 解析失败：${e.message}`, 2, opts.out)
  }
  if (!ledger || typeof ledger !== 'object' || !Array.isArray(ledger.suggestions)) {
    fail('ledger 结构异常：缺少 suggestions 数组', 2, opts.out)
  }

  const nowIso = new Date().toISOString()
  const suggestions = ledger.suggestions
  const drafts = Array.isArray(ledger.drafts) ? ledger.drafts : []
  const adapted = []
  const skipped = []

  for (const s of suggestions) {
    if (!s || typeof s !== 'object') continue
    const id = String(s.id || '')
    const skillName = String(s.skillName || '')
    const skillKey = String(s.skillKey || '')
    const skip = (reason) => skipped.push({ id, skillName, skillKey, reason })

    if (s.status !== 'pending') { skip('not-pending:' + String(s.status)); continue }
    if (s.action !== 'update') { skip('not-update:' + String(s.action)); continue }
    const isProject = skillKey.startsWith('project-')
    const isUser = skillKey.startsWith('user-')
    if (!isProject && !(opts.includeUser && isUser)) { skip('scope-not-target:' + skillKey); continue }

    const origin = s.origin
    if (!origin || typeof origin !== 'object' || typeof origin.path !== 'string' || !origin.path) {
      skip('no-origin')
      continue
    }

    const originPath = path.resolve(origin.path)
    if (isFile(originPath)) { skip('origin-path-exists'); continue }

    // 悬空：origin.path 在本机不存在（跨机盘符/工作区差异的确定性特征）
    const originWorkspace = typeof origin.workspace === 'string' ? origin.workspace : ''
    const workspaceExists = originWorkspace ? fs.existsSync(originWorkspace) : false

    // 关联 ready 草案（与 mnemon dismissSuggestion 联动一致）
    const willDiscardDrafts = []
    if (opts.drafts) {
      for (const d of drafts) {
        if (d && d.suggestionId === id && d.status === 'ready') {
          willDiscardDrafts.push(String(d.id || ''))
        }
      }
    }

    if (!opts.dryRun) {
      s.status = 'dismissed'
      s.updatedAt = nowIso
      s.crossMachineAdapted = {
        at: nowIso,
        tool: 'dsh-config-sync',
        version: VERSION,
        reason: 'origin-path-missing',
        originalStatus: 'pending',
        originalOrigin: origin,
        originWorkspaceExists: workspaceExists,
        note: '跨机同步后该项目级技能的源机绝对路径在本机不存在，自动降级为已忽略；记录与证据保留。可在源机重新采纳，或在本机把技能恢复到 origin.path 后将 status 改回 pending。'
      }
      if (opts.drafts) {
        for (const d of drafts) {
          if (d && d.suggestionId === id && d.status === 'ready') {
            d.status = 'discarded'
            d.updatedAt = nowIso
          }
        }
      }
    }

    adapted.push({
      id, skillName, skillKey,
      reason: 'origin-path-missing',
      originPath, originWorkspace, originWorkspaceExists: workspaceExists,
      discardedDraftIds: willDiscardDrafts
    })
  }

  let backupPath = null
  if (!opts.dryRun && adapted.length > 0) {
    let backupDir = opts.backupDir
    if (!backupDir) {
      if (opts.dshHome) {
        backupDir = path.join(opts.dshHome, 'backups', `mnemon-cross-machine-${stamp()}`)
      } else {
        backupDir = path.join(path.dirname(ledgerPath), `.cross-machine-backup-${stamp()}`)
      }
    }
    backupPath = path.join(backupDir, 'skills', 'ledger.json')
    fs.mkdirSync(path.dirname(backupPath), { recursive: true })
    fs.copyFileSync(ledgerPath, backupPath)
    fs.writeFileSync(ledgerPath, JSON.stringify(ledger, null, 2) + '\n', 'utf8')
  }

  const result = {
    ok: true,
    version: VERSION,
    dryRun: !!opts.dryRun,
    ledger: ledgerPath,
    backup: backupPath,
    scanned: suggestions.length,
    adaptedCount: adapted.length,
    draftDiscardedCount: adapted.reduce((n, a) => n + a.discardedDraftIds.length, 0),
    adapted,
    skippedCount: skipped.length,
    skipped
  }
  emit(result, opts.out)
}

main()
