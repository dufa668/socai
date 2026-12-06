// bug-memory.test.mjs — Batch 06: 路径解析（MA_LIFE_DIR fail-fast）/ doctor /
// FTS fallback（无 tsx / CLI fetch failed 仍命中）/ ingest 去重 / wrote→stderr。
// Batch 05: 无 life-kb 时 STORE=sqlite 接管（socai-memory.py：ingest 去重 /
// trigram 中文 / 范式保底 / REASON 不丢 / 尾行 _life-kb: …（已用 sqlite）_）。
// 所有用例自带临时 life mock + 临时 SOCAI_MEMORY_DB，不依赖本机真实库（hermetic）。
import assert from 'node:assert/strict';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.join(here, '..');
const BUG_MEMORY = path.join(root, '.claude/skills/socai/_runtime/bug-memory.sh');
const MEMORY_PY = path.join(root, '.claude/skills/socai/_runtime/socai-memory.py');
const MOCK_LIFE = path.join(here, 'mock-life-kb');

function runBugMemory(args, { cwd, lifeDir, memoryDb }) {
  const env = { ...process.env };
  if (lifeDir !== undefined) env.MA_LIFE_DIR = lifeDir;
  // 每个用例统一隔离到自己的临时 memory.db（sqlite 模式用；life 模式不读它）
  env.SOCAI_MEMORY_DB = memoryDb ?? path.join(cwd, 'memory.db');
  return spawnSync('bash', [BUG_MEMORY, ...args], { cwd, encoding: 'utf8', env });
}

function runMemoryPy(args, { cwd, db }) {
  const env = { ...process.env, SOCAI_MEMORY_DB: db };
  return spawnSync('python3', ['-I', MEMORY_PY, ...args], { cwd, encoding: 'utf8', env });
}

function runRecall({ cwd, slug, query, lifeDir }) {
  return runBugMemory(['recall', slug, ...query.split(/\s+/)], { cwd, lifeDir });
}

function readBugMemory(cwd, slug) {
  return readFileSync(path.join(cwd, '.socai', slug, 'bug-memory.md'), 'utf8');
}

// 可运行 CLI 的 mock life：search.ts 作解析锚点，search.mjs 作执行体（免 tsx）。
function makeCliLife(dir) {
  mkdirSync(path.join(dir, 'src/cli'), { recursive: true });
  writeFileSync(path.join(dir, '.env'), '# mock\n');
  writeFileSync(
    path.join(dir, 'src/cli/search.ts'),
    '// resolve anchor for resolve_life_dir; executed via sibling search.mjs\n',
  );
  copyFileSync(path.join(MOCK_LIFE, 'src/cli/search.mjs'), path.join(dir, 'src/cli/search.mjs'));
  return dir;
}

const INIT_DB_PY = `
import json, sqlite3, sys
db_path, rows_path = sys.argv[1], sys.argv[2]
conn = sqlite3.connect(db_path)
conn.execute("""CREATE TABLE knowledge (
  id TEXT PRIMARY KEY, owner TEXT NOT NULL, content TEXT NOT NULL,
  category TEXT, source TEXT, is_evergreen INTEGER DEFAULT 0,
  content_hash TEXT, contributed_by TEXT, project_id TEXT,
  created_at TEXT, updated_at TEXT, UNIQUE(owner, content_hash)
)""")
conn.execute("CREATE VIRTUAL TABLE knowledge_fts USING fts5(id UNINDEXED, content)")
for row in json.load(open(rows_path)):
    conn.execute(
      "INSERT INTO knowledge (id, owner, content, category, source, is_evergreen,"
      " content_hash, contributed_by, project_id, created_at, updated_at)"
      " VALUES (?, 'shared', ?, ?, 'test', 0, ?, 'test', NULL,"
      " '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z')",
      (row["id"], row["content"], row.get("category", "procedure"), row["id"]),
    )
    conn.execute("INSERT INTO knowledge_fts (id, content) VALUES (?, ?)",
                 (row["id"], row["content"]))
conn.commit()
`;

