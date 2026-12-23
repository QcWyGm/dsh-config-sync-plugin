// 修复 seq 断裂的会话日志：截断到第一个缺口前，逐事件重打包成连续前缀
// 用法：
//   node recover-session-log.mjs <session.v4.jsonl.zstd> --dry      # 只诊断，不写
//   node recover-session-log.mjs <session.v4.jsonl.zstd> --fix      # 备份原件 + 生成修复文件（不覆盖）
//   node recover-session-log.mjs <session.v4.jsonl.zstd> --apply    # 备份原件 + 覆盖原文件
import fs from 'node:fs'
import path from 'node:path'
import zlib from 'node:zlib'
import { loadLog, findGaps } from './session-log-lib.mjs'

const argv = process.argv.slice(2)
const file = argv.find((a) => !a.startsWith('--'))
const DRY = argv.includes('--dry') || (!argv.includes('--fix') && !argv.includes('--apply'))
const APPLY = argv.includes('--apply')

if (!file || !fs.existsSync(file)) {
  console.error('用法: node recover-session-log.mjs <session.v4.jsonl.zstd> [--dry|--fix|--apply]')
  process.exit(2)
}

const log = loadLog(file)
const { gaps, seqs, first, tail } = findGaps(log.rows)
console.log('文件       : ' + file)
console.log('字节       : ' + log.bytes)
console.log('帧数       : ' + log.frames.length)
console.log('事件行数   : ' + log.rows.length)
console.log('带 seq 行数: ' + seqs.length)
console.log('seq 范围   : ' + first + ' -> ' + tail)
console.log('header     : ' + (log.headerText || '(无)').slice(0, 300))
console.log('缺口数     : ' + gaps.length)
for (const g of gaps.slice(0, 20)) {
  console.log(`  gap: 索引 ${g.at}  expected ${g.expected}  got ${g.got}  (缺 ${g.got - g.expected} 个)`)
}
if (gaps.length > 20) console.log(`  ... 还有 ${gaps.length - 20} 个缺口`)

if (gaps.length === 0) {
  console.log('结论: seq 连续，无需修复。')
  process.exit(0)
}

// 找最后一个「连续前缀」的终点：第一个缺口之前那个 seq 所在的行索引
const firstGap = gaps[0]
// firstGap.at 是 seqs 数组里的下标；要映射回 log.rows 里的行索引
let keptSeqCount = 0
let lastGoodSeq = null
let lastGoodRowIndex = null
let rowSeqCursor = 0
for (let i = 0; i < log.rows.length; i++) {
  const r = log.rows[i]
  if (typeof r.seq !== 'number') continue
  if (rowSeqCursor >= firstGap.at) break
  lastGoodSeq = r.seq
  lastGoodRowIndex = i
  rowSeqCursor++
}
console.log(`\n保留前缀   : seq ${first} -> ${lastGoodSeq}  (共 ${rowSeqCursor} 个连续事件，最后一个在行索引 ${lastGoodRowIndex})`)
console.log(`将丢弃     : seq ${gaps[0].got} 起之后的 ${seqs.length - rowSeqCursor} 个事件（含跳号段）`)

if (DRY) {
  console.log('\n[dry] 未写文件。要生成修复文件请加 --fix，要直接覆盖请加 --apply。')
  process.exit(0)
}

// 逐事件重打包：header 一帧 + 每个保留事件一帧，保证 seq 严格连续
const headerText = log.headerText || JSON.stringify(log.header)
const parts = [zlib.zstdCompressSync(Buffer.from(headerText + '\n', 'utf8'))]
let kept = 0
for (let i = 0; i <= lastGoodRowIndex; i++) {
  const r = log.rows[i]
  if (typeof r.seq !== 'number' || r.text === null) continue
  parts.push(zlib.zstdCompressSync(Buffer.from(r.text + '\n', 'utf8')))
  kept++
}
const outBuf = Buffer.concat(parts)

// 备份原件
const stamp = new Date().toISOString().replace(/[:.]/g, '-')
const bak = file + '.corrupt-bak-' + stamp
fs.copyFileSync(file, bak)
console.log('\n备份       : ' + bak + ' (' + fs.statSync(bak).size + 'B)')

if (APPLY) {
  fs.writeFileSync(file, outBuf)
  console.log('已覆盖原文件: ' + file)
} else {
  const fixed = file.replace(/\.zstd$/, '.recovered.zstd')
  fs.writeFileSync(fixed, outBuf)
  console.log('已生成修复件: ' + fixed)
}

console.log(`写入字节   : ${outBuf.length}  (原 ${log.bytes})`)
console.log(`写入事件   : ${kept}  seq ${first} -> ${lastGoodSeq}`)

// 自检
const check = loadLog(APPLY ? file : file.replace(/\.zstd$/, '.recovered.zstd'))
const cg = findGaps(check.rows)
console.log(`自检缺口数 : ${cg.gaps.length}  seq ${cg.first} -> ${cg.tail}`)
if (cg.gaps.length !== 0) {
  console.error('自检失败：仍有缺口')
  process.exit(1)
}
console.log('自检通过：seq 连续，历史可加载。')
