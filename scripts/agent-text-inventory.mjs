#!/usr/bin/env node
// agent-text-inventory.mjs — inv-inventory-collect：agent-facing 文本盘点（文件/tier/字节/JSON）
// 零依赖（node 内建 fs/path/url）。CLI：无参 = 人读表（bytes 降序）；--json = stdout 单行 JSON。
//
// 口径：
// - files[].bytes = 整文件字节；by_tier['0'] 只累计非 disable 的 skill/agent 的 description 值字节，
//   by_tier['1'..'3'] 按整文件 bytes 累计（tier0 是"常驻预算"，tier1-3 是"按需预算"，两者不重合相加）。
// - total_bytes = Σ files[].bytes（物理总量，≠ Σ by_tier）。
// - skill-reference 的 tier 跟随父 skill：disable → 2，否则 1（孤儿 references 无父 SKILL.md → 1）。
// - frontmatter 无闭合 --- 或无 description → description_bytes:null，不崩。
import { readdirSync, readFileSync, statSync, existsSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const EXCLUDED_DIR_NAMES = new Set(['.git', 'node_modules', '.socai', 'test-fixtures', 'plans']);
const EXCLUDED_LOGS_CHILDREN = new Set(['snapshots', 'runs']);

function shouldSkipDir(name, parentRel) {
  if (EXCLUDED_DIR_NAMES.has(name)) return true;
  if (parentRel === 'logs' && EXCLUDED_LOGS_CHILDREN.has(name)) return true;
  return false;
}

/** 深度优先收集 root 下所有文件（rel 路径，'/' 分隔），按目录名字序保证确定性。 */
function walkFiles(root, dir = root, parentRel = '', out = []) {
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  for (const e of entries) {
    const abs = path.join(dir, e.name);
    const rel = parentRel ? `${parentRel}/${e.name}` : e.name;
    if (e.isDirectory()) {
      if (shouldSkipDir(e.name, parentRel)) continue;
      walkFiles(root, abs, rel, out);
    } else if (e.isFile()) {
      out.push({ abs, rel });
    }
  }
  return out;
}

// ---- frontmatter（最小 YAML：description 纯量 + disable-model-invocation）----

/** 闭合 --- 的 frontmatter 行数组；未闭合/无 frontmatter → null。 */
function frontmatterLines(raw) {
  if (!raw.startsWith('---')) return null;
  const firstNl = raw.indexOf('\n');
  if (firstNl === -1) return null;
  const lines = raw.slice(firstNl + 1).split('\n');
  for (let i = 0; i < lines.length; i++) {
    if (lines[i].trim() === '---') return lines.slice(0, i);
  }
  return null;
}

/** 折叠(`>`)/字面(`|`)块的正文行：缩进或空行，遇顶格非空行停。 */
function blockBodyLines(lines, startIdx) {
  const body = [];
  for (let j = startIdx; j < lines.length; j++) {
    const line = lines[j];
    if (line.trim() === '') {
      body.push('');
      continue;
    }
    if (!/^\s/.test(line)) break;
    body.push(line);
  }
  return body;
}

function stripQuotes(s) {
  if (s.length >= 2 && ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'")))) {
    return s.slice(1, -1);
  }
  return s;
}

/** description 纯量 → 字符串值；键缺失 → null。块标量折行 `>`→单空格、`|`→换行（缩进近似剥除）。 */
function extractDescription(fmLines) {
  for (let i = 0; i < fmLines.length; i++) {
    const m = fmLines[i].match(/^description:(.*)$/);
    if (!m) continue;
    const rest = m[1].trim();
    const bm = rest.match(/^([>|])([0-9]*)([-+]?)$/);
    if (bm) {
      const folded = bm[1] === '>';
      const strip = bm[3] === '-';
      const body = blockBodyLines(fmLines, i + 1);
      const indents = body.filter((l) => l !== '').map((l) => l.match(/^ */)[0].length);
      const baseIndent = indents.length ? Math.min(...indents) : 0;
      const dedented = body.map((l) => (l === '' ? '' : l.slice(Math.min(baseIndent, l.match(/^ */)[0].length))));
      let value = '';
      if (folded) {
        for (const piece of dedented) {
          const t = piece.trim();
          if (t === '') value += '\n';
          else value += (value && !value.endsWith('\n') ? ' ' : '') + t;
        }
      } else {
        value = dedented.join('\n');
      }
      value = value.replace(/[\n \t]+$/, '');
      if (!strip && value) value += '\n';
      return value;
    }
    if (rest) return stripQuotes(rest);
    return null;
  }
  return null;
}

function parseMeta(raw) {
  const fmLines = frontmatterLines(raw);
  if (!fmLines) return { description: null, disable: false };
  const desc = extractDescription(fmLines);
  const disable = fmLines.some((l) => /^disable-model-invocation:\s*true\s*$/.test(l));
  return { description: desc, disable };
}

// ---- 候选与 kind/tier ----

const KIND = {
  AGENTS_MD: 'agents-md',
  README: 'readme',
  AGENT: 'agent',
  SKILL: 'skill',
  SKILL_REFERENCE: 'skill-reference',
  PROMPT: 'prompt',
  GUIDE: 'guide',
  DECISION: 'decision',
  SPEC: 'spec',
};

function classify(rel) {
  if (rel === 'AGENTS.md') return { kind: KIND.AGENTS_MD, tier: 1 };
  if (rel === 'README.md') return { kind: KIND.README, tier: 3 };
  let m = rel.match(/^\.claude\/agents\/[^/]+\.md$/);
  if (m) return { kind: KIND.AGENT, tier: 1 };
  m = rel.match(/^\.claude\/skills\/([^/]+)\/SKILL\.md$/);
  if (m) return { kind: KIND.SKILL, tier: null, skillDir: m[1] }; // tier 视 disable 而定
  m = rel.match(/^\.claude\/skills\/([^/]+)\/references\/.+\.md$/);
  if (m) return { kind: KIND.SKILL_REFERENCE, tier: null, skillDir: m[1] }; // tier 跟随父 skill
  m = rel.match(/^\.claude\/skills\/[^/]+\/_runtime\/[^/]+\.prompt\.md$/);
  if (m) return { kind: KIND.PROMPT, tier: 3 };
  if (rel === 'docs/socai-guide.md') return { kind: KIND.GUIDE, tier: 1 };
  m = rel.match(/^docs\/decisions\/.+\.md$/);
  if (m) return { kind: KIND.DECISION, tier: 3 };
  m = rel.match(/^docs\/.+\.md$/);
  if (m) return { kind: KIND.GUIDE, tier: 3 };
  m = rel.match(/^specs\/.+\.md$/);
  if (m) return { kind: KIND.SPEC, tier: 3 };
  return null;
}

// ---- script_refs / test_refs（仓内 *.mjs/*.sh grep basename，低精度可接受）----

function collectRefSources(root) {
  const REF_EXCLUDED = new Set(['.git', 'node_modules', '.socai', 'logs']);
  const sources = [];
  const walk = (dir, parentRel) => {
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      if (REF_EXCLUDED.has(e.name)) continue;
      const abs = path.join(dir, e.name);
      const rel = parentRel ? `${parentRel}/${e.name}` : e.name;
      if (e.isDirectory()) walk(abs, rel);
      else if (e.isFile() && /\.(mjs|sh)$/.test(e.name)) sources.push({ abs, rel });
    }
  };
  walk(root, '');
  const byContent = new Map();
  for (const s of sources) {
    try {
      byContent.set(s.rel, readFileSync(s.abs, 'utf8'));
    } catch {
      byContent.set(s.rel, '');
    }
  }
  return byContent;
}

