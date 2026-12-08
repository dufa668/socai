#!/usr/bin/env node
// decisions-log.mjs — 决策日志机械件（native-auto wave1 expand 批 decisions-log-progress）。
// 职责：append / count / audit 三子命令，账本 = <cwd>/.socai/<slug>/decisions.log（JSONL，一决策一行）。
// I-2：停点之外每条分叉都必须落一行；I-5：count 是 socai-batch countFixerEvents 的接替数据源
// （run-log.sh runs/*.jsonl 删循环后失效，B3 起 fixer 封顶从本日志计数）。
//
// 用法（exit：0 ok / 1 行硬错或锁超时 / 2 用法错）：
//   node decisions-log.mjs append --slug S --situation X --chose Y --because Z
//        [--alternates a,b] [--rollback r] [--feature F] [--event gate|review|stall|infra|plan|hook]
//   node decisions-log.mjs count --slug S --feature F --event E [--situation X]   → stdout 打条数
//   node decisions-log.mjs audit --slug S [--table <path>]
//        audit exit：0 全绿 / 1 行硬错（非法 JSON、situation 空）或日志不存在（fail-loud，I-2 每分叉必有账）
//        / 2 unknown 占比 >20%（表覆盖不足，警告不拦——调用方自行决定是否扩表）
//
// 行 schema：{ ts: ISO 秒级, situation, chose, because, alternates: string[],
//              rollback?, feature?, event? }。可选键未给不落（无空串噪音）。
// 兼容：orchestrator 手写行（choice/basis 等自选键）audit 只查「合法 JSON + situation 非空」，
//       count 因无 feature/event 键永不命中——旧行是历史账，不是查询对象。
//
// audit 的 unknown 口径以决策表为准：读 --table（缺省本目录 decisions.default.json）里
// trigger.kind==='unknown' 的 situation id（与 decisions.mjs classify 兜底同一 SSOT），不裸比字串。
//
// 并发：append 与 socai-batch flipEntry 同款策略——<file>.lock wx 抢锁（僵锁 30s 抢走，等锁 15s 抛）
//       + 同目录 .tmp → renameSync 原子替换（POSIX 读者永不见半文件）。strategy 复制自
//       socai-batch.mjs acquireListLock/writeListAtomic（不可 import：wave4 要删 socai-batch）。

import {
  closeSync, existsSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, statSync, writeFileSync, writeSync,
} from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const EVENTS = ['gate', 'review', 'stall', 'infra', 'plan', 'hook'];
const UNKNOWN_RATIO_MAX = 0.2; // I-5 审计阈值：unknown 行占比上限（恰好 20% 合法，> 才警告）
const LOCK_TIMEOUT_MS = 15_000;
const LOCK_STEAL_MS = 30_000;
const LOCK_RETRY_MS = 25;

/** 睡 ms 毫秒且不空转烧 CPU（Atomics.wait 主线程可用，同 socai-batch.mjs）。 */
const sleepMs = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

/** 复制自 socai-batch.mjs acquireListLock：wx 抢锁，僵锁按 mtime 抢走，超时抛错。返回 release。 */
function acquireLock(lockPath) {
  const t0 = Date.now();
  for (;;) {
    let stolen = false;
    try {
      const fd = openSync(lockPath, 'wx');
      writeSync(fd, `${JSON.stringify({ pid: process.pid, ts: new Date().toISOString() })}\n`);
      closeSync(fd);
      return () => {
        if (stolen) return;
        stolen = true;
        try {
          rmSync(lockPath);
        } catch {
          /* 僵锁已被他人回收 → 不必再删 */
        }
      };
    } catch (e) {
      if (e.code !== 'EEXIST') throw e;
      try {
        if (Date.now() - statSync(lockPath).mtimeMs > LOCK_STEAL_MS) {
          rmSync(lockPath);
          continue;
        }
      } catch {
        continue; // 锁刚被释放 → 下一轮直接拿到
      }
      if (Date.now() - t0 > LOCK_TIMEOUT_MS) throw new Error(`等锁超时（>${LOCK_TIMEOUT_MS}ms）: ${lockPath}`);
      sleepMs(LOCK_RETRY_MS);
    }
  }
}

