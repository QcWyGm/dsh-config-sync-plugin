// 只读完整性校验：仓库两处会话副本 vs 本机权威源
// 仅 import session-log-lib.mjs，逐事件 text 集合比对；不修改任何被检查文件。
import fs from 'node:fs';
import path from 'node:path';
import { loadLog, compareSeqs } from './session-log-lib.mjs';

const SOURCES = {
  'plugin-data': 'G:\\dsh-config\\plugin-data\\sessions',
  'conversations': 'G:\\dsh-config\\conversations\\sessions',
};
const AUTH_ROOT = 'C:\\Users\\Administrator\\.dsh\\sessions';
const TARGET = 'session.v4.jsonl.zstd';
const RX_SESSION = /session-([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12})/;
const RX_UUID_END = /([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12})$/;
const PRINT_ALL = process.argv.includes('--all');
const li = process.argv.indexOf('--limit');
const LIMIT = li >= 0 ? Number.parseInt(process.argv[li + 1], 10) : Infinity;

function walk(dir, out = []) {
  let entries;
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); }
  catch (e) { console.log('WALK_ERROR ' + JSON.stringify({ dir, error: e.message })); return out; }
  for (const e of entries) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walk(p, out);
    else if (e.name === TARGET) out.push(p);
  }
  return out;
}

function sessionIdOf(file) {
  const parent = path.basename(path.dirname(file));
  const m = RX_SESSION.exec(parent) || RX_UUID_END.exec(parent);
  return m ? m[1].toLowerCase() : null;
}

function buildIndex(root) {
  const map = new Map();
  let total = 0, noId = 0;
  for (const f of walk(root)) {
    total++;
    const id = sessionIdOf(f);
    if (!id) { noId++; continue; }
    if (!map.has(id)) map.set(id, []);
    map.get(id).push(f);
  }
  return { map, total, noId };
}

// 宽松比对：解析每行 JSON，递归删除 cwd/workspace 相关键后再序列化
const PATH_KEY = /cwd|workspace|wsdir|workdir|dirtmpl|dirname/i;
function normalizeText(text) {
  if (text == null) return text;
  let obj;
  try { obj = JSON.parse(text); } catch { return text; }
  const clean = (v) => {
    if (Array.isArray(v)) return v.map(clean);
    if (v && typeof v === 'object') {
      const o = {};
      for (const [k, val] of Object.entries(v)) {
        if (PATH_KEY.test(k)) continue;
        o[k] = clean(val);
      }
      return o;
    }
    return v;
  };
  try { return JSON.stringify(clean(obj)); } catch { return text; }
}

function magicOf(file) {
  try {
    const fd = fs.openSync(file, 'r');
    const b = Buffer.alloc(4);
    fs.readSync(fd, b, 0, 4, 0);
    fs.closeSync(fd);
    return b.toString('hex');
  } catch (e) { return 'READ_ERR:' + e.message; }
}

function compareLogs(oldLog, authLog) {
  const oldTexts = oldLog.rows.map((r) => r.text).filter((t) => t != null);
  const authTexts = authLog.rows.map((r) => r.text).filter((t) => t != null);
  const oldSet = new Set(oldTexts);
  const authSet = new Set(authTexts);
  let strictLost = 0;
  for (const t of oldSet) if (!authSet.has(t)) strictLost++;

  const oldNorm = new Set(oldTexts.map(normalizeText));
  const authNorm = new Set(authTexts.map(normalizeText));
  let lenientLost = 0;
  for (const t of oldNorm) if (!authNorm.has(t)) lenientLost++;

  const seq = compareSeqs(oldLog.rows, authLog.rows);
  return {
    oldEvents: oldTexts.length,
    oldUnique: oldSet.size,
    authEvents: authTexts.length,
    authUnique: authSet.size,
    strictLost,
    lenientLost,
    seqRelation: seq.relation,
    seqOnlyA: seq.onlyA.length,
    seqOnlyB: seq.onlyB.length,
  };
}

