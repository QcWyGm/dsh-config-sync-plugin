#!/usr/bin/env node
// 只读回归：用 2026-12-22 的真实推送日志验证「494 条假告警 → 7 条真主会话」分类。
// 不连网络、不改配置、不删文件；默认日志路径可用 argv[2] 覆盖。
import { readFileSync } from 'node:fs'

const LOG = process.argv[2] || 'C:\\Users\\Administrator\\.dsh\\logs\\auto-sync-push-20261222-094151.log'
const lines = readFileSync(LOG, 'utf8').split(/\r?\n/)
const marker = '仓库里没有这个会话的压缩记录：'
const sids = []
for (const line of lines) {
  const at = line.indexOf(marker)
  if (at < 0) continue
  const m = line.slice(at + marker.length).match(/^(\S+)（/)
  if (m) sids.push(m[1])
}

// 与 dsh-sync-common.ps1 的 Test-BiliDerivedSessionId 同一判据：mnemon-* 全是派生短会话。
const isDerived = (sid) => sid.startsWith('mnemon-')
const derived = sids.filter(isDerived)
const real = sids.filter((sid) => !isDerived(sid))
const groups = {}
for (const sid of derived) {
  const key = /^mnemon-([a-z0-9]+)/.exec(sid)?.[1] || 'other'
  groups[key] = (groups[key] || 0) + 1
}

const checks = []
const check = (name, pass, detail = '') => checks.push({ name, pass: !!pass, detail })
check('日志抽取到 494 条 Missing 告警', sids.length === 494, String(sids.length))
check('派生短会话 487 条被过滤', derived.length === 487, JSON.stringify(groups))
check('真实主会话 7 条保留逐条 Warn', real.length === 7, real.join(','))
check('保留项全部是 session-* 主会话', real.every((sid) => sid.startsWith('session-')), real.join(','))
check('mnemon-review-owner-v1-* 不误伤为真实缺失',
  derived.filter((sid) => sid.startsWith('mnemon-review-owner-v1-')).length === 170)
check('mnemon-task-v1-* 不误伤为真实缺失',
  derived.filter((sid) => sid.startsWith('mnemon-task-v1-')).length === 305)

console.log('== bili-state Missing 分类只读回归 ==')
console.log(`日志：${LOG}`)
console.log(`总数 ${sids.length}；派生 ${derived.length}；真实 ${real.length}`)
console.log(`派生分组：${JSON.stringify(groups)}`)
for (const c of checks) console.log(`  [${c.pass ? 'OK' : 'FAIL'}] ${c.name}${c.detail ? ` — ${c.detail}` : ''}`)
const failed = checks.filter((c) => !c.pass).length
console.log(failed === 0 ? '结论：494 → 7 通过' : `结论：${failed} 项失败`)
process.exit(failed === 0 ? 0 : 1)