/** ISO 秒级时间戳（去毫秒）：2026-12-08T12:34:56Z */
export function isoSeconds(date = new Date()) {
  return date.toISOString().replace(/\.\d{3}Z$/, 'Z');
}

export function logPathFor(slug) {
  return join('.socai', slug, 'decisions.log');
}

/** 追加一行（持锁读-并-原子换）。返回 null 或错误消息字符串。 */
export function appendRecord(slug, record) {
  const p = logPathFor(slug);
  mkdirSync(dirname(p), { recursive: true }); // 锁文件与账本同目录，先建目录再抢锁
  const release = acquireLock(`${p}.lock`);
  try {
    const existing = existsSync(p) ? readFileSync(p, 'utf8') : '';
    // 上一位写者若留下未收尾半行，先补换行保证本记录独立成行（半行合法性与 audit 交代）
    const prefix = existing === '' || existing.endsWith('\n') ? existing : `${existing}\n`;
    mkdirSync(dirname(p), { recursive: true });
    const tmp = `${p}.tmp.${process.pid}.${Date.now()}`;
    writeFileSync(tmp, `${prefix}${JSON.stringify(record)}\n`);
    renameSync(tmp, p);
    return null;
  } catch (e) {
    return e.message;
  } finally {
    release();
  }
}

/** 读账本为对象数组。文件不存在 → { missing: true }；行解析失败 → { bad: [行号] }（.tmp 文件不算行）。 */
export function readLog(slug) {
  const p = logPathFor(slug);
  let raw;
  try {
    raw = readFileSync(p, 'utf8');
  } catch {
    return { missing: true, rows: [], bad: [] };
  }
  const rows = [];
  const bad = [];
  raw.split('\n').forEach((line, i) => {
    if (!line.trim()) return;
    try {
      rows.push({ n: i + 1, rec: JSON.parse(line) });
    } catch {
      bad.push(i + 1);
    }
  });
  return { missing: false, rows, bad };
}

/** 决策表里 kind=unknown 兜底 situation 的 id（与 classify 兜底同源）；表读不到 → 'unknown-fallback'。 */
export function unknownSituationId(tablePath) {
  const file = tablePath ?? join(dirname(fileURLToPath(import.meta.url)), 'decisions.default.json');
  try {
    const table = JSON.parse(readFileSync(file, 'utf8'));
    const u = (table.situations ?? []).find((s) => s?.trigger?.kind === 'unknown');
    if (u?.id) return u.id;
  } catch {
    /* 表缺 → 用常量兜底，audit 仍可用 */
  }
  return 'unknown-fallback';
}

function usage(msg) {
  if (msg) console.error(`用法错: ${msg}`);
  console.error('用法: decisions-log.mjs append --slug S --situation X --chose Y --because Z');
  console.error('           [--alternates a,b] [--rollback r] [--feature F] [--event gate|review|stall|infra|plan|hook]');
  console.error('      decisions-log.mjs count --slug S --feature F --event E [--situation X]');
  console.error('      decisions-log.mjs audit --slug S [--table <path>]');
  return 2;
}

function parseArgs(argv, spec) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith('--')) return { err: `未知参数 ${a}` };
    const key = a.slice(2);
    if (!(key in spec)) return { err: `未知参数 ${a}` };
    if (spec[key] === 'flag') {
      out[key] = true;
    } else {
      const v = argv[++i];
      if (v === undefined) return { err: `${a} 缺值` };
      out[key] = v;
    }
  }
  return { args: out };
}