function computeRefs(rel, refContents) {
  const base = rel.split('/').pop();
  const scriptRefs = [];
  const testRefs = [];
  for (const [srcRel, content] of refContents) {
    if (!content.includes(base)) continue;
    const isTest = srcRel.includes('/test-fixtures/') || /\.test\.mjs$/.test(srcRel);
    (isTest ? testRefs : scriptRefs).push(srcRel);
  }
  testRefs.sort();
  scriptRefs.sort();
  return { script_refs: scriptRefs, test_refs: testRefs };
}

// ---- collect ----

export function collect(root) {
  const files = [];
  const skillRecords = new Map(); // skillDir → record（供 references 继承 tier）

  for (const { abs, rel } of walkFiles(root)) {
    const hit = classify(rel);
    if (!hit) continue;
    let raw;
    try {
      raw = readFileSync(abs, 'utf8');
    } catch {
      continue;
    }
    const meta = parseMeta(raw);
    const lines = raw.split('\n');
    const record = {
      path: rel,
      kind: hit.kind,
      tier: hit.tier,
      bytes: Buffer.byteLength(raw, 'utf8'),
      lines: raw.length === 0 ? 0 : lines.length - (raw.endsWith('\n') ? 1 : 0),
      max_line_len: lines.reduce((mx, l) => Math.max(mx, Buffer.byteLength(l, 'utf8')), 0),
      description_bytes: meta.description === null ? null : Buffer.byteLength(meta.description, 'utf8'),
      disable_model_invocation: meta.disable,
      anchors: [],
      script_refs: [],
      test_refs: [],
    };
    if (hit.kind === KIND.SKILL) skillRecords.set(hit.skillDir, record);
    files.push(record);
  }

  // tier 二段式：skill 按 disable 定档，references 继承父 skill
  for (const f of files) {
    if (f.kind === KIND.SKILL) f.tier = f.disable_model_invocation ? 2 : 1;
    else if (f.kind === KIND.SKILL_REFERENCE) {
      const parent = f.path.split('/')[2];
      f.tier = skillRecords.get(parent)?.disable_model_invocation ? 2 : 1;
    }
  }

  // refs 扫描仅在仓内确有 .mjs/.sh 源时进行
  const hasMd = files.length > 0;
  const refContents = hasMd ? collectRefSources(root) : new Map();
  for (const f of files) Object.assign(f, computeRefs(f.path, refContents));

  files.sort((a, b) => (b.bytes !== a.bytes ? b.bytes - a.bytes : a.path < b.path ? -1 : 1));

  const byTier = { 0: 0, 1: 0, 2: 0, 3: 0 };
  for (const f of files) {
    // tier 0：非 disable 的 skill/agent 的 description 值字节（与文件自身 tier 无关，单独累计）
    const isDescCarrier = f.kind === KIND.SKILL || f.kind === KIND.AGENT;
    if (isDescCarrier && !f.disable_model_invocation) byTier[0] += f.description_bytes ?? 0;
    byTier[f.tier] += f.bytes;
  }
  const by_tier = { 0: byTier[0], 1: byTier[1], 2: byTier[2], 3: byTier[3] };
  const total_bytes = files.reduce((s, f) => s + f.bytes, 0);
  return { files, total_bytes, by_tier };
}

