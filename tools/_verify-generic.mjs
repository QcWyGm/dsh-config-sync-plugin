/**
 * _verify-generic.mjs —— 0.4.31 通用插件 dataDir / 分区开关 / 删前备份 / 落地校验隔离回归。
 *
 * 真跑 capture.ps1 → apply.ps1，验证：
 *   1. 新插件 Y 的数据进仓库，apply 后本机内容不缺；
 *   2. 字面 token 保持不被展开；
 *   3. 关闭一个 partition 后该分区不推送；
 *   4. 镜像删除前备份目录存在；
 *   5. plugin-data 落地缺失在 pull-landing-check.json 里有 missing:plugin-data 记录。
 *   6. registry 缺字段/正则非法时引擎不崩，走默认放行。
 */
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'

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
function readText(file) { return readFileSync(file, 'utf8').replace(/^\uFEFF/, '') }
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
      else if (e.isFile()) out.push(p.slice(root.length + 1).split('\\').join('/'))
    }
  }
  return out.sort()
}

const shell = pickShell()
if (!shell) { console.log('SKIP: 本机找不到 powershell/pwsh'); process.exit(0) }
const pluginRoot = dirname(dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')))
const capturePs1 = join(pluginRoot, 'runtime', 'capture.ps1')
const applyPs1 = join(pluginRoot, 'runtime', 'apply.ps1')
const runPs1 = (file, args) => execFileSync(shell,
  ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', file, ...args],
  { stdio: 'pipe', timeout: 300000, encoding: 'utf8' })

function sandbox(root, { off = false, pluginDataMissing = false, registryMode = 'ok' } = {}) {
  const appA = join(root, 'appA')
  const appB = join(root, 'appB')
  const homeA = join(root, 'homeA')
  const homeB = join(root, 'homeB')
  const repo = join(root, 'repo')
  const wsA = join(root, 'wsA')
  const wsB = join(root, 'wsB')

  for (const app of [appA, appB]) writeText(join(app, 'resources', 'app', 'package.json'), '{"name":"dsh","version":"0.0.0"}\n')
  writeText(join(homeA, 'profiles', 'desktop', 'package.json'), '{"name":"dsh-profile-desktop","version":"1.0.0","dependencies":{}}\n')
  writeText(join(homeA, 'profiles', 'desktop', 'cordis.patch.yml'), 'patch: []\n')
  writeText(join(homeA, 'settings.json'), '{"theme":"dark"}\n')
  writeText(join(homeA, 'skills', 'e2e-skill', 'SKILL.md'), '# e2e\nhello e2e\n')
  writeText(join(homeA, 'storages', 'workspace.json'), '{"global":{"defaultWorkspaceId":"ws-1","workspaceIds":["ws-1"]},"tables":{"workspaces":{"ws-1":{"path":"' +
    join(wsA, 'default-workspace').replace(/\\/g, '\\\\') + '","title":"default-workspace"}}}}\n')
  writeText(join(homeB, 'storages', 'workspace.json'), '{"global":{"defaultWorkspaceId":"ws-1","workspaceIds":["ws-1"]},"tables":{"workspaces":{"ws-1":{"path":"' +
    join(wsB, 'default-workspace').replace(/\\/g, '\\\\') + '","title":"default-workspace"}}}}\n')
  mkdirSync(join(homeB, 'profiles', 'desktop'), { recursive: true })
  writeText(join(homeB, 'profiles', 'desktop', 'package.json'), '{"name":"dsh-profile-desktop","version":"0.9.0","dependencies":{}}\n')
  mkdirSync(repo, { recursive: true })
  mkdirSync(wsA, { recursive: true })
  mkdirSync(wsB, { recursive: true })

  // 新插件 Y：registry 声明 dataDirToken={{APP_ROOT}}/plug-y-data，A/B 机都用这个目录名
  writeText(join(appA, 'plug-y-data', 'partA', 'real.txt'), 'path=' + join(appA, 'plug-y-data', 'store').replace(/\\/g, '/') + '\n')
  writeText(join(appA, 'plug-y-data', 'partA', 'literal.txt'), 'literal {{DSH_HOME}} and {{APP_ROOT}}\n')
  writeText(join(appA, 'plug-y-data', 'partB', 'b.json'), '{"b":1}\n')

  let reg = {
    version: 1,
    plugins: [{
      id: 'plug-y',
      dataDirToken: '{{APP_ROOT}}/plug-y-data',
      group: 'plug-y',
      partitions: [
        { toggleId: 'mirror.plugYPartA', match: ['^partA\\\\'] },
        { toggleId: 'mirror.plugYPartB', match: ['^partB\\\\'] }
      ]
    }]
  }
  if (registryMode === 'broken') {
    reg = { version: 1, plugins: [{ id: 'plug-y', dataDirToken: '{{APP_ROOT}}/plug-y-data', group: 'plug-y', partitions: [{ toggleId: 'mirror.plugYPartA', match: ['('] }] }] }
  } else if (registryMode === 'missing') {
    reg = { version: 1, plugins: [{ id: 'plug-y', dataDirToken: '{{APP_ROOT}}/plug-y-data', group: 'plug-y' }] }
  }
  // registry 随插件发布/随同步走，A/B 机都应有一份（apply 靠它发现 dataDir 与分区规则）。
  writeText(join(appA, 'plugin-toggle-registry.json'), JSON.stringify(reg, null, 2) + '\n')
  writeText(join(appB, 'plugin-toggle-registry.json'), JSON.stringify(reg, null, 2) + '\n')

  // 通用插件数据段的镜像删除默认依赖 mirror.pluginData（默认 false）。
  // 测试需要覆盖「镜像删除前备份」，因此显式打开它；分区关的场景仍只关 partB。
  writeText(join(homeA, 'config-sync-toggles.json'), JSON.stringify({
    version: 1,
    values: Object.assign({
      'mirror.pluginData': true,
      'mirror.respectRules': false
    }, off ? { 'mirror.plugYPartB': false } : {})
  }, null, 2))
  // 4: 仓库里预放一个 A 已没有的文件，capture 应删它并留备份
  writeText(join(repo, 'plug-y', 'partA', 'stale.txt'), '{"stale":true}\n')
  return { appA, appB, homeA, homeB, repo, wsA, wsB }
}
// 5: capture 完成后才注入「仓库有、本机缺」的 plugin-data 槽（否则会被 capture 重写 manifest 覆盖）
function injectMissingPluginDataSlot(s) {
  writeText(join(s.repo, 'plugin-data', 'manifest.json'), JSON.stringify({ version: 1, slots: [
    { id: 'missing-slot', src: '{{DSH_HOME}}/missing-slot', files: 1, bytes: 5 }
  ] }, null, 2) + '\n')
  writeText(join(s.repo, 'plugin-data', 'missing-slot', 'must-exist.txt'), 'hello\n')
  // 让 B 机 apply 跳过还原这个槽（scope 排除），但 Invoke-PullContentVerify 仍按 manifest 核对
  // → 仓库有、本机缺 → 触发 missing:plugin-data，否则 apply 会先还原它导致 verify 不缺。
  writeText(join(s.homeB, 'config-sync-scope.json'), JSON.stringify({
    version: 1, deleteCloud: false, groups: { 'plugin-data': { excluded: ['missing-slot'] } }
  }, null, 2) + '\n')
}

const capArgs = (s) => ['-RepoRoot', s.repo, '-DshHome', s.homeA, '-ProfileName', 'desktop',
  '-AppRoot', s.appA, '-WorkspaceHome', s.wsA, '-NoResetNotices']
const appArgs = (s) => ['-RepoRoot', s.repo, '-DshHome', s.homeB, '-ProfileName', 'desktop',
  '-AppRoot', s.appB, '-WorkspaceHome', s.wsB, '-Force', '-SkipInstall', '-SkipMnemon']

function runCapture(s) {
  try { runPs1(capturePs1, capArgs(s)); return true } catch (e) {
    console.log('  capture error: ' + String((e && (e.stderr || e.message)) || e).slice(0, 600))
    return false
  }
}
function runApply(s) {
  try { runPs1(applyPs1, appArgs(s)); return true } catch (e) {
    console.log('  apply error: ' + String((e && (e.stderr || e.message)) || e).slice(0, 600))
    return false
  }
}

try {
  console.log('\n[场景 1] plug-y 全开 + 删前备份')
  const s1 = sandbox(mkdtempSync(join(tmpdir(), 'dsh-generic-all-')))
  try {
    check('capture 跑通', runCapture(s1))
    const pushed = listRel(join(s1.repo, 'plug-y'))
    check('plug-y 数据进仓库', pushed.includes('partA/real.txt') && pushed.includes('partB/b.json') && !pushed.includes('partA/stale.txt'), pushed.join(','))
    const backupsDir = join(s1.homeA, 'backups')
    const backupNames = existsSync(backupsDir) ? readdirSync(backupsDir) : []
    check('删前备份目录存在', backupNames.some((n) => n.startsWith('plugin-data-pruned-')), backupNames.join(','))
    check('stale 已从仓库删除', !existsSync(join(s1.repo, 'plug-y', 'partA', 'stale.txt')))
    check('apply 跑通', runApply(s1))
    const bFiles = listRel(join(s1.appB, 'plug-y-data'))
    check('apply 后本机内容不缺', bFiles.includes('partA/real.txt') && bFiles.includes('partB/b.json'), bFiles.join(','))
    const real = readText(join(s1.appB, 'plug-y-data', 'partA', 'real.txt'))
    check('真实 A 路径展开为 B AppRoot', real.includes('appB') && !real.includes('appA'), real.trim())
    const literal = readText(join(s1.appB, 'plug-y-data', 'partA', 'literal.txt'))
    check('字面 token 保持不被展开', literal.includes('{{DSH_HOME}}') && literal.includes('{{APP_ROOT}}') &&
      !literal.includes(s1.homeB) && !literal.includes(s1.appB), literal.trim())
  } finally { try { rmSync(dirname(s1.repo), { recursive: true, force: true }) } catch { } }

  console.log('\n[场景 2] 关闭一个 partition')
  const s2 = sandbox(mkdtempSync(join(tmpdir(), 'dsh-generic-off-')), { off: true })
  try {
    check('capture 跑通（partition 关）', runCapture(s2))
    check('关闭分区不推送 partB', !existsSync(join(s2.repo, 'plug-y', 'partB', 'b.json')))
    check('开启分区仍推送 partA', existsSync(join(s2.repo, 'plug-y', 'partA', 'real.txt')))
    check('关闭分区的仓库副本保留', !existsSync(join(s2.repo, 'plug-y', 'partB', 'b.json')))
  } finally { try { rmSync(dirname(s2.repo), { recursive: true, force: true }) } catch { } }

  console.log('\n[场景 3] plugin-data 落地缺失检查')
  const s3 = sandbox(mkdtempSync(join(tmpdir(), 'dsh-generic-pd-')), { pluginDataMissing: true })
  try {
    check('capture 跑通（plugin-data 缺失槽）', runCapture(s3))
    injectMissingPluginDataSlot(s3)
    check('apply 跑通（plugin-data 缺失槽）', runApply(s3))
    const landingPath = join(s3.homeB, 'pull-landing-check.json')
    let issues = []
    if (existsSync(landingPath)) {
      try { issues = JSON.parse(readText(landingPath)).issues || [] } catch { }
    }
    check('落地检查记录 missing:plugin-data', issues.some((x) => String(x).startsWith('missing:plugin-data/')), issues.join(' | '))
  } finally { try { rmSync(dirname(s3.repo), { recursive: true, force: true }) } catch { } }

  console.log('\n[场景 4] registry 负例')
  for (const mode of ['broken', 'missing']) {
    const s = sandbox(mkdtempSync(join(tmpdir(), 'dsh-generic-reg-')), { registryMode: mode })
    try {
      const ok = runCapture(s)
      check('registry ' + mode + '：capture 不崩', ok)
      if (ok) check('registry ' + mode + '：未崩溃即有分区默认放行', existsSync(join(s.repo, 'plug-y', 'partA', 'real.txt')))
    } finally { try { rmSync(dirname(s.repo), { recursive: true, force: true }) } catch { } }
  }

  console.log('\n结果：PASS ' + pass + ' / FAIL ' + fail)
  process.exit(fail === 0 ? 0 : 1)
} catch (e) {
  console.error('脚本异常：', e && e.stack ? e.stack : e)
  process.exit(2)
}
