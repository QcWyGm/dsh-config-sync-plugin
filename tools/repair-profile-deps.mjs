// 诊断并修复「同步后插件 API 空响应」：
//   症状：会话标记加载失败 / 工作区加载失败：Failed to execute 'json' on 'Response': Unexpected end of JSON input
//   根因：profile/package.json（精确版本 + link: 绝对路径依赖）被同步到另一台机器，但该机 node_modules 未对齐、
//        link 目标不存在、pnpm install 软失败 → 插件 host 侧没加载 → /<plugin>/api/* 返回空 body → 前端 r.json() 抛错。
//
// 用法（在出问题的那台机器上，用 DSH 自带 node）：
//   node repair-profile-deps.mjs                 # 只诊断
//   node repair-profile-deps.mjs --fix           # 诊断 + 修 link 目标 + 跑 pnpm install
//   node repair-profile-deps.mjs --dsh-home=C:\Users\xx\.dsh --app-root=G:\DeepSeekHarness
// 退出码：0 全好 / 1 有问题 / 2 运行环境不对
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { createRequire } from 'node:module'
import { spawnSync } from 'node:child_process'

const argv = process.argv.slice(2)
const flag = (n) => argv.includes(n)
const opt = (n, d = '') => {
  const hit = argv.find((a) => a === n || a.startsWith(n + '='))
  if (!hit) return d
  if (hit === n) return d
  return hit.slice(n.length + 1)
}

const FIX = flag('--fix')
const log = []
const ok = (m) => log.push('  [OK] ' + m)
const warn = (m) => log.push('  [!]  ' + m)
const bad = (m) => log.push('  [X]  ' + m)

function readJson(p) {
  return JSON.parse(fs.readFileSync(p, 'utf8').replace(/^\uFEFF/, ''))
}

function exists(p) {
  try { fs.accessSync(p); return true } catch { return false }
}

function resolveDshHome() {
  const given = opt('--dsh-home')
  if (given) return given
  if (process.env.DSH_HOME && exists(process.env.DSH_HOME)) return process.env.DSH_HOME
  return path.join(os.homedir(), '.dsh')
}

function resolveProfileDir(dshHome) {
  const root = path.join(dshHome, 'profiles')
  if (!exists(root)) return null
  const dirs = fs.readdirSync(root, { withFileTypes: true })
    .filter((e) => e.isDirectory())
    .map((e) => path.join(root, e.name))
    .filter((d) => exists(path.join(d, 'package.json')))
  if (dirs.length === 0) return null
  const desktop = dirs.find((d) => path.basename(d) === 'desktop')
  return desktop || dirs[0]
}

function resolveAppRoot(dshHome) {
  const given = opt('--app-root')
  if (given) return given
  const cands = [
    process.env.DSH_APP_ROOT,
    path.resolve(path.dirname(process.execPath), '..', '..', '..'),
    'G:\\DeepSeekHarness',
    'C:\\Program Files\\DeepSeekHarness',
    path.join(process.env.LOCALAPPDATA || '', 'Programs', 'DeepSeekHarness'),
  ].filter(Boolean)
  for (const c of cands) {
    if (exists(path.join(c, 'resources'))) return c
  }
  return ''
}

function runtimeBin(appRoot, rel) {
  if (!appRoot) return ''
  const p = path.join(appRoot, 'resources', 'runtime', 'primary-runtime', 'dependencies', rel)
  return exists(p) ? p : ''
}

