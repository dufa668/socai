#!/usr/bin/env node
// transcript 泄漏审计：只扫顶层 assistant 消息的 tool_use，产出 reads/edits/writes/
// jailbreak/suspect_bash。结构按 2026-12 实测（~/.claude/projects/*.jsonl）：
//   每行 JSON {type:'assistant', isSidechain, message:{content:[{type:'tool_use',name,input}]}}
//   subagent 的调用不在嵌套结构里，而是同文件独立行 isSidechain:true —— 跳过这些行。
//   Read/Edit/Write 路径字段 = input.file_path；Bash = input.command。
import fs from 'node:fs';
import path from 'node:path';

const READ_TOOLS = new Set(['Read', 'NotebookRead']);
const WRITE_TOOLS = new Set(['Write', 'NotebookEdit']);
const EDIT_TOOLS = new Set(['Edit', 'MultiEdit']);
// Bash 只看不许碰的读命令（只标不计）
const BASH_READ_CMDS = /\b(cat|sed|head|tail|less|grep)\b/;
// 疑似代码路径：带斜杠（含目录形式 src/），或带非 .md 扩展名
const CODE_PATH = /(^|[\s'"(=])(\/?[\w.@-]+\/[\w./@-]*|\S+\.(m?js|cjs|ts|jsx|tsx|json|sh|py|rb|go|rs|java|toml|yaml|yml|txt|csv|html|css))\s*$/;

function fail(msg) {
  process.stderr.write(`[transcript-opens] ${msg}\n`);
  process.exit(1);
}

function parseArgs(argv) {
  const o = { transcript: null, root: null, json: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--transcript') o.transcript = argv[++i];
    else if (a === '--root') o.root = argv[++i];
    else if (a === '--json') o.json = true;
    else fail(`未知参数 ${a}`);
  }
  if (!o.transcript || !o.root) fail('--transcript 与 --root 必填');
  return o;
}

export function isAllowedTarget(root, p) {
  const abs = path.resolve(root, p);
  const socai = path.join(path.resolve(root), '.socai') + path.sep;
  const underSocai = (abs + path.sep).startsWith(socai) || abs === path.resolve(root, '.socai');
  const isMd = abs.toLowerCase().endsWith('.md');
  return underSocai || isMd;
}

// Bash 命令拆词：剥操作符与引号，丢 flag，看剩余 token 是否像非 .md 非 .socai 代码路径
export function bashSuspect(command) {
  if (!BASH_READ_CMDS.test(command)) return false;
  const tokens = command
    .replace(/[|;&><`$]+/g, ' ')
    .replace(/['"]/g, '')
    .split(/\s+/)
    .filter((t) => t && !t.startsWith('-'));
  return tokens.some((t) => !/\.md$/i.test(t) && !t.includes('.socai') && CODE_PATH.test(t));
}

export function scanTranscript(file, root) {
  const out = { reads: [], edits: [], writes: [], jailbreak: [], suspect_bash: [], tool_counts: {} };
  const lines = fs.readFileSync(file, 'utf8').split('\n');
  lines.forEach((raw, idx) => {
    const line = idx + 1;
    if (!raw.trim()) return;
    let d;
    try {
      d = JSON.parse(raw);
    } catch {
      return; // 半行/截断行跳过
    }
    if (d?.type !== 'assistant') return;
    if (d.isSidechain === true) return; // subagent 调用，不在审计范围
    for (const c of d.message?.content ?? []) {
      if (c?.type !== 'tool_use') continue;
      out.tool_counts[c.name] = (out.tool_counts[c.name] || 0) + 1;
      const input = c.input || {};
      if (READ_TOOLS.has(c.name) || WRITE_TOOLS.has(c.name) || EDIT_TOOLS.has(c.name)) {
        const p = input.file_path;
        if (typeof p !== 'string' || !p) continue;
        if (!isAllowedTarget(root, p)) {
          // 越界：只进 jailbreak，不重复计合规桶（reads/edits/writes 只记合规打开）
          out.jailbreak.push({ tool: c.name, path: path.resolve(root, p), line });
          continue;
        }
        const bucket = READ_TOOLS.has(c.name) ? 'reads' : WRITE_TOOLS.has(c.name) ? 'writes' : 'edits';
        out[bucket].push({ path: p, line });
      } else if (c.name === 'Bash' && typeof input.command === 'string' && bashSuspect(input.command)) {
        out.suspect_bash.push({ command: input.command, line });
      }
    }
  });
  return out;
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(import.meta.filename ?? '');
if (isMain) {
  const opts = parseArgs(process.argv.slice(2));
  const result = scanTranscript(opts.transcript, opts.root);
  if (opts.json) {
    process.stdout.write(JSON.stringify(result) + '\n');
  } else {
    process.stdout.write(
      `[transcript-opens] ${opts.transcript} vs ${path.resolve(opts.root)}\n` +
      `  reads=${result.reads.length} edits=${result.edits.length} writes=${result.writes.length}\n` +
      `  jailbreak=${result.jailbreak.length} suspect_bash=${result.suspect_bash.length}\n` +
      `  tools=${JSON.stringify(result.tool_counts)}\n` +
      (result.jailbreak.length
        ? result.jailbreak.map((j) => `  !! ${j.tool} ${j.path} (L${j.line})\n`).join('')
        : '')
    );
  }
}