function cmdAppend(argv) {
  const parsed = parseArgs(argv, { slug: 1, situation: 1, chose: 1, because: 1, alternates: 1, rollback: 1, feature: 1, event: 1 });
  if (parsed.err) return usage(parsed.err);
  const a = parsed.args;
  for (const k of ['slug', 'situation', 'chose', 'because']) {
    if (!a[k]) return usage(`append 缺 --${k}`);
  }
  if (a.event !== undefined && !EVENTS.includes(a.event)) return usage(`--event 不在 ${EVENTS.join('|')}: ${a.event}`);
  const record = {
    ts: isoSeconds(),
    situation: a.situation,
    chose: a.chose,
    because: a.because,
    alternates: a.alternates ? a.alternates.split(',').map((s) => s.trim()).filter(Boolean) : [],
  };
  if (a.rollback !== undefined) record.rollback = a.rollback;
  if (a.feature !== undefined) record.feature = a.feature;
  if (a.event !== undefined) record.event = a.event;
  const err = appendRecord(a.slug, record);
  if (err) {
    console.error(`E: append 失败: ${err}`);
    return 1;
  }
  console.log(`ok ${logPathFor(a.slug)} situation=${record.situation} chose=${record.chose}`);
  return 0;
}

function cmdCount(argv) {
  const parsed = parseArgs(argv, { slug: 1, feature: 1, event: 1, situation: 1 });
  if (parsed.err) return usage(parsed.err);
  const a = parsed.args;
  for (const k of ['slug', 'feature', 'event']) {
    if (!a[k]) return usage(`count 缺 --${k}`);
  }
  const { rows } = readLog(a.slug);
  const n = rows.filter(({ rec }) => rec.feature === a.feature
    && rec.event === a.event
    && (a.situation === undefined || rec.situation === a.situation)).length;
  console.log(String(n));
  return 0;
}

function cmdAudit(argv) {
  const parsed = parseArgs(argv, { slug: 1, table: 1 });
  if (parsed.err) return usage(parsed.err);
  const a = parsed.args;
  if (!a.slug) return usage('audit 缺 --slug');
  const { missing, rows, bad } = readLog(a.slug);
  if (missing) {
    console.error(`E: 日志不存在: ${logPathFor(a.slug)}（I-2 每分叉必有账；尚未分叉过则先 append）`);
    return 1;
  }
  const errors = [];
  for (const n of bad) errors.push(`第 ${n} 行不是合法 JSON`);
  for (const { n, rec } of rows) {
    if (typeof rec !== 'object' || rec === null || Array.isArray(rec)) errors.push(`第 ${n} 行须是 JSON 对象`);
    else if (typeof rec.situation !== 'string' || !rec.situation.trim()) errors.push(`第 ${n} 行 situation 空/缺`);
  }
  if (errors.length > 0) {
    for (const e of errors) console.error(`E: ${e}`);
    console.error(`audit 红: ${logPathFor(a.slug)}（${errors.length} 错）`);
    return 1;
  }
  const unknownId = unknownSituationId(a.table);
  const total = rows.length;
  const unknown = rows.filter(({ rec }) => rec.situation === unknownId).length;
  const pct = total === 0 ? 0 : unknown / total;
  if (pct > UNKNOWN_RATIO_MAX) {
    console.error(`W: unknown（${unknownId}）${unknown}/${total} 行（${Math.round(pct * 100)}%）> 20%——决策表覆盖不足，考虑扩表（警告不拦）`);
    console.log(`audit warn: ${total} 行 unknown=${unknown}（${Math.round(pct * 100)}%）`);
    return 2;
  }
  console.log(`audit ok: ${total} 行 unknown=${unknown}`);
  return 0;
}

export function main(argv) {
  if (argv.length === 0) return usage('缺子命令');
  const head = argv[0];
  if (head === 'append') return cmdAppend(argv.slice(1));
  if (head === 'count') return cmdCount(argv.slice(1));
  if (head === 'audit') return cmdAudit(argv.slice(1));
  if (head === '--help' || head === '-h') return usage();
  return usage(`未知子命令 ${head}`);
}

// 入口守卫（同 decisions.mjs）：直调才 exit，被 import 不动 process。
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  process.exit(main(process.argv.slice(2)));
}
