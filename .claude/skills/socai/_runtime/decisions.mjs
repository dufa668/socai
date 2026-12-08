#!/usr/bin/env node
// decisions.mjs — 决策表 validator + 机械 classify（native-auto wave1 expand 批）
// 合同：.socai/native-auto/decisions.json（规划者定稿即合同）＝ _runtime/decisions.default.json 原样拷贝；
//       停点枚举 SSOT = specs/socai/native-orchestration.spec.md「## 停点」节（无序列表恰好 5 项，
//       每项首个 `code` token 为停点类 id）。
//
// 用法（validate 是缺省子命令，init.sh 以裸文件形态直调）：
//   node decisions.mjs validate <file> [--spec <path>]     exit 0 ok / 1 校验错 / 2 用法错
//   node decisions.mjs <file> [--spec <path>]              同上
//   node decisions.mjs classify --kind <K> [--attempt <N>] [--has-blocker] [--text-file <F>] [--table <path>]
//       命中 → stdout 打唯一 situation id，exit 0；全不命中 → unknown 兜底 situation id，仍 exit 0。
//       --table 缺省 = 本文件同目录 decisions.default.json。
//
// schema：{ stall_timeout_min: int 1..60, situations: [...] }；
//   situation = { id: ^[a-z0-9-]+$ 全表唯一, trigger: { kind, attempt?, blocker?, text_any? },
//                 options: ≥2 个 { id, label 非空 }, recommended === options[0].id（I-3）,
//                 rollback 非空, stop?: 停点类 }。非停点 situation 不许带 stop 键值语义外的东西。
//
// classify 匹配规则（结构化匹配，不做自由正则；与 decisions.json _comment 逐字一致）：
//   ① kind=unknown 的 situation 恰好 1 条，作全不命中兜底；
//   ② 同 kind 内按数组序取第一个满足：trigger.attempt 缺省或 == attempt ∧
//      trigger.blocker 缺省或 == blocker ∧ trigger.text_any 缺省或任一关键字
//      （大小写不敏感 substring）命中 text；
//   ③ kind 由调用方按事件源给（verify 红 → gate_red；reviewer verdict 有 blocker → review_blocker；
//      mtime 超时 → executor_stall；plan-revise 红 → plan_mismatch；spawn 失败 → infra_fail；
//      cherry-pick 冲突 → merge_conflict；artifact 门红 → artifact_failed；
//      fixer ≥3 轮 → fixer_exhausted）。
//   计划 review C2 实证：正则互斥不成立（超时用例也 exit 1、blocker 非空 verdict 恒 CONCERNS），
//   所以匹配输入必须结构化——trigger 出现枚举外键（如已废弃的 match 字符串）即校验错。
//
// --spec 行为：spec 文件存在 → 抽「## 停点」枚举（须恰好 5 类），表内 stop 值集合必须与枚举互等
//   （少/多/不在枚举都 error）；spec 文件不存在（同波 native-orchestration-spec 批未落地）→
//   stderr 提示并跳过停点枚举校验，结构合法仍 exit 0（repo-notes「exit 3 SKIP」语义的 validate 等价物）。

import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const KINDS = [
  'gate_red',
  'review_blocker',
  'executor_stall',
  'plan_mismatch',
  'infra_fail',
  'merge_conflict',
  'artifact_failed',
  'fixer_exhausted',
  'unknown',
];
const TRIGGER_KEYS = new Set(['kind', 'attempt', 'blocker', 'text_any']);
const ID_RE = /^[a-z0-9-]+$/;
const STOP_RE = /^[a-z][a-z0-9_]*$/;
const STALL_MIN = 1;
const STALL_MAX = 60;
const STOP_COUNT = 5; // I-4：停点类恰好 5 种

function usage(msg) {
  if (msg) console.error(`用法错: ${msg}`);
  console.error('用法: decisions.mjs validate <file> [--spec <path>] | <file> [--spec <path>]');
  console.error('      decisions.mjs classify --kind <K> [--attempt <N>] [--has-blocker] [--text-file <F>] [--table <path>]');
  return 2;
}

function loadJson(file) {
  let raw;
  try {
    raw = readFileSync(file, 'utf8');
  } catch (err) {
    return { err: `表文件读不到 ${file}: ${err.code ?? err.message}` };
  }
  try {
    return { table: JSON.parse(raw) };
  } catch (err) {
    return { err: `表不是合法 JSON ${file}: ${err.message}` };
  }
}

