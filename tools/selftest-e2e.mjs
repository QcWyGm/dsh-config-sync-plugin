/**
 * selftest.endToEnd 的实现：在临时沙箱里真跑 capture.ps1 → apply.ps1。
 *
 * 为什么要有这一段：0.4.27 及以前的 selftest 是 1936 行、404 条断言，但执行 ps1 的次数是 0 ——
 * 全是 `.includes('某行源码')` 的字符串匹配。代码改坏了、跑起来才发现，自检永远是绿的。
 * 这一段不看源码，只看「A 机抓出来的东西，B 机落地后字节是不是一模一样」。
 *
 * 沙箱结构（全在系统临时目录里，跑完删）：
 *   <root>\app\resources\app\package.json     假客户端根（capture/apply 都要 Resolve-DshAppRoot）
 *   <root>\homeA\...                          A 机的 .dsh
 *   <root>\repo\                              仓库（git init，capture 会写、apply 会读）
 *   <root>\homeB\...                          B 机的 .dsh（空壳，只放一个 profile 目录）
 *
 * 判据（缺一条就失败）：
 *   1. capture 退出码 0，仓库里出现 profile\package.json 与 skills\<name>\SKILL.md
 *   2. apply 退出码 0
 *   3. A 机 skills 下每个文件在 B 机都存在且 SHA256 相同
 *   4. profile 下被同步的文件在 B 机字节相同（cordis.patch.yml 这类走文本归一的不比字节，
 *      比「去掉 CRLF 差异后的哈希」—— 归一化是设计行为，不是丢失）
 */
import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, relative } from 'node:path'

function sha256(file) {
  return createHash('sha256').update(readFileSync(file)).digest('hex')
}

/** 文本归一（CRLF→LF）后的哈希：仓库里的 .yml/.json 会被 capture 归一，直接比字节会误报。 */
function sha256Normalized(file) {
  const buf = readFileSync(file)
  const text = buf.toString('utf8').replace(/\r\n/g, '\n')
  return createHash('sha256').update(Buffer.from(text, 'utf8')).digest('hex')
}

function listFiles(root) {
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
      else if (e.isFile()) out.push(p)
    }
  }
  return out
}

function writeText(file, text) {
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, text, 'utf8')
}

/** Windows 上 ps1 只能靠 powershell/pwsh 跑；两个都找不到就返回 null，让上层记 SKIP。 */
function pickShell() {
  for (const exe of ['powershell', 'pwsh']) {
    try {
      execFileSync(exe, ['-NoProfile', '-Command', '$PSVersionTable.PSVersion.Major'], { stdio: 'pipe', timeout: 20000 })
      return exe
    } catch { }
  }
  return null
}

/**
 * @param {{pluginRoot:string, check:(label:string,cond:boolean,detail?:string)=>void, log?:(s:string)=>void}} opts
 */