// 只有 data/life.db 可用的 mock life（无 node_modules、无 .mjs）→ 强制 FTS fallback。
function makeFtsLife(dir, rows) {
  mkdirSync(path.join(dir, 'src/cli'), { recursive: true });
  mkdirSync(path.join(dir, 'data'), { recursive: true });
  writeFileSync(path.join(dir, '.env'), '# mock\n');
  writeFileSync(
    path.join(dir, 'src/cli/search.ts'),
    '// resolve anchor; node deps intentionally absent so CLI cannot run\n',
  );
  const rowsPath = path.join(dir, 'rows.json');
  writeFileSync(rowsPath, JSON.stringify(rows));
  const r = spawnSync(
    'python3',
    ['-c', INIT_DB_PY, path.join(dir, 'data', 'life.db'), rowsPath],
    { encoding: 'utf8' },
  );
  assert.equal(r.status, 0, `init fake life.db failed: ${r.stderr}`);
  return dir;
}

// 四元组 lesson fixture；keywordsInline = 行内 `[a, b]` 写法，keywordsList = yaml 列表写法。
function writeLesson(dir, name, { cls = 'socai-orchestration', keywordsInline, keywordsList, sections } = {}) {
  const lines = ['---', `paradigm_class: ${cls}`];
  if (keywordsInline) lines.push(`trigger_keywords: ${keywordsInline}`);
  if (keywordsList) lines.push('trigger_keywords:', ...keywordsList.map((k) => `  - ${k}`));
  lines.push('---');
  const s = sections ?? {
    symptom: 'gate 假绿 greenwash：量错测量点。',
    rootCause: '收尾缺机械核验。',
    fix: '收尾前必须量安装产物。',
    assertion: 'done 收尾前最后 gate 必须全绿。',
  };
  writeFileSync(
    path.join(dir, name),
    [...lines, `症状：${s.symptom}`, `根因：${s.rootCause}`, `修复：${s.fix}`, `防回归断言：${s.assertion}`, ''].join('\n'),
  );
  return path.join(dir, name);
}