function main() {
  const dshHome = resolveDshHome()
  log.push('DSH_HOME  = ' + dshHome)
  if (!exists(dshHome)) {
    bad('DSH_HOME 不存在，停止。用 --dsh-home=... 指定')
    return 2
  }
  const profileDir = resolveProfileDir(dshHome)
  if (!profileDir) {
    bad('找不到 profile 目录（<' + dshHome + '>\\profiles\\*\\package.json）')
    return 2
  }
  const appRoot = resolveAppRoot(dshHome)
  log.push('PROFILE   = ' + profileDir)
  log.push('APP_ROOT  = ' + (appRoot || '（未找到）'))

  let pkg
  try { pkg = readJson(path.join(profileDir, 'package.json')) }
  catch (e) { bad('profile/package.json 解析失败：' + e.message); return 2 }

  const deps = pkg.dependencies && typeof pkg.dependencies === 'object' ? pkg.dependencies : {}
  const nm = path.join(profileDir, 'node_modules')
  const missing = []
  const mismatched = []
  const brokenLinks = []
  const fixableLinks = []

  for (const name of Object.keys(deps).sort()) {
    const spec = String(deps[name])
    const inNm = path.join(nm, name, 'package.json')

    if (spec.startsWith('link:')) {
      let target = spec.slice(5).replace(/\{\{APP_ROOT\}\}/g, appRoot || '')
      if (!path.isAbsolute(target) && appRoot) target = path.join(appRoot, target)
      if (!exists(target)) {
        brokenLinks.push(name + ' -> ' + target)
        // 同机 AppRoot 下有同名源码目录就能自愈（常见于 local-plugins 摊平过但 specifier 用了旧版本号）
        const base = path.basename(target)
        const guess = appRoot ? path.join(appRoot, base) : ''
        if (guess && exists(guess)) fixableLinks.push({ name, from: target, to: guess })
        continue
      }
    }

    if (!exists(inNm)) { missing.push(name + '@' + spec); continue }

    if (/^\d/.test(spec)) {
      let installed = ''
      try { installed = String(readJson(inNm).version || '') } catch { installed = '' }
      if (installed && installed !== spec) mismatched.push(name + '：需要 ' + spec + '，实际 ' + installed)
    }
  }

  if (brokenLinks.length) {
    bad('link: 依赖目标不存在（' + brokenLinks.length + ' 个）—— pnpm install 会整棵树失败，这就是空响应的源头')
    for (const b of brokenLinks) log.push('        ' + b)
    if (fixableLinks.length) {
      for (const f of fixableLinks) log.push('        可改指向 -> ' + f.to)
    } else {
      log.push('        请把对应源码目录同步到该机 APP_ROOT，或把该依赖改成 registry 版本')
    }
  } else ok('所有 link: 依赖目标都在')

  if (missing.length) {
    bad('node_modules 缺失（' + missing.length + ' 个）')
    for (const m of missing) log.push('        ' + m)
  } else ok('dependencies 全部已安装')

  if (mismatched.length) {
    warn('版本与 package.json 要求不一致（' + mismatched.length + ' 个）')
    for (const m of mismatched) log.push('        ' + m)
  } else ok('已装版本与清单一致')

  // bundles 解析：@deepseek-ai/* 是宿主内置，不在 profile node_modules
  const bundles = pkg?.dsh?.profile?.bundles
  if (Array.isArray(bundles) && bundles.length) {
    const req = createRequire(path.join(profileDir, 'noop.js'))
    const unresolvable = []
    for (const b of bundles) {
      if (String(b).startsWith('@deepseek-ai/')) continue
      try { req.resolve(b) } catch { unresolvable.push(b) }
    }
    if (unresolvable.length) {
      bad('bundles 无法解析（' + unresolvable.length + ' 个，宿主启动时这些插件不会加载）')
      for (const b of unresolvable) log.push('        ' + b)
    } else ok('dsh.profile.bundles 全部可解析')
  }

  const problems = brokenLinks.length + missing.length + mismatched.length
  log.push('')
  if (problems === 0) {
    ok('结论：依赖层没问题。若面板仍报空响应，重启 DSH 让插件 host 重新注册路由。')
    return 0
  }

  if (!FIX) {
    warn('结论：发现 ' + problems + ' 处问题。加 --fix 自动修复（改可修的 link 目标 + 跑 pnpm install）。')
    return 1
  }

  // ---- 修复 ----
  let failed = 0
  if (fixableLinks.length) {
    const pkgPath = path.join(profileDir, 'package.json')
    const raw = fs.readFileSync(pkgPath, 'utf8')
    const bom = raw.startsWith('\uFEFF') ? '\uFEFF' : ''
    const body = bom ? raw.slice(1) : raw
    let next = body
    for (const f of fixableLinks) {
      const before = 'link:' + f.from.replace(/\\/g, '\\\\')
      if (next.includes('link:' + f.from)) next = next.split('link:' + f.from).join('link:' + f.to)
      else if (before !== '') next = next // 路径写法不同时不动
    }
    if (next !== body) {
      fs.writeFileSync(pkgPath, bom + next, 'utf8')
      ok('已把 ' + fixableLinks.length + ' 条 link: 依赖指向本机存在的目录')
    } else warn('link: 依赖的写法与预期不同，未自动改写，请手动编辑 ' + pkgPath)
  }

  const nodeExe = process.execPath
  const pnpmCjs = runtimeBin(appRoot, path.join('pnpm', 'bin', 'pnpm.cjs'))
  if (!pnpmCjs) {
    bad('找不到内置 pnpm（<' + (appRoot || '?') + '>\\resources\\runtime\\primary-runtime\\dependencies\\pnpm\\bin\\pnpm.cjs）')
    failed++
  } else {
    for (const args of [['install', '--frozen-lockfile'], ['install', '--no-frozen-lockfile']]) {
      log.push('  > pnpm ' + args.join(' '))
      const r = spawnSync(nodeExe, [pnpmCjs, ...args], { cwd: profileDir, stdio: 'inherit' })
      if (r.status === 0) { ok('pnpm ' + args.join(' ') + ' 成功'); break }
      warn('pnpm ' + args.join(' ') + ' 返回 ' + r.status)
      if (args[1] === '--no-frozen-lockfile') {
        failed++
        log.push('        依赖没装上：先把上面的 pnpm 报错贴出来，重点看 link: 目标与 registry 可达性')
      }
    }
  }

  log.push('')
  if (failed === 0) {
    ok('结论：已修复依赖层。请完全退出 DSH 再启动（插件 host 才会重新注册 API 路由）。')
    return 0
  }
  bad('结论：仍有 ' + failed + ' 步失败，见上方 pnpm 输出')
  return 1
}

const code = main()
log.push('')
console.log(log.join('\n'))
process.exit(code)
