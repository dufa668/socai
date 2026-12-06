#!/usr/bin/env node
// 消融三组（A 全量 / B 删领域文档+剥标记 / C 再删 skills）worktree 准备 + manifest。
// plans/agent-text-prune-eval/00-master.md §剪枝规则（预注册）的机械执行器。
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const MARK_OPEN = '<!-- ablation:drop -->';
const MARK_CLOSE = '<!-- /ablation:drop -->';
// B 组整文件删除清单（领域指令；休眠 skill 与 specs 不在删除范围）
const B_DOCS = [
  'docs/socai-guide.md',
  'docs/socai-config-map.md',
  'docs/socai-eval-baseline.md',
  'README.md',
];
// manifest files 扫描排除：非 agent-facing / 运行产物
const EXCLUDE_DIRS = new Set(['.git', 'node_modules', '.socai', 'logs', 'plans', 'test-fixtures', '.ablation']);
const INCLUDE_EXT = new Set(['.md', '.mjs', '.sh']);

function fail(msg) {
  process.stderr.write(`[prepare-text-condition] ${msg}\n`);
  process.exit(1);
}

function parseArgs(argv) {
  const o = { condition: null, out: null, base: null, json: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--condition') o.condition = argv[++i];
    else if (a === '--out') o.out = argv[++i];
    else if (a === '--base') o.base = argv[++i];
    else if (a === '--json') o.json = true;
    else fail(`未知参数 ${a}`);
  }
  if (!o.condition || !['A', 'B', 'C'].includes(o.condition)) fail('--condition 必须是 A|B|C');
  if (!o.out) fail('--out 必填');
  return o;
}

function git(repo, args, { allowFail = false } = {}) {
  const r = spawnSync('git', args, { cwd: repo, encoding: 'utf8' });
  if (r.status !== 0 && !allowFail) {
    fail(`git ${args.join(' ')} 失败：${(r.stderr || r.stdout || '').trim()}`);
  }
  return r;
}

function sha256File(p) {
  return createHash('sha256').update(fs.readFileSync(p)).digest('hex');
}

// 剥标记：删 MARK_OPEN..MARK_CLOSE 之间全部行（含两根标记行）。返回 {text, n, bytes}。
export function stripMarkers(text) {
  const lines = text.split('\n');
  const kept = [];
  let inside = false;
  let n = 0;
  let bytes = 0;
  for (const line of lines) {
    if (!inside && line.includes(MARK_OPEN)) {
      inside = true;
      n += 1;
      bytes += Buffer.byteLength(line + '\n');
      continue;
    }
    if (inside) {
      bytes += Buffer.byteLength(line + '\n');
      if (line.includes(MARK_CLOSE)) inside = false;
      continue;
    }
    kept.push(line);
  }
  return { text: kept.join('\n'), n, bytes };
}

// 递归列相对路径（posix 分隔），跳过排除目录，只留 agent-facing md + .mjs/.sh。
function listFiles(root, dir = '', acc = []) {
  const abs = dir ? path.join(root, dir) : root;
  for (const ent of fs.readdirSync(abs, { withFileTypes: true })) {
    const rel = dir ? `${dir}/${ent.name}` : ent.name;
    if (ent.isDirectory()) {
      if (EXCLUDE_DIRS.has(ent.name)) continue;
      listFiles(root, rel, acc);
    } else if (INCLUDE_EXT.has(path.extname(ent.name))) {
      acc.push(rel);
    }
  }
  return acc;
}

function listAllFiles(root, dir = '', acc = []) {
  const abs = dir ? path.join(root, dir) : root;
  for (const ent of fs.readdirSync(abs, { withFileTypes: true })) {
    const rel = dir ? `${dir}/${ent.name}` : ent.name;
    if (ent.isDirectory()) listAllFiles(root, rel, acc);
    else acc.push(rel);
  }
  return acc;
}

const repo = process.cwd();

export async function prepare({ condition, out, base, json }) {
  const absOut = path.resolve(out);
  // 幂等：已存在且是本工具的产物 → 先拆再建；其他已存在目录一律拒绝（防误删）
  if (fs.existsSync(absOut)) {
    if (!fs.existsSync(path.join(absOut, '.ablation', 'manifest.json'))) {
      fail(`--out 已存在且不是消融 worktree（无 .ablation/manifest.json）：${absOut}`);
    }
    git(repo, ['worktree', 'remove', '--force', absOut], { allowFail: true });
  }
  git(repo, ['worktree', 'prune']);
  const sha = (base || git(repo, ['rev-parse', 'HEAD']).stdout.trim()).trim();
  git(repo, ['worktree', 'add', absOut, sha]);

  const removed = [];
  let stripped = { n: 0, bytes: 0 };

  if (condition !== 'A') {
    // 1) 剥标记段（所有 md/mjs/sh 文本文件；无标记则零影响）
    for (const rel of listFiles(absOut)) {
      const abs = path.join(absOut, rel);
      const src = fs.readFileSync(abs, 'utf8');
      const { text, n, bytes } = stripMarkers(src);
      if (n > 0) {
        fs.writeFileSync(abs, text);
        stripped.n += n;
        stripped.bytes += bytes;
      }
    }
    // 2) 整文件删除
    for (const rel of B_DOCS) {
      const abs = path.join(absOut, rel);
      if (fs.existsSync(abs)) {
        fs.unlinkSync(abs);
        removed.push(rel);
      }
    }
    // 3) C 组：skills 全删
    if (condition === 'C') {
      const skillsDir = path.join(absOut, '.claude', 'skills');
      if (fs.existsSync(skillsDir)) {
        for (const rel of listAllFiles(skillsDir)) removed.push(`.claude/skills/${rel}`);
        fs.rmSync(skillsDir, { recursive: true, force: true });
      }
    }
  }

  const files = listFiles(absOut)
    .sort()
    .map((rel) => {
      const abs = path.join(absOut, rel);
      return { path: rel, sha256: sha256File(abs), bytes: fs.statSync(abs).size };
    });

  const manifest = {
    condition,
    base_sha: sha,
    prepared_at: new Date().toISOString(),
    files,
    removed: removed.sort(),
    stripped_spans: stripped,
  };
  fs.mkdirSync(path.join(absOut, '.ablation'), { recursive: true });
  fs.writeFileSync(path.join(absOut, '.ablation', 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n');
  return manifest;
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(import.meta.filename ?? '');
if (isMain) {
  const opts = parseArgs(process.argv.slice(2));
  const manifest = await prepare(opts);
  if (opts.json) {
    process.stdout.write(JSON.stringify(manifest) + '\n');
  } else {
    process.stdout.write(
      `[prepare-text-condition] ${manifest.condition} @ ${manifest.base_sha.slice(0, 8)} → ${path.resolve(opts.out)}\n` +
      `  files=${manifest.files.length} removed=${manifest.removed.length} stripped_spans=${manifest.stripped_spans.n}（${manifest.stripped_spans.bytes}B）\n`
    );
  }
}