function main() {
  const t0 = Date.now();
  const auth = buildIndex(AUTH_ROOT);
  console.log('INDEX ' + JSON.stringify({ root: 'authority', files: auth.total, sessionIds: auth.map.size, noId: auth.noId }));
  const out = {};

  for (const [label, root] of Object.entries(SOURCES)) {
    const idx = buildIndex(root);
    console.log('INDEX ' + JSON.stringify({ root: label, files: idx.total, sessionIds: idx.map.size, noId: idx.noId }));

    const stats = {
      source: label,
      totalSessions: idx.map.size,
      processed: 0,
      noAuthorityMatch: 0,
      oldParseError: 0,
      authParseError: 0,
      strictOk: 0,
      lenientOnly: 0,
      realLost: 0,
      totalStrictLost: 0,
      totalLenientLost: 0,
      seqRelations: {},
    };
    const highRisk = [];
    const notable = [];
    let n = 0;

    for (const [id, files] of idx.map) {
      n++;
      if (n > LIMIT) break;
      const oldFile = files[0];
      const authFiles = auth.map.get(id);
      const rec = { source: label, sessionId: id, oldMagic: magicOf(oldFile), authFile: authFiles ? authFiles[0] : null };

      if (!authFiles) {
        stats.noAuthorityMatch++;
        rec.status = 'NO_AUTHORITY_MATCH';
        highRisk.push({ source: label, sessionId: id, oldFile, oldMagic: rec.oldMagic });
        if (PRINT_ALL) console.log('SESSION ' + JSON.stringify(rec));
        continue;
      }

      let oldLog, authLog;
      try { oldLog = loadLog(oldFile); }
      catch (e) {
        stats.oldParseError++;
        rec.status = 'OLD_PARSE_ERROR';
        rec.error = e.message;
        try { const al = loadLog(authFiles[0]); rec.authEvents = al.rows.length; rec.authMagic = magicOf(authFiles[0]); }
        catch (e2) { rec.authParseError = e2.message; }
        notable.push(rec);
        if (PRINT_ALL) console.log('SESSION ' + JSON.stringify(rec));
        continue;
      }
      try { authLog = loadLog(authFiles[0]); }
      catch (e) {
        stats.authParseError++;
        rec.status = 'AUTH_PARSE_ERROR';
        rec.error = e.message;
        notable.push(rec);
        if (PRINT_ALL) console.log('SESSION ' + JSON.stringify(rec));
        continue;
      }

      const cmp = compareLogs(oldLog, authLog);
      Object.assign(rec, cmp);
      rec.authMagic = magicOf(authFiles[0]);
      stats.seqRelations[cmp.seqRelation] = (stats.seqRelations[cmp.seqRelation] || 0) + 1;
      stats.totalStrictLost += cmp.strictLost;
      stats.totalLenientLost += cmp.lenientLost;
      if (cmp.strictLost === 0) { rec.status = 'STRICT_OK'; stats.strictOk++; }
      else if (cmp.lenientLost === 0) { rec.status = 'LENIENT_ONLY'; stats.lenientOnly++; }
      else { rec.status = 'REAL_LOST'; stats.realLost++; notable.push(rec); }
      if (PRINT_ALL) console.log('SESSION ' + JSON.stringify(rec));

      stats.processed++;
      if (n % 100 === 0) console.error('PROGRESS ' + JSON.stringify({ source: label, done: n, total: Math.min(idx.map.size, LIMIT), elapsedSec: Math.round((Date.now() - t0) / 1000) }));
    }

    out[label] = { stats, highRisk, notableCount: notable.length, notableSample: notable.slice(0, 12) };
    console.log('SOURCE_DONE ' + JSON.stringify({ source: label, stats, highRiskCount: highRisk.length, notableCount: notable.length }));
  }

  const s1 = out['plugin-data'].stats;
  const s2 = out['conversations'].stats;
  const global = {
    pluginDataSessions: s1.totalSessions,
    conversationsSessions: s2.totalSessions,
    totalRepoCopySessions: s1.totalSessions + s2.totalSessions,
    noAuthorityMatch: s1.noAuthorityMatch + s2.noAuthorityMatch,
    oldParseError: s1.oldParseError + s2.oldParseError,
    authParseError: s1.authParseError + s2.authParseError,
    totalStrictLost: s1.totalStrictLost + s2.totalStrictLost,
    totalLenientLost: s1.totalLenientLost + s2.totalLenientLost,
    seqRelations: {
      'plugin-data': s1.seqRelations,
      'conversations': s2.seqRelations,
    },
    elapsedSec: Math.round((Date.now() - t0) / 1000),
  };
  console.log('GLOBAL ' + JSON.stringify(global));
  console.log('HIGH_RISK ' + JSON.stringify([...out['plugin-data'].highRisk, ...out['conversations'].highRisk]));
  console.log('NOTABLE_SAMPLE ' + JSON.stringify({ 'plugin-data': out['plugin-data'].notableSample, 'conversations': out['conversations'].notableSample }));
}

main();