test('bug-memory: 显式 MA_LIFE_DIR 无效 → REASON 不丢 + sqlite 接管（不再整体降级）', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'bm-degrade-'));
  try {
    const bogus = path.join(dir, 'no-such-life-kb');
    const lesson = writeLesson(dir, 'rate-limit.md', {
      keywordsInline: '[rate_limit, 429, 限流]',
      sections: {
        symptom: 'dsh 撞 TPM 限流 429，同后端连续重试。',
        rootCause: '未定义限流退避路径。',
        fix: '退避 ≥60s 再试，仍失败降级 cursor-host。',
        assertion: '不得同后端 60s 内连续两条 RATE_LIMIT。',
      },
    });
    const ing = runBugMemory(['ingest', lesson], { cwd: dir, lifeDir: bogus });
    assert.equal(ing.status, 0, `ingest stderr: ${ing.stderr}`);
    assert.match(ing.stdout, /inserted=true/, `stdout: ${ing.stdout}`);

    const slug = 'degrade-test';
    const r = runRecall({ cwd: dir, slug, query: '429 限流', lifeDir: bogus });
    assert.equal(r.status, 0, `stderr: ${r.stderr}`);
    const md = readBugMemory(dir, slug);
    assert.doesNotMatch(md, /⚠️/, 'sqlite 命中时不得写整体降级标');
    assert.match(md, /RATE_LIMIT/, 'sqlite 命中的 lesson 应进产物');
    assert.match(md, /_life-kb: .*（已用 sqlite）_/, 'sqlite 尾行必须存在');
    assert.match(md, /no-such-life-kb/, '显式无效路径的降级原因（REASON）不丢，不能静默换库');

    const d = runBugMemory(['doctor'], { cwd: dir, lifeDir: bogus });
    assert.equal(d.status, 0, `doctor: ${d.stdout}\n${d.stderr}`);
    assert.match(d.stdout, /REASON=.*no-such-life-kb/, 'doctor 打 REASON');
    assert.match(d.stdout, /STORE=sqlite/, 'doctor 同时打 STORE=sqlite');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('bug-memory: frontmatter sse-lifecycle + trigger_keywords → paradigm recall hits', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'bm-sse-'));
  try {
    const life = makeCliLife(path.join(dir, 'life'));
    const slug = 'sse-test';
    const r = runRecall({ cwd: dir, slug, query: '前端 流式 推送 中文 query', lifeDir: life });
    assert.equal(r.status, 0, `stderr: ${r.stderr}`);
    const md = readBugMemory(dir, slug);
    assert.match(md, /sse-lifecycle|eventsource|SSE 连接/, 'paradigm fallback should surface sse-lifecycle entry');
    assert.match(md, /范式保底检索/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('bug-memory: legacy entry without frontmatter → control-paradigm fallback still works', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'bm-legacy-'));
  const lifeOnlyLegacy = path.join(dir, 'life-legacy-only');
  try {
    mkdirSync(path.join(lifeOnlyLegacy, 'src/cli'), { recursive: true });
    writeFileSync(path.join(lifeOnlyLegacy, '.env'), '# mock\n');
    const mockCli = `const hit = { id:'c1', content:'选择控件 radio 即时反馈', category:'procedure', score:0.9, source:'fts' };
async function run(argv=process.argv.slice(2)) {
  const pos = argv.filter(a => !a.startsWith('--'));
  const q = pos.join(' ').toLowerCase();
  const fmt = argv.find(a=>a.startsWith('--format='))?.slice(9) ?? 'json';
  const hits = (q.includes('choice')||q.includes('select')||q.includes('radio')||q.includes('control-paradigm')) ? [hit] : [];
  const body = hits.length ? hits.map(h=>'- ['+h.score+' '+h.source+'] '+h.content).join('\\n') : '(no hits)';
  process.stdout.write(fmt==='text' ? body+'\\n' : JSON.stringify(hits)+'\\n');
}
if (import.meta.url === 'file://'+process.argv[1]) run();
`;
    // search.ts = 解析锚点；search.mjs = 同内容执行体（免 tsx，run_life_cli 优先 .mjs）
    writeFileSync(path.join(lifeOnlyLegacy, 'src/cli/search.ts'), mockCli);
    writeFileSync(path.join(lifeOnlyLegacy, 'src/cli/search.mjs'), mockCli);

    const slug = 'legacy-test';
    const r = runRecall({ cwd: dir, slug, query: 'quiz 选择 控件', lifeDir: lifeOnlyLegacy });
    assert.equal(r.status, 0, `stderr: ${r.stderr}`);
    const md = readBugMemory(dir, slug);
    assert.match(md, /control-paradigm|选择控件|radio/);
    assert.match(md, /范式保底检索/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('bug-memory: 假 sqlite 库（无 tsx）→ recall 走 FTS fallback 命中，无 ⚠️ 降级', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'bm-fts-'));
  try {
    const life = makeFtsLife(path.join(dir, 'life'), [
      {
        id: 'k1',
        content: 'stdout redirect 污染：wrote 状态行必须打 stderr，禁止写进 bug-memory.md',
      },
    ]);
    const slug = 'fts-test';
    const r = runRecall({ cwd: dir, slug, query: 'stdout redirect', lifeDir: life });
    assert.equal(r.status, 0, `stderr: ${r.stderr}`);
    const md = readBugMemory(dir, slug);
    assert.doesNotMatch(md, /⚠️/, 'FTS 命中时不得写降级标（向量侧失败 ≠ 没有记忆）');
    assert.match(md, /wrote 状态行必须打 stderr/);
    assert.match(md, /via fts-fallback/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('bug-memory: node CLI 被 stub 成 fetch failed → 仍走 FTS 命中', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'bm-clifail-'));
  try {
    const life = makeFtsLife(path.join(dir, 'life'), [
      { id: 'k1', content: 'gate 假绿 greenwash：收尾必须量安装产物，禁止用 staging 数字' },
    ]);
    // 模拟 life search.ts 被 Ollama embedding fetch 整段打死
    writeFileSync(
      path.join(life, 'src/cli/search.mjs'),
      'process.stderr.write("Error: fetch failed (embedding ollama)\\n"); process.exit(1);\n',
    );
    const slug = 'clifail-test';
    const r = runRecall({ cwd: dir, slug, query: 'greenwash 假绿', lifeDir: life });
    assert.equal(r.status, 0, `stderr: ${r.stderr}`);
    const md = readBugMemory(dir, slug);
    assert.doesNotMatch(md, /⚠️/);
    assert.match(md, /greenwash/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('bug-memory: ingest 文件后能搜回；content_hash 去重第二次 inserted=false', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'bm-ingest-'));
  try {
    const life = makeFtsLife(path.join(dir, 'life'), []);
    const bugFile = path.join(dir, 'bug.md');
    writeFileSync(bugFile, '症状：gate 假绿 greenwash；根因：量错测量点；修复：量安装产物 du-app。\n');

    const r1 = runBugMemory(['ingest', bugFile], { cwd: dir, lifeDir: life });
    assert.equal(r1.status, 0, `stderr: ${r1.stderr}`);
    assert.match(r1.stdout, /"inserted":\s*true/, `stdout: ${r1.stdout}`);

    const r2 = runBugMemory(['ingest', bugFile], { cwd: dir, lifeDir: life });
    assert.equal(r2.status, 0, `stderr: ${r2.stderr}`);
    assert.match(r2.stdout, /"inserted":\s*false/, `第二次应去重: ${r2.stdout}`);

    const slug = 'ingest-test';
    const r3 = runRecall({ cwd: dir, slug, query: 'greenwash', lifeDir: life });
    assert.equal(r3.status, 0, `stderr: ${r3.stderr}`);
    const md = readBugMemory(dir, slug);
    assert.doesNotMatch(md, /⚠️/);
    assert.match(md, /greenwash/, 'ingest 后 recall 应能搜回');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('bug-memory: recall 的 wrote 打 stderr，stdout 不混状态行（禁止 > 重定向污染）', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'bm-stderr-'));
  try {
    const life = makeFtsLife(path.join(dir, 'life'), [
      { id: 'k1', content: 'stderr stdout 分离：wrote 是状态行不是记忆内容' },
    ]);
    const slug = 'stderr-test';
    const r = runRecall({ cwd: dir, slug, query: 'stderr stdout', lifeDir: life });
    assert.equal(r.status, 0, `stderr: ${r.stderr}`);
    assert.doesNotMatch(r.stdout, /wrote/, `stdout 不得含 wrote 状态行: ${r.stdout}`);
    assert.match(r.stderr, /bug-memory: wrote .*bug-memory\.md/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('bug-memory: doctor 有 search.ts + db（无 tsx）→ exit 0 且不报「未找到」', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'bm-doctor-'));
  try {
    const life = makeFtsLife(path.join(dir, 'life'), [
      { id: 'k1', content: 'procedure 条目 dummy entry for doctor probe' },
    ]);
    const r = runBugMemory(['doctor'], { cwd: dir, lifeDir: life });
    assert.equal(r.status, 0, `doctor 应可用: ${r.stdout}\n${r.stderr}`);
    assert.match(r.stdout, /LIFE_AVAILABLE=true/);
    assert.match(r.stdout, /LIFE_VIA=fts-fallback/);
    assert.match(r.stdout, /probe=ok/);
    assert.doesNotMatch(r.stdout, /未找到/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// keep: 降级复述纪律 + 开工召回锚——recall 已从 /socai 挪到 /socai-plan（降级复述落 00-master，无机器等价物）
test('bug-memory: socai-plan SKILL 开工召回——bug-memory.sh recall + ⚠️ 降级 → 00-master 记一行', () => {
  const skill = readFileSync(path.join(root, '.claude/skills/socai-plan/SKILL.md'), 'utf8');
  assert.match(skill, /bug-memory\.sh recall/, 'plan 缺开工召回 bug-memory.sh recall');
  assert.match(skill, /runtime\/bug-memory\.sh/, 'plan 缺 SOCAI_HOME/runtime bug-memory 回退');
  assert.match(skill, /BUGMEM=/, 'plan 缺 BUGMEM= 赋值（仓内副本回退），禁止只写空 $BUGMEM');
  assert.match(skill, /⚠️.*降级.*00-master/, 'plan 缺 ⚠️ 降级 → 00-master 复述纪律');
});

// ---------------------------------------------------------------------------
// Batch 05 — 无 life-kb 时 STORE=sqlite 接管（socai-memory.py）
// ---------------------------------------------------------------------------

test('socai-memory: ingest 合法 inserted=true / 重复 false exit 0 / 缺段 exit 1 列缺项', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'mem-ingest-'));
  try {
    const db = path.join(dir, 'memory.db');
    // yaml 列表写法的 trigger_keywords 也支持
    const good = writeLesson(dir, 'good.md', { keywordsList: ['greenwash', 'gate', 'done'] });
    const r1 = runMemoryPy(['ingest', good], { cwd: dir, db });
    assert.equal(r1.status, 0, `stderr: ${r1.stderr}`);
    assert.match(r1.stdout, /inserted=true/, `stdout: ${r1.stdout}`);

    const r2 = runMemoryPy(['ingest', good], { cwd: dir, db });
    assert.equal(r2.status, 0, 'content_hash 重复仍 exit 0');
    assert.match(r2.stdout, /inserted=false/, `stdout: ${r2.stdout}`);

    const bad = path.join(dir, 'bad.md');
    writeFileSync(
      bad,
      ['---', 'paradigm_class: x', 'trigger_keywords: [a]', '---', '症状：s。', '根因：r。', '修复：f。', ''].join('\n'),
    );
    const r3 = runMemoryPy(['ingest', bad], { cwd: dir, db });
    assert.equal(r3.status, 1, '缺「防回归断言」段 → exit 1');
    assert.match(r3.stderr, /防回归断言/, 'stderr 列缺项');
    assert.doesNotMatch(r3.stdout, /inserted=true/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('socai-memory: trigger_keywords 命中 → recall "429 限流" 出该条（stdout/stderr 分离）', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'mem-kw-'));
  try {
    const db = path.join(dir, 'memory.db');
    const lesson = writeLesson(dir, 'dsh.md', {
      keywordsInline: '[rate_limit, 429]',
      sections: {
        symptom: 'dsh 撞 TPM 限流 429。',
        rootCause: '无退避路径。',
        fix: '退避 60s。',
        assertion: '不得连续 RATE_LIMIT。',
      },
    });
    assert.equal(runMemoryPy(['ingest', lesson], { cwd: dir, db }).status, 0);
    const r = runMemoryPy(['recall', 'probe', '429', '限流'], { cwd: dir, db });
    assert.equal(r.status, 0, `stderr: ${r.stderr}`);
    assert.doesNotMatch(r.stdout, /⚠️/, '命中时不降级');
    assert.match(r.stdout, /rate_limit 429/, 'trigger_keywords 随命中条目输出');
    assert.match(r.stdout, /TPM 限流/, '症状随命中条目输出');
    assert.doesNotMatch(r.stdout, /recall slug=/, '状态行只打 stderr，stdout 零渗漏');
    assert.match(r.stderr, /recall slug=probe/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('socai-memory: 中文 ≥3 字段走 FTS5 trigram 命中（query 侧不切词）', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'mem-cjk-'));
  try {
    const db = path.join(dir, 'memory.db');
    const lesson = writeLesson(dir, 'gre.md', {
      cls: 'infra-nat',
      keywordsInline: '[gre, conntrack]',
      sections: {
        symptom: 'GRE 隧道 conntrack 过期后新 SSH 首包被丢。',
        rootCause: '空闲超时云 VPC 清 flow 表。',
        fix: 'keepalive 定时器每 10s ping 隧道对端。',
        assertion: '编排者必须自己再 curl 不信写手摘要。',
      },
    });
    assert.equal(runMemoryPy(['ingest', lesson], { cwd: dir, db }).status, 0);
    // query 关键词与 trigger_keywords 无交集 → 命中只能来自 trigram 全文索引
    const r = runMemoryPy(['recall', 'probe', '首包被丢'], { cwd: dir, db });
    assert.equal(r.status, 0, `stderr: ${r.stderr}`);
    assert.match(r.stdout, /GRE 隧道 conntrack/, 'trigram 应命中中文症状段');
    assert.doesNotMatch(r.stdout, /⚠️/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('socai-memory: 同 paradigm_class 两条 → 关键词只中一条时另一条经范式保底并入', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'mem-paradigm-'));
  try {
    const db = path.join(dir, 'memory.db');
    const l1 = writeLesson(dir, 'alpha.md', {
      cls: 'socai-orchestration',
      keywordsInline: '[alpha_unique_kw, gate]',
      sections: {
        symptom: 'alpha 症状：gate 假绿。',
        rootCause: 'alpha 根因。',
        fix: 'alpha 修复。',
        assertion: 'alpha 断言。',
      },
    });
    const l2 = writeLesson(dir, 'beta.md', {
      cls: 'socai-orchestration',
      keywordsInline: '[beta_unique_kw, gate]',
      sections: {
        symptom: 'beta 症状：run_finish 缺失。',
        rootCause: 'beta 根因。',
        fix: 'beta 修复。',
        assertion: 'beta 断言。',
      },
    });
    assert.equal(runMemoryPy(['ingest', l1], { cwd: dir, db }).status, 0);
    assert.equal(runMemoryPy(['ingest', l2], { cwd: dir, db }).status, 0);
    const r = runMemoryPy(['recall', 'probe', 'alpha_unique_kw'], { cwd: dir, db });
    assert.equal(r.status, 0, `stderr: ${r.stderr}`);
    assert.match(r.stdout, /alpha\.md|alpha_unique_kw/);
    assert.match(r.stdout, /beta\.md|run_finish 缺失/, '同范式另一条应被「范式保底检索」并入');
    assert.match(r.stdout, /## 范式保底检索/);
    assert.doesNotMatch(r.stdout, /⚠️/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('socai-memory: doctor exit 0 STORE=sqlite FTS5=yes ROWS=0→1；ingest-dir 批量不中断', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'mem-doctor-'));
  try {
    const db = path.join(dir, 'memory.db');
    const d0 = runMemoryPy(['doctor'], { cwd: dir, db });
    assert.equal(d0.status, 0, `stderr: ${d0.stderr}`);
    assert.match(d0.stdout, /STORE=sqlite/);
    assert.ok(d0.stdout.includes(db), `PATH 应为 SOCAI_MEMORY_DB: ${d0.stdout}`);
    assert.match(d0.stdout, /FTS5=yes/);
    assert.match(d0.stdout, /ROWS=0/);

    const sub = path.join(dir, 'batch');
    mkdirSync(sub);
    writeLesson(sub, 'ok.md', { keywordsInline: '[batch_kw]' });
    writeLesson(sub, 'dup.md', { keywordsInline: '[batch_kw]' }); // 四段同文 → content_hash 去重
    writeFileSync(path.join(sub, 'broken.md'), '# 只有标题，无四段\n');
    const b = runMemoryPy(['ingest-dir', sub], { cwd: dir, db });
    assert.equal(b.status, 0, `stderr: ${b.stderr}`);
    assert.match(b.stdout, /broken\.md: skipped:missing:/, '单文件失败不中断批量');
    assert.match(b.stdout, /dup\.md: inserted=true/);
    assert.match(b.stdout, /ok\.md: inserted=false/, '四段同文按 content_hash 去重');
    assert.match(b.stderr, /total=3/);

    const d1 = runMemoryPy(['doctor'], { cwd: dir, db });
    assert.match(d1.stdout, /ROWS=1/, '两条同 content_hash 只算一行');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('bug-memory.sh: 无 life-kb → sqlite 产物无「脚本不存在」降级 + 尾行 _life-kb: …（已用 sqlite）_', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'bm-sh-sqlite-'));
  try {
    const bogus = path.join(dir, 'no-such-life-kb');
    const lesson = writeLesson(dir, 'rate.md', {
      keywordsInline: '[rate_limit, 429, 限流]',
      sections: {
        symptom: 'dsh 撞 TPM 限流 429。',
        rootCause: '无退避路径。',
        fix: '退避 60s。',
        assertion: '不得连续 RATE_LIMIT。',
      },
    });
    assert.equal(runBugMemory(['ingest', lesson], { cwd: dir, lifeDir: bogus }).status, 0);

    const slug = 'sh-sqlite-test';
    const hit = runRecall({ cwd: dir, slug, query: '429 限流', lifeDir: bogus });
    assert.equal(hit.status, 0, `stderr: ${hit.stderr}`);
    assert.doesNotMatch(hit.stdout, /wrote/, '状态行只打 stderr');
    assert.match(hit.stderr, /bug-memory: wrote .*bug-memory\.md/);
    const md = readBugMemory(dir, slug);
    assert.doesNotMatch(md, /脚本不存在/, '不得出现「脚本不存在」类降级（path fallback 契约）');
    assert.doesNotMatch(md, /⚠️/, 'sqlite 命中时不降级');
    assert.match(md, /RATE_LIMIT/);
    assert.match(md, /_life-kb: .*（已用 sqlite）_/, 'sqlite 尾行必须存在（误配不掩盖）');

    const miss = runRecall({ cwd: dir, slug: 'sh-sqlite-miss', query: 'zzzqqq 无关词', lifeDir: bogus });
    assert.equal(miss.status, 0, `stderr: ${miss.stderr}`);
    const md2 = readBugMemory(dir, 'sh-sqlite-miss');
    assert.match(md2, /⚠️.*降级/, '真无命中 → 显式降级标');
    assert.match(md2, /no-hit/);
    assert.match(md2, /_life-kb: .*（已用 sqlite）_/, '降级时尾行同样保留误配原因');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
