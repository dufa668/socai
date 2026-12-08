#!/usr/bin/env node
// progress.mjs — 账本进度机械件（native-auto wave1 expand 批 decisions-log-progress）。
// 职责：write / check / render 三子命令，账本 = <cwd>/.socai/<slug>/feature_list.json。
// write 给 entry 补 status/commit/finished_at（executor 开工写 running、收工写 passed/stopped/aborted）；
// passes/commit 的翻账仍是 socai-batch flip 的事（I8 单写者），本工具只在其上叠进度字段。
//
// 用法（exit：0 ok / 1 check 有红 / 2 用法错、entry 不在、账本缺/坏或锁超时）：
//   node progress.mjs write --slug S --feature F --status running|passed|stopped|aborted [--commit C]
//   node progress.mjs check --slug S     → 逐 entry 验三条，红列 stderr
//   node progress.mjs render --slug S    → `#<wave> <id> <status> <commit8>` 一行一条 + 末行汇总
//
// write 语义：--status running 不落 finished_at（未完）；passed|stopped|aborted 落 ts（ISO 秒级）。
//   --commit 须 7-40 位 hex（同 flipEntry 口径）。只动本 entry，其余 entry 字节不变（JSON.parse→
//   改一个→stringify 整表，未触及 entry 原样回写）。
// check 三条红（entry 只列这三条，不越权加第四条）：
//   ① 有 commit 无 finished_at（flip 过但 progress 没写——半迁移态）
//   ② status 不在 4 种枚举
//   ③ passes:true 但 status≠passed（已翻账却 aborted/stopped/running——账实不符）
// render：无 wave→`#-`，无 status→`-`，无 commit→`-`；汇总 `summary: total=N passed=A running=B
//   stopped=C aborted=D pending=P`（pending = 还没写 status 的 entry）。
//
// 并发：同 decisions-log.mjs —— 复制 socai-batch.mjs acquireListLock/writeListAtomic 策略
//       （wx 抢锁 + 僵锁 30s 抢走 + 等锁 15s 抛 + .tmp→renameSync 原子替换）。不可 import：
//       wave4 要删 socai-batch.mjs。

import {
  closeSync, existsSync, openSync, readFileSync, renameSync, rmSync, statSync, writeFileSync, writeSync,
} from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const STATUSES = ['running', 'passed', 'stopped', 'aborted'];
const SHA_RE = /^[0-9a-fA-F]{7,40}$/;
const LOCK_TIMEOUT_MS = 15_000;
const LOCK_STEAL_MS = 30_000;
const LOCK_RETRY_MS = 25;
const STATUSES_ONE = STATUSES; // render 汇总键与枚举同源

const sleepMs = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

/** ISO 秒级时间戳（去毫秒）。 */
export function isoSeconds(date = new Date()) {
  return date.toISOString().replace(/\.\d{3}Z$/, 'Z');
}

export function listPathFor(slug) {
  return join('.socai', slug, 'feature_list.json');
}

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

