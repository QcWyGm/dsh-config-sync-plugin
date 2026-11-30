/**
 * selftest.isolatedHome 的实现：自检全程在临时 DSH_HOME 里跑，不碰真实 settings / scope / conflict。
 *
 * 为什么必须单独一个模块：`import { apply } from '../index.js'` 是静态导入，会被提升到本文件
 * 任何代码之前执行 —— 在 selftest.mjs 里写 `process.env.DSH_HOME = tmp` 已经太晚了，
 * index.js 顶层（以及它 20 多处 `config?.dshHome || process.env.DSH_HOME || ...`）
 * 早就把真实路径读进去了。所以把「读开关 + 造临时 home + 设环境变量」放进这个模块，
 * 让 selftest.mjs 把它排在 index.js 之前 import。
 *
 * 旧版（0.4.27 及以前）没有隔离：自检直接写真用户的 dsh-config-sync.json、
 * config-sync-scope.json、sync-conflicts.json、backups\，靠手工备份再还原兜底，
 * 中途抛错就把用户配置留在被改状态。
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { dirname, join } from 'node:path'

const realHome = process.env.DSH_HOME || join(homedir(), '.dsh')

function readBool(id, dflt) {
  try {
    // 去 BOM：Windows PowerShell 5.1 的 `Set-Content -Encoding UTF8` 会写 EF BB BF，
    // 直接 JSON.parse 会抛 "Unexpected token ﻿"，开关就静默失效回默认值（0.4.28 实测踩到）。
    const raw = readFileSync(join(realHome, 'config-sync-toggles.json'), 'utf8').replace(/^\uFEFF/, '')
    const j = JSON.parse(raw)
    const bag = j.values || j.toggles || {}
    if (!(id in bag)) return dflt
    return bag[id] === true
  } catch { return dflt }
}

export const realDshHome = realHome
export const isolatedHome = readBool('selftest.isolatedHome', true)

let tempHome = ''
let cleanup = null

if (isolatedHome) {
  tempHome = mkdtempSync(join(tmpdir(), 'dsh-selftest-home-'))
  // 备份根里放一份可识别的 profile 快照：status 的「备份快照地址」与
  // 「备份快照目录在本机真实存在」两条断言需要有东西可指，否则隔离后会误报。
  const snap = join(tempHome, 'backups', 'config-20260101-000000')
  mkdirSync(snap, { recursive: true })
  writeFileSync(join(snap, 'package.json'),
    JSON.stringify({ name: 'dsh-profile-desktop', version: '1.0.0', dependencies: {} }, null, 2) + '\n', 'utf8')
  writeFileSync(join(snap, 'cordis.patch.yml'), 'patch: []\n', 'utf8')
  // 假 profile：deps / bundles / 版本契约几条断言要读它
  const prof = join(tempHome, 'profiles', 'desktop')
  mkdirSync(prof, { recursive: true })
  writeFileSync(join(prof, 'package.json'),
    JSON.stringify({ name: 'dsh-profile-desktop', version: '1.0.0', dependencies: {} }, null, 2) + '\n', 'utf8')
  writeFileSync(join(prof, 'cordis.patch.yml'), 'patch: []\n', 'utf8')
  mkdirSync(join(tempHome, 'storages'), { recursive: true })
  writeFileSync(join(tempHome, 'storages', 'workspace.json'), '{"workspaces":[]}\n', 'utf8')
  process.env.DSH_HOME = tempHome
  cleanup = () => { try { rmSync(tempHome, { recursive: true, force: true }) } catch { } }
}

export const tempDshHome = tempHome
export function cleanupIsolatedHome() { if (cleanup) cleanup() }
export function isolatedHomeInfo() {
  return { isolated: isolatedHome, realHome, tempHome }
}