export function runEndToEnd({ pluginRoot, check, log = () => { } }) {
  const shell = pickShell()
  if (!shell) {
    log('  [SKIP] 端到端：本机找不到 powershell/pwsh，跑不了 ps1')
    return { skipped: true }
  }
  const capturePs1 = join(pluginRoot, 'runtime', 'capture.ps1')
  const applyPs1 = join(pluginRoot, 'runtime', 'apply.ps1')
  if (!existsSync(capturePs1) || !existsSync(applyPs1)) {
    check('端到端：capture.ps1 与 apply.ps1 都在', false, `缺 ${existsSync(capturePs1) ? applyPs1 : capturePs1}`)
    return { skipped: true }
  }

  const root = mkdtempSync(join(tmpdir(), 'dsh-sync-e2e-'))
  const app = join(root, 'app')
  const homeA = join(root, 'homeA')
  const homeB = join(root, 'homeB')
  const repo = join(root, 'repo')
  const wsA = join(root, 'wsA')
  const wsB = join(root, 'wsB')
  const run = (file, args) => execFileSync(shell, ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', file, ...args], {
    stdio: 'pipe', timeout: 300000, encoding: 'utf8',
  })

  try {
    // ---- 搭沙箱 ----
    mkdirSync(join(app, 'resources', 'app'), { recursive: true })
    writeText(join(app, 'resources', 'app', 'package.json'), '{"name":"dsh","version":"0.0.0"}\n')
    mkdirSync(join(homeA, 'profiles', 'desktop'), { recursive: true })
    writeText(join(homeA, 'profiles', 'desktop', 'package.json'),
      '{"name":"dsh-profile-desktop","version":"1.0.0","dependencies":{}}\n')
    writeText(join(homeA, 'profiles', 'desktop', 'cordis.patch.yml'), 'patch: []\n')
    writeText(join(homeA, 'settings.json'), '{"theme":"dark"}\n')
    writeText(join(homeA, 'skills', 'e2e-skill', 'SKILL.md'), '# e2e\nhello e2e\n')
    writeText(join(homeA, 'skills', 'e2e-skill', 'notes', 'a.txt'), 'alpha\n')
    writeText(join(homeA, 'storages', 'workspace.json'), '{"workspaces":[]}\n')
    mkdirSync(join(homeB, 'profiles', 'desktop'), { recursive: true })
    writeText(join(homeB, 'profiles', 'desktop', 'package.json'),
      '{"name":"dsh-profile-desktop","version":"0.9.0","dependencies":{}}\n')
    mkdirSync(repo, { recursive: true })
    mkdirSync(wsA, { recursive: true })
    mkdirSync(wsB, { recursive: true })
    try { execFileSync('git', ['init', '-q'], { cwd: repo, stdio: 'pipe', timeout: 30000 }) } catch { }

    // ---- 1) A 机抓取 ----
    let capOk = true
    let capErr = ''
    try {
      run(capturePs1, ['-RepoRoot', repo, '-DshHome', homeA, '-ProfileName', 'desktop',
        '-AppRoot', app, '-WorkspaceHome', wsA, '-NoResetNotices'])
    } catch (e) {
      capOk = false
      capErr = String((e && (e.stderr || e.message)) || e).slice(0, 4000)
    }
    check('端到端：capture.ps1 在沙箱里跑通（退出码 0）', capOk, capErr)
    if (!capOk) return { skipped: false, failed: true }

    const repoProfile = join(repo, 'profile', 'package.json')
    const repoSkill = join(repo, 'skills', 'e2e-skill', 'SKILL.md')
    check('端到端：仓库里出现 profile\\package.json', existsSync(repoProfile), repoProfile)
    check('端到端：仓库里出现 skills\\e2e-skill\\SKILL.md', existsSync(repoSkill), repoSkill)
    if (!existsSync(repoProfile) || !existsSync(repoSkill)) return { skipped: false, failed: true }

    // ---- 2) B 机落地（-SkipInstall：沙箱里没有 pnpm，也不需要真装插件） ----
    // P3 场景：limits.defaultWorkspaceFiles 默认 false 时，仓库侧存在 default-workspace 槽
    // 但 apply 不还原内容，落地核对必须跳过该槽（不报 missing、不报 degraded）。
    const wsReg = join(repo, 'workspace', 'workspace-registry.json')
    let reg = {}
    try { reg = JSON.parse(readFileSync(wsReg, 'utf8')) } catch { }
    if (!Array.isArray(reg.workspaces)) reg.workspaces = []
    reg.workspaces.push({
      id: 'default-workspace', title: 'default-workspace', slot: 'default-workspace',
      path: join(wsB, 'default-workspace').replace(/\\/g, '/'),
    })
    writeText(wsReg, JSON.stringify(reg, null, 2))
    writeText(join(repo, 'workspace', 'default-workspace', 'p3-fixture.txt'), 'p3\n')
    let appOk = true
    let appErr = ''
    try {
      run(applyPs1, ['-RepoRoot', repo, '-DshHome', homeB, '-ProfileName', 'desktop',
        '-AppRoot', app, '-WorkspaceHome', wsB, '-Force', '-SkipInstall', '-SkipMnemon'])
    } catch (e) {
      appOk = false
      appErr = String((e && (e.stderr || e.message)) || e).slice(0, 400)
    }
    check('端到端：apply.ps1 在沙箱里跑通（退出码 0）', appOk, appErr)
    if (!appOk) return { skipped: false, failed: true }

    // ---- 3) skills 逐文件比字节 ----
    const aSkills = join(homeA, 'skills')
    const bSkills = join(homeB, 'skills')
    const aFiles = listFiles(aSkills)
    let skillMiss = 0
    let skillDiff = 0
    const bad = []
    for (const f of aFiles) {
      const rel = relative(aSkills, f)
      const t = join(bSkills, rel)
      if (!existsSync(t)) { skillMiss++; bad.push('缺 ' + rel); continue }
      if (sha256(f) !== sha256(t)) { skillDiff++; bad.push('不同 ' + rel) }
    }
    check(`端到端：skills 全部落地（A 机 ${aFiles.length} 个文件，缺 ${skillMiss} 个）`,
      aFiles.length > 0 && skillMiss === 0, bad.slice(0, 6).join(' | '))
    check(`端到端：skills 内容逐字节一致（不同 ${skillDiff} 个）`, skillDiff === 0, bad.slice(0, 6).join(' | '))

    // ---- 4) profile 文件：json 比字节，yml 比归一化哈希 ----
    const aProf = join(homeA, 'profiles', 'desktop')
    const bProf = join(homeB, 'profiles', 'desktop')
    const profFiles = ['package.json', 'cordis.patch.yml'].filter((n) => existsSync(join(aProf, n)))
    let profBad = 0
    for (const n of profFiles) {
      const src = join(aProf, n)
      const dst = join(bProf, n)
      if (!existsSync(dst)) { profBad++; continue }
      const same = n.endsWith('.yml')
        ? sha256Normalized(src) === sha256Normalized(dst)
        : sha256(src) === sha256(dst)
      if (!same) profBad++
    }
    check(`端到端：profile 文件内容一致（比了 ${profFiles.length} 个，不同 ${profBad} 个）`,
      profFiles.length > 0 && profBad === 0, profFiles.join(', '))

    // ---- 5) 落地校验文件：apply 自己写的 pull-landing-check.json 得存在且没报内容缺失 ----
    const landingFile = join(homeB, 'pull-landing-check.json')
    let landing = null
    if (existsSync(landingFile)) {
      try { landing = JSON.parse(readFileSync(landingFile, 'utf8')) } catch { }
    }
    check('端到端：apply 写出了 pull-landing-check.json', Boolean(landing), landingFile)
    if (landing) {
      const issues = Array.isArray(landing.issues) ? landing.issues : []
      const contentIssues = issues.filter((x) => /^count-short:|^missing:|^hash-/.test(String(x)))
      check('端到端：落地校验没有报「内容缺失/数量短缺」', contentIssues.length === 0,
        contentIssues.slice(0, 6).join(' | '))
      const dwFile = join(wsB, 'default-workspace', 'p3-fixture.txt')
      const dwZones = (landing.verify && landing.verify.degraded && landing.verify.degraded.zones) || []
      check('端到端 P3：default-workspace 门控（该槽 checked/missing=0，skipped 含其计数）',
        !existsSync(dwFile)
        && landing.verify && landing.verify.missing === 0
        && !issues.some((x) => String(x).includes('workspace/default-workspace'))
        && landing.verify.skipped >= 1
        && !dwZones.some((z) => String(z).includes('default-workspace')),
        JSON.stringify({ skipped: landing.verify && landing.verify.skipped, issues: issues.slice(0, 6) }))
    }
    return { skipped: false, failed: false }
  } finally {
    try { rmSync(root, { recursive: true, force: true }) } catch { }
  }
}