/** 账本原子写（同 socai-batch.mjs writeListAtomic）：同目录 .tmp + renameSync。 */
function writeListAtomic(flPath, data) {
  const tmp = `${flPath}.tmp.${process.pid}.${Date.now()}`;
  writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`);
  renameSync(tmp, flPath);
}

/** 读账本。返回 { err } 或 { list }。 */
function readList(slug) {
  const flPath = listPathFor(slug);
  if (!existsSync(flPath)) return { err: `账本不在: ${flPath}` };
  let list;
  try {
    list = JSON.parse(readFileSync(flPath, 'utf8'));
  } catch (e) {
    return { err: `feature_list.json 不是合法 JSON: ${e.message}` };
  }
  if (!Array.isArray(list)) return { err: 'feature_list.json 顶层必须是数组' };
  return { list };
}

function usage(msg) {
  if (msg) console.error(`用法错: ${msg}`);
  console.error('用法: progress.mjs write --slug S --feature F --status running|passed|stopped|aborted [--commit C]');
  console.error('      progress.mjs check --slug S');
  console.error('      progress.mjs render --slug S');
  return 2;
}

function parseArgs(argv, spec) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith('--')) return { err: `未知参数 ${a}` };
    const key = a.slice(2);
    if (!(key in spec)) return { err: `未知参数 ${a}` };
    const v = argv[++i];
    if (v === undefined) return { err: `${a} 缺值` };
    out[key] = v;
  }
  return { args: out };
}

function cmdWrite(argv) {
  const parsed = parseArgs(argv, { slug: 1, feature: 1, status: 1, commit: 1 });
  if (parsed.err) return usage(parsed.err);
  const a = parsed.args;
  if (!a.slug) return usage('write 缺 --slug');
  if (!a.feature) return usage('write 缺 --feature');
  if (!STATUSES.includes(a.status)) return usage(`--status 不在 ${STATUSES.join('|')}: ${a.status || '∅'}`);
  if (a.commit !== undefined && !SHA_RE.test(a.commit)) {
    return usage(`--commit 须是 git sha（7-40 位 hex），得到: ${a.commit}`);
  }
  const flPath = listPathFor(a.slug);
  if (!existsSync(flPath)) {
    console.error(`E: 账本不在: ${flPath}`);
    return 2;
  }
  let release;
  try {
    release = acquireLock(`${flPath}.lock`);
  } catch (e) {
    console.error(`E: ${e.message}`);
    return 1;
  }
  try {
    const { list, err } = readList(a.slug);
    if (err) {
      console.error(`E: ${err}`);
      return 2;
    }
    const me = list.find((e) => e && e.id === a.feature);
    if (!me) {
      console.error(`E: feature "${a.feature}" 不在 ${flPath}`);
      return 2;
    }
    me.status = a.status;
    if (a.commit !== undefined) me.commit = a.commit;
    if (a.status === 'running') delete me.finished_at;
    else me.finished_at = isoSeconds();
    writeListAtomic(flPath, list);
  } finally {
    release();
  }
  console.log(`ok ${a.feature} status=${a.status}${a.commit !== undefined ? ` commit=${a.commit.slice(0, 8)}` : ''}`);
  return 0;
}

/** check 三条红（与文件头逐字一致）。返回红消息数组。 */
export function checkViolations(list) {
  const reds = [];
  for (const e of list) {
    const id = e?.id ?? '(无 id)';
    if (e?.status !== undefined && !STATUSES_ONE.includes(e.status)) {
      reds.push(`${id}: status 不在 ${STATUSES_ONE.join('|')}: ${JSON.stringify(e.status)}`);
    }
    if (typeof e?.commit === 'string' && e.commit && !e?.finished_at) {
      reds.push(`${id}: 有 commit 无 finished_at（flip 过但 progress 没写）`);
    }
    if (e?.passes === true && e?.status !== 'passed') {
      reds.push(`${id}: passes:true 但 status=${JSON.stringify(e.status ?? null)}≠passed（账实不符）`);
    }
  }
  return reds;
}

function cmdCheck(argv) {
  const parsed = parseArgs(argv, { slug: 1 });
  if (parsed.err) return usage(parsed.err);
  if (!parsed.args.slug) return usage('check 缺 --slug');
  const { list, err } = readList(parsed.args.slug);
  if (err) {
    console.error(`E: ${err}`);
    return 2;
  }
  const reds = checkViolations(list);
  if (reds.length > 0) {
    for (const r of reds) console.error(`E: ${r}`);
    console.error(`check 红: ${listPathFor(parsed.args.slug)}（${reds.length} 红）`);
    return 1;
  }
  console.log(`check ok: ${list.length} entries`);
  return 0;
}

function cmdRender(argv) {
  const parsed = parseArgs(argv, { slug: 1 });
  if (parsed.err) return usage(parsed.err);
  if (!parsed.args.slug) return usage('render 缺 --slug');
  const { list, err } = readList(parsed.args.slug);
  if (err) {
    console.error(`E: ${err}`);
    return 2;
  }
  const tally = { total: list.length, passed: 0, running: 0, stopped: 0, aborted: 0, pending: 0 };
  for (const e of list) {
    const wave = Number.isInteger(e?.wave) ? e.wave : '-';
    const status = STATUSES_ONE.includes(e?.status) ? e.status : '-';
    const commit = typeof e?.commit === 'string' && e.commit ? e.commit.slice(0, 8) : '-';
    console.log(`#${wave} ${e?.id ?? '(无 id)'} ${status} ${commit}`);
    if (!STATUSES_ONE.includes(e?.status)) tally.pending += 1;
    else tally[e.status] += 1;
  }
  console.log(`summary: total=${tally.total} passed=${tally.passed} running=${tally.running} stopped=${tally.stopped} aborted=${tally.aborted} pending=${tally.pending}`);
  return 0;
}

export function main(argv) {
  if (argv.length === 0) return usage('缺子命令');
  const head = argv[0];
  if (head === 'write') return cmdWrite(argv.slice(1));
  if (head === 'check') return cmdCheck(argv.slice(1));
  if (head === 'render') return cmdRender(argv.slice(1));
  if (head === '--help' || head === '-h') return usage();
  return usage(`未知子命令 ${head}`);
}

// 入口守卫（同 decisions.mjs）：直调才 exit，被 import 不动 process。
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  process.exit(main(process.argv.slice(2)));
}