// 从 spec 文本抽「## 停点」节的无序列表类 id：每项首个 `code` token，缺 token 或项数 ≠5 都算坏 spec。
export function extractStopPoints(specText) {
  const lines = specText.split('\n');
  const start = lines.findIndex((l) => /^##\s+停点\s*$/.test(l.trim()));
  if (start === -1) return { err: 'spec 缺「## 停点」节（须有 `## 停点` 一级小节）' };
  const stops = [];
  for (const line of lines.slice(start + 1)) {
    if (/^##\s/.test(line)) break;
    const item = line.match(/^[-*]\s+(.*)$/);
    if (!item) continue;
    const token = item[1].match(/`([a-z][a-z0-9_]*)`/) ?? item[1].match(/^([a-z][a-z0-9_]*)\b/);
    if (!token) return { err: `spec 停点列表项缺类 id（须 \`code\` 或裸 id）：${item[1].slice(0, 40)}` };
    stops.push(token[1]);
  }
  if (stops.length !== STOP_COUNT || new Set(stops).size !== STOP_COUNT) {
    return { err: `spec 停点枚举须恰好 ${STOP_COUNT} 类且互异，实得 ${stops.length} 项/${new Set(stops).size} 异: ${stops.join(', ')}` };
  }
  return { stops };
}

function validateTable(table, stops) {
  const errors = [];
  const err = (msg) => errors.push(msg);
  if (typeof table !== 'object' || table === null || Array.isArray(table)) {
    return [`顶层须是对象 { stall_timeout_min, situations }`];
  }
  const { stall_timeout_min, situations } = table;
  if (!Number.isInteger(stall_timeout_min) || stall_timeout_min < STALL_MIN || stall_timeout_min > STALL_MAX) {
    err(`stall_timeout_min 须 int ${STALL_MIN}..${STALL_MAX}，实得 ${JSON.stringify(stall_timeout_min)}`);
  }
  if (!Array.isArray(situations) || situations.length === 0) {
    err('situations 须非空数组');
    return errors;
  }
  const seenIds = new Set();
  const seenStops = new Set();
  let unknownCount = 0;
  situations.forEach((s, i) => {
    const at = `situations[${i}]`;
    if (typeof s?.id !== 'string' || !ID_RE.test(s.id)) {
      err(`${at}.id 须匹配 ^[a-z0-9-]+$，实得 ${JSON.stringify(s?.id)}`);
    } else if (seenIds.has(s.id)) {
      err(`${at}.id 重复: ${s.id}`);
    } else {
      seenIds.add(s.id);
    }
    const t = s?.trigger;
    if (typeof t !== 'object' || t === null || Array.isArray(t)) {
      err(`${at}.trigger 须对象`);
    } else {
      if (!KINDS.includes(t.kind)) err(`${at}.trigger.kind 不在 9 种枚举: ${JSON.stringify(t.kind)}`);
      for (const key of Object.keys(t)) {
        if (!TRIGGER_KEYS.has(key)) err(`${at}.trigger.${key} 不是结构化键（只许 kind/attempt/blocker/text_any）`);
      }
      if (t.attempt !== undefined && (!Number.isInteger(t.attempt) || t.attempt < 1)) {
        err(`${at}.trigger.attempt 须 ≥1 整数`);
      }
      if (t.blocker !== undefined && typeof t.blocker !== 'boolean') {
        err(`${at}.trigger.blocker 须 boolean`);
      }
      if (t.text_any !== undefined) {
        const ok = Array.isArray(t.text_any) && t.text_any.length > 0 && t.text_any.every((k) => typeof k === 'string' && k.length > 0);
        if (!ok) err(`${at}.trigger.text_any 须非空字符串数组`);
      }
      if (t.kind === 'unknown') unknownCount += 1;
    }
    const opts = s?.options;
    if (!Array.isArray(opts) || opts.length < 2) {
      err(`${at}.options 须 ≥2 个，实得 ${Array.isArray(opts) ? opts.length : JSON.stringify(typeof opts)}`);
    } else {
      opts.forEach((o, j) => {
        if (typeof o?.id !== 'string' || o.id.length === 0) err(`${at}.options[${j}].id 须非空字符串`);
        if (typeof o?.label !== 'string' || o.label.length === 0) err(`${at}.options[${j}].label 须非空字符串`);
      });
      if (typeof s?.recommended !== 'string' || s.recommended !== opts[0]?.id) {
        err(`${at}.recommended 须 === options[0].id（I-3）: recommended=${JSON.stringify(s?.recommended)} options[0]=${JSON.stringify(opts[0]?.id)}`);
      }
    }
    if (typeof s?.rollback !== 'string' || s.rollback.length === 0) {
      err(`${at}.rollback 须非空字符串`);
    }
    if (s?.stop !== undefined) {
      if (typeof s.stop !== 'string' || !STOP_RE.test(s.stop)) {
        err(`${at}.stop 须停点类 id（^[a-z][a-z0-9_]*$），实得 ${JSON.stringify(s.stop)}`);
      } else {
        seenStops.add(s.stop);
        if (stops && !stops.includes(s.stop)) err(`${at}.stop 不在 spec 停点枚举: ${s.stop}`);
      }
    }
  });
  if (unknownCount === 0) err('缺 kind=unknown 的兜底 situation（须恰好 1 条）');
  if (unknownCount > 1) err(`kind=unknown 的 situation 须恰好 1 条，实得 ${unknownCount}`);
  if (stops) {
    for (const want of stops) {
      if (!seenStops.has(want)) err(`停点枚举 ${want} 无 situation 覆盖（表内 stop 集合须与 spec 枚举互等）`);
    }
  }
  return errors;
}

function validate(file, specPath) {
  const { table, err: loadErr } = loadJson(file);
  if (loadErr) {
    console.error(`E: ${loadErr}`);
    return 1;
  }
  let stops = null;
  if (specPath !== undefined) {
    let specText;
    try {
      specText = readFileSync(specPath, 'utf8');
    } catch {
      console.error(`W: --spec 文件读不到（${specPath}）——同波 spec 批未落地？跳过停点枚举校验（SKIP 语义）`);
    }
    if (specText !== undefined) {
      const parsed = extractStopPoints(specText);
      if (parsed.err) {
        console.error(`E: ${parsed.err}`);
        return 1;
      }
      stops = parsed.stops;
    }
  }
  const errors = validateTable(table, stops);
  if (errors.length > 0) {
    for (const e of errors) console.error(`E: ${e}`);
    console.error(`validate 红: ${file}（${errors.length} 错）`);
    return 1;
  }
  console.log(`ok ${file}${stops ? ` stops=[${stops.join(',')}]` : ''}`);
  return 0;
}

function parseClassifyArgs(argv) {
  const args = { kind: undefined, attempt: undefined, blocker: false, textFile: undefined, table: undefined };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--kind') args.kind = argv[++i];
    else if (a === '--attempt') args.attempt = argv[++i];
    else if (a === '--has-blocker') args.blocker = true;
    else if (a === '--text-file') args.textFile = argv[++i];
    else if (a === '--table') args.table = argv[++i];
    else return { err: `未知参数 ${a}` };
  }
  if (args.kind === undefined) return { err: 'classify 缺 --kind' };
  if (!KINDS.includes(args.kind)) return { err: `--kind 不在 9 种枚举: ${args.kind}` };
  if (args.attempt !== undefined) {
    args.attempt = Number(args.attempt);
    if (!Number.isInteger(args.attempt) || args.attempt < 1) return { err: `--attempt 须 ≥1 整数` };
  }
  return { args };
}

function classify(argv) {
  const parsed = parseClassifyArgs(argv);
  if (parsed.err) return usage(parsed.err);
  const { kind, attempt, blocker, textFile, table: tablePath } = parsed.args;

  let text = '';
  if (textFile !== undefined) {
    try {
      text = readFileSync(textFile, 'utf8');
    } catch {
      return usage(`--text-file 读不到: ${textFile}`);
    }
  }

  const tableFile = tablePath ?? join(dirname(fileURLToPath(import.meta.url)), 'decisions.default.json');
  const { table, err: loadErr } = loadJson(tableFile);
  if (loadErr) {
    console.error(`E: ${loadErr}`);
    return 1;
  }
  const errors = validateTable(table, null);
  if (errors.length > 0) {
    for (const e of errors) console.error(`E: ${e}`);
    return 1;
  }

  const needle = text.toLowerCase();
  for (const s of table.situations) {
    const t = s.trigger;
    if (t.kind !== kind) continue;
    if (t.attempt !== undefined && t.attempt !== attempt) continue;
    if (t.blocker !== undefined && t.blocker !== blocker) continue;
    if (t.text_any !== undefined && !t.text_any.some((k) => needle.includes(k.toLowerCase()))) continue;
    console.log(s.id);
    return 0;
  }
  const fallback = table.situations.find((s) => s.trigger.kind === 'unknown');
  console.log(fallback.id);
  return 0;
}

export function main(argv) {
  if (argv.length === 0) return usage('缺子命令或文件');
  const head = argv[0];
  if (head === 'validate') {
    const file = argv[1];
    if (file === undefined || file.startsWith('--')) return usage('validate 缺 <file>');
    const specIdx = argv.indexOf('--spec');
    return validate(file, specIdx === -1 ? undefined : argv[specIdx + 1]);
  }
  if (head === 'classify') return classify(argv.slice(1));
  if (head === '--help' || head === '-h') return usage();
  // 裸文件形态（init.sh 直调）
  if (head.startsWith('--')) return usage(`未知参数 ${head}`);
  const specIdx = argv.indexOf('--spec');
  return validate(head, specIdx === -1 ? undefined : argv[specIdx + 1]);
}

// 入口守卫：相对路径直调（init.sh 的 node "$D" 形态）也要成立，否则 validator 静默 no-op。
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  process.exit(main(process.argv.slice(2)));
}
