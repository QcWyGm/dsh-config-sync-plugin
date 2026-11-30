/**
 * _verify-mnemon.mjs —— 0.4.29 mnemon 同步改造的隔离沙箱回归脚本。
 *
 * 真跑 capture.ps1 → apply.ps1，验证 5 项：
 *   A. 4 个 mirror.mnemon* 全开：A 机 mnemon 文件集 == B 机 mnemon 文件集，0 缺 0 多
 *   B. JSON 里的真实 A 路径展开成 B 的 AppRoot / DSH_HOME（无 A 路径残留、无裸占位符）
 *   C. md 里的字面 {{DSH_HOME}}（后面不带 / 或 \）在 B 机保持字面
 *   D. capture 镜像删除前先备份 + 写 pruned notice
 *   E. mirror.mnemonMarket 关：capture 不推 market，也不镜像删除仓库里已有的 market 文件
 *
 * 用系统临时目录搭沙箱，跑完删除。用法：node tools/_verify-mnemon.mjs
 */
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, relative } from 'node:path'

let pass = 0
let fail = 0
function check(label, cond, detail = '') {
  if (cond) { pass++; console.log('  PASS  ' + label) }
  else { fail++; console.log('  FAIL  ' + label + (detail ? '  >> ' + detail : '')) }
  return !!cond
}

function pickShell() {
  for (const exe of ['powershell', 'pwsh']) {
    try {
      execFileSync(exe, ['-NoProfile', '-Command', '$PSVersionTable.PSVersion.Major'], { stdio: 'pipe', timeout: 20000 })
      return exe
    } catch { }
  }
  return null
}

function writeText(file, text) {
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, text, 'utf8')
}
function listRel(root) {
  const out = []
  if (!existsSync(root)) return out
  const stack = [root]
  while (stack.length) {
    const dir = stack.pop()
    let ents = []
    try { ents = readdirSync(dir, { withFileTypes: true }) } catch { continue }
    for (const e of ents) {
      const p = join(dir, e.name)
      if (e.isDirectory()) stack.push(p)
      else if (e.isFile()) out.push(relative(root, p).split('\\').join('/'))
    }
  }
  return out.sort()
}
function readText(file) { return readFileSync(file, 'utf8').replace(/^\uFEFF/, '') }