// ---- CLI ----

const USAGE = `agent-text-inventory — agent-facing 文本盘点
用法: node scripts/agent-text-inventory.mjs [--json] [root]
  无参      人读表（bytes 降序：path/tier/kind/bytes/lines）
  --json    stdout 单行 JSON（stderr 不混入）
  root      盘点根目录，默认 process.cwd()`;

function renderTable(inv) {
  const rows = inv.files.map((f) => ({
    path: f.path,
    tier: String(f.tier),
    kind: f.kind,
    bytes: String(f.bytes),
    lines: String(f.lines),
  }));
  const w = { path: 4, tier: 4, kind: 4, bytes: 5, lines: 5 };
  for (const r of rows) {
    w.path = Math.max(w.path, Math.min(r.path.length, 70));
    w.tier = Math.max(w.tier, r.tier.length);
    w.kind = Math.max(w.kind, r.kind.length);
    w.bytes = Math.max(w.bytes, r.bytes.length);
    w.lines = Math.max(w.lines, r.lines.length);
  }
  const line = (cells) => cells.map((c, i) => (i === 0 ? c.padEnd(w.path) : c.padStart(w[i === 1 ? 'tier' : i === 2 ? 'kind' : i === 3 ? 'bytes' : 'lines']))).join('  ');
  const out = [line(['path', 'tier', 'kind', 'bytes', 'lines'])];
  for (const r of rows) out.push(line([r.path, r.tier, r.kind, r.bytes, r.lines]));
  out.push('');
  out.push(`TOTAL files=${inv.files.length} bytes=${inv.total_bytes}`);
  out.push(`by_tier 0(description)=${inv.by_tier[0]}  1=${inv.by_tier[1]}  2=${inv.by_tier[2]}  3=${inv.by_tier[3]}`);
  return out.join('\n');
}

export function runCli(argv) {
  let json = false;
  let rootArg = null;
  for (const a of argv) {
    if (a === '--json') json = true;
    else if (a === '--help' || a === '-h') {
      process.stderr.write(USAGE + '\n');
      return 0;
    } else if (a.startsWith('-')) {
      process.stderr.write(`${USAGE}\n未知参数: ${a}\n`);
      return 2;
    } else if (rootArg === null) rootArg = a;
    else {
      process.stderr.write(`${USAGE}\n多余的定位参数: ${a}\n`);
      return 2;
    }
  }
  const root = path.resolve(rootArg ?? process.cwd());
  if (!existsSync(root) || !statSync(root).isDirectory()) {
    process.stderr.write(`${USAGE}\nroot 不存在或不是目录: ${root}\n`);
    return 2;
  }
  const inv = collect(root);
  if (json) process.stdout.write(JSON.stringify(inv) + '\n');
  else process.stdout.write(renderTable(inv) + '\n');
  return 0;
}

const isMain = Boolean(process.argv[1]) && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (isMain) process.exit(runCli(process.argv.slice(2)));