const shell = pickShell()
if (!shell) {
  console.log('SKIP: 本机找不到 powershell/pwsh')
  process.exit(0)
}
const pluginRoot = dirname(dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')))
const capturePs1 = join(pluginRoot, 'runtime', 'capture.ps1')
const applyPs1 = join(pluginRoot, 'runtime', 'apply.ps1')
const runPs1 = (file, args) => execFileSync(shell,
  ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', file, ...args],
  { stdio: 'pipe', timeout: 300000, encoding: 'utf8' })

/** 搭一套 A/B 沙箱；marketOff=true 时在 A 的 toggles 里关掉 mirror.mnemonMarket。 */
function sandbox(root, marketOff) {
  const appA = join(root, 'appA')
  const appB = join(root, 'appB')
  const homeA = join(root, 'homeA')
  const homeB = join(root, 'homeB')
  const repo = join(root, 'repo')
  const wsA = join(root, 'wsA')
  const wsB = join(root, 'wsB')

  for (const app of [appA, appB]) {
    writeText(join(app, 'resources', 'app', 'package.json'), '{"name":"dsh","version":"0.0.0"}\n')
  }
  writeText(join(homeA, 'profiles', 'desktop', 'package.json'),
    '{"name":"dsh-profile-desktop","version":"1.0.0","dependencies":{}}\n')
  writeText(join(homeA, 'profiles', 'desktop', 'cordis.patch.yml'), 'patch: []\n')
  writeText(join(homeA, 'settings.json'), '{"theme":"dark"}\n')
  writeText(join(homeA, 'skills', 'e2e-skill', 'SKILL.md'), '# e2e\nhello e2e\n')
  writeText(join(homeA, 'storages', 'workspace.json'), '{"workspaces":[]}\n')
  mkdirSync(join(homeB, 'profiles', 'desktop'), { recursive: true })
  writeText(join(homeB, 'profiles', 'desktop', 'package.json'),
    '{"name":"dsh-profile-desktop","version":"0.9.0","dependencies":{}}\n')
  mkdirSync(repo, { recursive: true })
  mkdirSync(wsA, { recursive: true })
  mkdirSync(wsB, { recursive: true })
  try { execFileSync('git', ['init', '-q'], { cwd: repo, stdio: 'pipe', timeout: 30000 }) } catch { }

  if (marketOff) {
    writeText(join(homeA, 'config-sync-toggles.json'),
      JSON.stringify({ version: 1, values: { 'mirror.mnemonMarket': false } }, null, 2))
    // B 机预置一个 market 文件：apply 侧开关关闭时必须保留它（不删、不覆盖）
    writeText(join(appB, 'mnemon', 'skills', 'market', 'on-b.json'), '{"onB":true}\n')
  }

  // ---- mnemon 样本（A 机）----
  // B: JSON 里放真实 A 路径（AppRoot）；capture 应 token 化，apply 应展开成 B 路径
  writeText(join(appA, 'mnemon', 'runtime', 'config.json'),
    '{"store":' + JSON.stringify(join(appA, 'mnemon', 'store', 'holo')) + '}\n')
  writeText(join(appA, 'mnemon', 'runtime', 'runtime-note.txt'), 'runtime\n')
  // C: md 里放字面 token（后面不带 / 或 \），capture/apply 都必须保持字面
  writeText(join(appA, 'mnemon', 'documents', 'notes', 'readme.md'),
    '# 文档\n字面 {{DSH_HOME}} 保留原样\n路径 {{APP_ROOT}}/x 会被展开\n')
  // B2: JSON 里放真实 A 的 DSH_HOME 路径
  writeText(join(appA, 'mnemon', 'documents', 'dsh-path.json'),
    '{"home":' + JSON.stringify(join(homeA, 'config')) + '}\n')
  writeText(join(appA, 'mnemon', 'data', 'store.bin'), 'BINARY\u0000\u0001\u0002')
  writeText(join(appA, 'mnemon', 'skills', 'trajectories', 'traj.json'), '{"x":1}\n')
  writeText(join(appA, 'mnemon', 'skills', 'versions', 'v.json'), '{"v":"1"}\n')
  writeText(join(appA, 'mnemon', 'skills', 'evals.json'), '{"evals":[]}\n')
  writeText(join(appA, 'mnemon', 'ledger.json'), '{}\n')
  writeText(join(appA, 'mnemon', 'preferences.json'), '{"p":1}\n')
  writeText(join(appA, 'mnemon', 'auto-adoption-budget.json'), '{"b":1}\n')
  writeText(join(appA, 'mnemon', 'skills', 'market', 'm.json'), '{"m":1}\n')

  // D: 仓库里预放一个 A 机已没有的文件（data 分区），capture 应删它并留备份
  writeText(join(repo, 'mnemon', 'data', 'stale.json'), '{"stale":true}\n')
  // E: 仓库里预放一个 market 文件，marketOff 时 capture 不应删它
  writeText(join(repo, 'mnemon', 'skills', 'market', 'old.json'), '{"old":true}\n')

  return { appA, appB, homeA, homeB, repo, wsA, wsB }
}
const capArgs = (s) => ['-RepoRoot', s.repo, '-DshHome', s.homeA, '-ProfileName', 'desktop',
  '-AppRoot', s.appA, '-WorkspaceHome', s.wsA, '-NoResetNotices']
const appArgs = (s) => ['-RepoRoot', s.repo, '-DshHome', s.homeB, '-ProfileName', 'desktop',
  '-AppRoot', s.appB, '-WorkspaceHome', s.wsB, '-Force', '-SkipInstall']

try {
  // ============ 场景 1：四开关全开 ============
  console.log('\n[场景 1] 4 个 mirror.mnemon* 全开')
  const s1 = sandbox(mkdtempSync(join(tmpdir(), 'dsh-mnemon-all-')), false)
  try {
    let capOk = true, capErr = ''
    try { runPs1(capturePs1, capArgs(s1)) } catch (e) { capOk = false; capErr = String((e && (e.stderr || e.message)) || e).slice(0, 500) }
    check('capture.ps1 跑通（退出码 0）', capOk, capErr)
    if (capOk) {
      let appOk = true, appErr = ''
      try { runPs1(applyPs1, appArgs(s1)) } catch (e) { appOk = false; appErr = String((e && (e.stderr || e.message)) || e).slice(0, 500) }
      check('apply.ps1 跑通（退出码 0）', appOk, appErr)
      if (appOk) {
        // A：文件集一致
        const aFiles = listRel(join(s1.appA, 'mnemon'))
        const bFiles = listRel(join(s1.appB, 'mnemon'))
        const missing = aFiles.filter((f) => !bFiles.includes(f))
        const extra = bFiles.filter((f) => !aFiles.includes(f))
        check('A 文件集 == B 文件集（0 缺 0 多）', aFiles.length > 0 && missing.length === 0 && extra.length === 0,
          '缺=' + missing.join(',') + ' 多=' + extra.join(','))

        // B：AppRoot 路径展开。临时目录是 8.3 短名（ADMINI~1），且 JSON 里可能是
        // 单反斜杠/双反斜杠/正斜杠，所以只认关键段 appB/appA，不比对整串。
        const bCfg = readText(join(s1.appB, 'mnemon', 'runtime', 'config.json'))
        check('JSON 真实 A 路径 → B AppRoot（无 A 路径、无裸 {{APP_ROOT}}）',
          bCfg.includes('appB') && !bCfg.includes('appA') &&
          !/\{\{APP_ROOT\}\}(?![\/\\])/.test(bCfg), bCfg.trim())

        // B2：DSH_HOME 路径展开
        const bDsh = readText(join(s1.appB, 'mnemon', 'documents', 'dsh-path.json'))
        check('JSON 真实 A DSH_HOME → B DSH_HOME（无 A 路径、无裸 {{DSH_HOME}}）',
          bDsh.includes('homeB') && !bDsh.includes('homeA') &&
          !/\{\{DSH_HOME\}\}(?![\/\\])/.test(bDsh), bDsh.trim())
        // B2-hotfix：展开后的 JSON 必须仍合法。0.4.33 之前 apply 用 .Replace('\\','/')
        // 展开 DSH_HOME（PS 单引号里是两个反斜杠，.NET Replace 不匹配单反斜杠），
        // 本机路径 C:\Users\... 原样写进 JSON → "\U" 非法转义 → 记忆/技能 JSON 全部损坏。
        let bDshParsed = true
        try { JSON.parse(bDsh) } catch (e) { bDshParsed = false }
        check('DSH_HOME 展开后 JSON 仍合法（无 Bad escaped character）', bDshParsed, bDsh.trim())

        // C：字面 token 保持
        const bMd = readText(join(s1.appB, 'mnemon', 'documents', 'notes', 'readme.md'))
        check('md 字面 {{DSH_HOME}} 保持字面', bMd.includes('{{DSH_HOME}}'), bMd.trim())
        check('md 字面 token 没被展开成路径', !bMd.includes(s1.homeB) && !bMd.includes(s1.homeA), bMd.trim())

        // P5：落地校验包含 mnemon 且无缺失（counts 在 verify.counts 段里）
        const landingPath = join(s1.homeB, 'pull-landing-check.json')
        let landing = null
        if (existsSync(landingPath)) { try { landing = JSON.parse(readText(landingPath)) } catch { } }
        const counts = landing && landing.verify && landing.verify.counts ? landing.verify.counts : (landing && landing.counts)
        check('pull-landing-check.json 有 mnemon 计数且 delta=0',
          Boolean(counts && counts.mnemon && counts.mnemon.delta === 0),
          counts ? JSON.stringify(counts.mnemon) : 'no counts')
        const issues = landing && Array.isArray(landing.issues) ? landing.issues : []
        check('落地校验没有 missing:mnemon', issues.filter((x) => String(x).startsWith('missing:mnemon')).length === 0,
          issues.filter((x) => String(x).includes('mnemon')).join(' | '))

        // D：镜像删除前备份
        const backupRoot = join(s1.homeA, 'backups')
        const backups = existsSync(backupRoot) ? readdirSync(backupRoot).filter((n) => n.startsWith('mnemon-pruned-')) : []
        const staleBacked = backups.some((n) => existsSync(join(backupRoot, n, 'data', 'stale.json')))
        check('镜像删除前备份了仓库独有的 stale.json', staleBacked, backups.join(','))
        const bStale = join(s1.appB, 'mnemon', 'data', 'stale.json')
        check('stale.json 已从仓库移除（B 机没有）', !existsSync(bStale), bStale)
      }
    }
  } finally { try { rmSync(dirname(s1.repo), { recursive: true, force: true }) } catch { } }

  // ============ 场景 2：mirror.mnemonMarket 关 ============
  console.log('\n[场景 2] mirror.mnemonMarket 关')
  const s2 = sandbox(mkdtempSync(join(tmpdir(), 'dsh-mnemon-off-')), true)
  try {
    let capOk = true, capErr = ''
    try { runPs1(capturePs1, capArgs(s2)) } catch (e) { capOk = false; capErr = String((e && (e.stderr || e.message)) || e).slice(0, 500) }
    check('capture.ps1 跑通（退出码 0）', capOk, capErr)
    if (capOk) {
      const pushed = join(s2.repo, 'mnemon', 'skills', 'market', 'm.json')
      const kept = join(s2.repo, 'mnemon', 'skills', 'market', 'old.json')
      check('market 关：不推送 A 机 market 文件', !existsSync(pushed), pushed)
      check('market 关：不镜像删除仓库已有的 market 文件', existsSync(kept), kept)
      const runtimeFile = join(s2.repo, 'mnemon', 'runtime', 'runtime-note.txt')
      check('market 关不影响其他分区（runtime 正常推送）', existsSync(runtimeFile), runtimeFile)

      // apply 侧：仓库开关导出成 false 后，B 机 import 应刷新缓存并跳过 market 分区，
      // 保留 B 机已有的 market 文件（不删、不被仓库版本覆盖）。
      let appOk = true, appErr = ''
      try { runPs1(applyPs1, appArgs(s2)) } catch (e) { appOk = false; appErr = String((e && (e.stderr || e.message)) || e).slice(0, 500) }
      check('apply.ps1（market 关）跑通（退出码 0）', appOk, appErr)
      if (appOk) {
        const onB = join(s2.appB, 'mnemon', 'skills', 'market', 'on-b.json')
        check('apply 侧 market 关：B 机原有 market 文件保留', existsSync(onB), onB)
        const runtimeB = join(s2.appB, 'mnemon', 'runtime', 'runtime-note.txt')
        check('apply 侧 market 关不影响其他分区（runtime 落地）', existsSync(runtimeB), runtimeB)
      }
    }
  } finally { try { rmSync(dirname(s2.repo), { recursive: true, force: true }) } catch { } }

  console.log('\n结果：PASS ' + pass + ' / FAIL ' + fail)
  process.exit(fail === 0 ? 0 : 1)
} catch (e) {
  console.error('脚本异常：', e && e.stack ? e.stack : e)
  process.exit(2)
}
