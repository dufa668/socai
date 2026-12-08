// docs-native.test.mjs — docs-and-install-migrate 批门：AGENTS.md / guide / ADR 0003 / install.sh 迁原生编排口径
// 口径（repo-notes:27 文档批不能只查含子串）：文档断言以实现为 oracle——
//   停点 5 类以 decisions.default.json 的 stop 集合为真源；hook 注册以 install-hooks.mjs 真跑 tmp HOME 为 oracle；
//   预算按字节实测；wave_cmd 残留按 I-7 范围（.claude/ docs/ specs/ scripts/）扫；变异用例证明守卫有牙。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync, readdirSync, mkdirSync, mkdtempSync, writeFileSync, chmodSync, rmSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const AGENTS_PATH = path.join(root, 'AGENTS.md');
const GUIDE_PATH = path.join(root, 'docs/socai-guide.md');
const INSTALL_PATH = path.join(root, 'install.sh');
const ADR_PATH = path.join(root, 'docs/decisions/0003-native-orchestration-decision-table.md');
const TABLE_PATH = path.join(root, '.claude/skills/socai/_runtime/decisions.default.json');

// ---- 守卫（纯函数，变异用例对同一函数断言必红）----

/** AGENTS.md：迁原生口径 + 常驻预算（2048B，text-budget 同数）。 */
export function agentsViolations(agents) {
  const out = [];
  if (agents.includes('socai-batch run')) out.push('agents: 仍指 socai-batch run（run 循环退役，ADR 0003）');
  const bytes = Buffer.byteLength(agents);
  if (bytes > 2048) out.push(`agents: ${bytes}B > 2048B`);
  for (const probe of ['原生编排循环', '标记文件', 'decisions.json', 'ADR 0003', '机械件', 'flip', '/socai-spike']) {
    if (!agents.includes(probe)) out.push(`agents: 缺「${probe}」`);
  }
  return out;
}

/** guide：四步/三层原生口径 + 停点与决策表互等（oracle=实现表）+ 既有锚不丢。 */
export function guideViolations(guide, stopSet) {
  const out = [];
  for (const probe of ['决策表', '心跳', '标记文件', 'decisions.log', 'parallel 恒 1', 'disk_profile', 'scripts/disk-bench.sh', 'docs/socai-eval-baseline.md']) {
    if (!guide.includes(probe)) out.push(`guide: 缺「${probe}」`);
  }
  for (const s of stopSet) {
    if (!guide.includes(s)) out.push(`guide: 缺停点类「${s}」（须与 decisions.default.json stop 集合互等）`);
  }
  for (const retired of ['WAVE_GATE_FAILED', 'REVIEW_CHECKPOINT', '六停点']) {
    if (guide.includes(retired)) out.push(`guide: 退役停点词汇残留「${retired}」（新停点恰 5 类）`);
  }
  return out;
}

/** ADR 0003：WHY 两定性结论 + 否决方案 + 后果四件。 */
export function adrViolations(adr) {
  const out = [];
  for (const probe of ['否决', '进度不可见', '壳可替代', '标记文件', 'parallel', 'AskUserQuestion', 'run 循环']) {
    if (!adr.includes(probe)) out.push(`adr0003: 缺「${probe}」`);
  }
  return out;
}

/** install.sh：装 hook（用户级注册，幂等）——静态接线 + 不许 --project。 */
export function installViolations(install) {
  const out = [];
  if (!/node\s+"\$REPO\/scripts\/install-hooks\.mjs"/.test(install)) {
    out.push('install: 缺 `node "$REPO/scripts/install-hooks.mjs"` 调用');
  }
  if (/install-hooks[^\\n]*--project/.test(install)) out.push('install: 须用户级注册（不带 --project）');
  return out;
}

/** I-7 范围扫 wave_cmd（skill-md-lint 收窄）：只许 ADR 0003 / 复盘归档 / spec 自引与退役叙述；
 *  socai-plan SKILL 被 protocol-baseline run.json 字段锚（wave_cmd）钉死 → PR followup 随锚改（pending 唯一项，防新增）。 */
export function waveCmdViolations(hits) {
  const allow = [
    /(^|\/)docs\/decisions\/0003-native-orchestration-decision-table\.md$/, // ADR 0003 历史叙述（收窄：其余 decision doc 不豁免）
    /docs\/orchestration-run-.*\.md$/, // 复盘归档
    /(^|\/)specs\/socai\/native-orchestration\.spec\.md$/, // 守卫 GWT 自引（Then grep -rn wave_cmd = 0）
    /(^|\/)specs\/socai\/orchestration\.spec\.md$/, // 头注退役叙述（run 循环契约「已退役」标注行）
  ];
  const wave4Pending = new Set([
    // protocol-baseline.test.mjs run.json 字段锚含 wave_cmd → 本批摘除必断锚（白名单外交织），PR followup 改锚后清
    '.claude/skills/socai-plan/SKILL.md',
  ]);
  const out = [];
  for (const [file] of hits) {
    const rel = file.replace(/^\.\//, '');
    if (allow.some((re) => re.test(rel))) continue;
    if (wave4Pending.has(rel)) continue;
    out.push(`wave_cmd: ${rel} 不在允许集（ADR 0003/复盘归档/spec 自引与退役叙述/socai-plan PR followup）`);
  }
  return out;
}

// ---- 真仓断言 ----

const STOP_SET = (() => {
  const table = JSON.parse(readFileSync(TABLE_PATH, 'utf8'));
  return [...new Set(table.situations.filter((s) => s.stop).map((s) => s.stop))].sort();
})();

test('决策表 oracle：stop 集合恰 5 类（infra_fails/plan_revise_exhausted/merge_conflict/artifact_failed/fixer_exhausted）', () => {
  assert.deepEqual(STOP_SET, ['artifact_failed', 'fixer_exhausted', 'infra_fails', 'merge_conflict', 'plan_revise_exhausted']);
});

test('AGENTS.md：迁原生口径（无 socai-batch run）且 ≤2048B', () => {
  assert.deepEqual(agentsViolations(readFileSync(AGENTS_PATH, 'utf8')), []);
});

test('guide：决策表/心跳/标记文件/停点 5 类互等/既有锚（disk_profile、parallel 恒 1）', () => {
  assert.deepEqual(guideViolations(readFileSync(GUIDE_PATH, 'utf8'), STOP_SET), []);
});

test('guide ≤8192B（text-budget 同数）', () => {
  const bytes = Buffer.byteLength(readFileSync(GUIDE_PATH, 'utf8'));
  assert.ok(bytes <= 8192, `docs/socai-guide.md=${bytes}B 超预算 8192B`);
});

test('ADR 0003 存在：WHY 两定性结论 + 否决方案 + 后果', () => {
  assert.ok(existsSync(ADR_PATH), '缺 docs/decisions/0003-native-orchestration-decision-table.md');
  assert.deepEqual(adrViolations(readFileSync(ADR_PATH, 'utf8')), []);
});

test('install.sh：装 hook（node scripts/install-hooks.mjs，用户级幂等）', () => {
  assert.deepEqual(installViolations(readFileSync(INSTALL_PATH, 'utf8')), []);
});

test('install-hooks 行为 oracle：真跑 tmp HOME → 用户级注册；重跑幂等不重复', () => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), 'docs-native-hooks-'));
  try {
    // 复刻仓布局：scripts/install-hooks.mjs + .claude/hooks/pre-tool-use.no-ask.sh（注册器按自身位置找 hook）
    mkdirSync(path.join(tmp, 'scripts'), { recursive: true });
    mkdirSync(path.join(tmp, '.claude', 'hooks'), { recursive: true });
    writeFileSync(path.join(tmp, '.claude', 'hooks', 'pre-tool-use.no-ask.sh'), '#!/bin/sh\nexit 0\n');
    chmodSync(path.join(tmp, '.claude', 'hooks', 'pre-tool-use.no-ask.sh'), 0o755);
    const registrar = path.join(tmp, 'scripts', 'install-hooks.mjs');
    writeFileSync(registrar, readFileSync(path.join(root, 'scripts', 'install-hooks.mjs'), 'utf8'));

    const run = () =>
      execFileSync('node', [registrar], {
        cwd: tmp,
        env: { ...process.env, HOME: tmp },
        encoding: 'utf8',
      });
    const first = run();
    assert.match(first, /已注册/, `首跑应注册: ${first}`);
    const settings = JSON.parse(readFileSync(path.join(tmp, '.claude', 'settings.json'), 'utf8'));
    const entries = settings.hooks.PreToolUse.filter((e) => e.matcher === 'AskUserQuestion|ExitPlanMode');
    assert.equal(entries.length, 1, '应恰好 1 条 PreToolUse 注册');
    assert.ok(entries[0].hooks.some((h) => h.command.endsWith('pre-tool-use.no-ask.sh')), 'command 指向 hook 脚本');

    const second = run();
    assert.match(second, /已注册（跳过）|跳过/, `重跑应幂等: ${second}`);
    const again = JSON.parse(readFileSync(path.join(tmp, '.claude', 'settings.json'), 'utf8'));
    assert.equal(again.hooks.PreToolUse.filter((e) => e.matcher === 'AskUserQuestion|ExitPlanMode').length, 1, '重跑不得重复注册');
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

/** 在 I-7 范围（.claude/ docs/ specs/ scripts/，跳 node_modules/wt）递归收集含 wave_cmd 的文件。 */
function collectWaveCmdHits() {
  const hits = [];
  const walk = (d) => {
    let ents;
    try {
      ents = readdirSync(d, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of ents) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) {
        if (e.name === 'node_modules' || e.name === 'wt') continue;
        walk(p);
      } else if (e.isFile()) {
        try {
          if (readFileSync(p, 'utf8').includes('wave_cmd')) hits.push([path.relative(root, p)]);
        } catch {}
      }
    }
  };
  for (const top of ['.claude', 'docs', 'specs', 'scripts']) walk(path.join(root, top));
  return hits;
}

test('I-7 范围扫（.claude/ docs/ specs/ scripts/）：wave_cmd 只在允许集', () => {
  const hits = collectWaveCmdHits();
  assert.ok(hits.length > 0, '扫描空转：I-7 范围内应至少有复盘归档/spec 自引的 wave_cmd 存在');
  assert.deepEqual(waveCmdViolations(hits), []);
});

// ---- 变异：守卫有牙（对同一函数注入违规断言必红）----

test('变异：AGENTS 回灌 socai-batch run → 红；砍 flip 行 → 红；超预算 → 红', () => {
  const agents = readFileSync(AGENTS_PATH, 'utf8');
  assert.ok(agentsViolations(agents + '\n跑法：`socai-batch run --slug <slug>`').some((v) => v.startsWith('agents: 仍指')), '变异未红：run 回灌');
  assert.ok(agentsViolations(agents.replace('flip', '')).some((v) => v.includes('缺「flip」')), '变异未红：flip 行被砍');
  assert.ok(agentsViolations(agents + ' '.repeat(64)).some((v) => v.includes('B > 2048B')), '变异未红：超预算');
});

test('变异：guide 砍决策表/心跳/停点类 → 各自红', () => {
  const guide = readFileSync(GUIDE_PATH, 'utf8');
  assert.ok(guideViolations(guide.replaceAll('决策表', ''), STOP_SET).some((v) => v.includes('决策表')), '变异未红：决策表');
  assert.ok(guideViolations(guide.replaceAll('心跳', ''), STOP_SET).some((v) => v.includes('心跳')), '变异未红：心跳');
  assert.ok(guideViolations(guide.replaceAll('标记文件', ''), STOP_SET).some((v) => v.includes('标记文件')), '变异未红：标记文件');
  assert.ok(guideViolations(guide, [...STOP_SET, 'wave_gate_failed']).some((v) => v.includes('wave_gate_failed')), '变异未红：新增停点类不报');
  assert.ok(guideViolations(guide + '\n旧世界：WAVE_GATE_FAILED 波末门', STOP_SET).some((v) => v.includes('WAVE_GATE_FAILED')), '变异未红：退役词汇');
});

test('变异：ADR 砍「否决」→ 红；install 砍 install-hooks 调用 / 加 --project → 红；wave_cmd 漂进新文件 → 红', () => {
  const adr = readFileSync(ADR_PATH, 'utf8');
  assert.ok(adrViolations(adr.replaceAll('否决', '考虑过但不写')).some((v) => v.includes('否决')), '变异未红：否决');
  const install = readFileSync(INSTALL_PATH, 'utf8');
  assert.ok(
    installViolations(install.replace(/node "\$REPO\/scripts\/install-hooks\.mjs"/, 'true')),
    '变异未红：install-hooks 调用被砍',
  );
  assert.ok(installViolations(install.replace('install-hooks.mjs"', 'install-hooks.mjs" --project')).some((v) => v.includes('--project')), '变异未红：--project');
  assert.ok(
    waveCmdViolations([['docs/socai-config-map.md'], ['docs/brand-new.md']]).some((v) => v.includes('docs/brand-new.md')),
    '变异未红：新文件出现 wave_cmd 不报',
  );
  assert.ok(
    waveCmdViolations([['docs/decisions/0001-xxx.md']]).some((v) => v.includes('docs/decisions/0001-xxx.md')),
    '变异未红：allow 未收窄（非 0003 的 decision doc 不该豁免）',
  );
  assert.ok(
    waveCmdViolations([['docs/socai-guide.md']]).some((v) => v.includes('docs/socai-guide.md')),
    '变异未红：guide 死豁免键未删（现行入口文档出现 wave_cmd 该报）',
  );
  assert.deepEqual(waveCmdViolations([['docs/orchestration-run-20261207-repo-memory.md'], ['docs/decisions/0003-native-orchestration-decision-table.md']]), []);
  assert.deepEqual(
    waveCmdViolations([['specs/socai/orchestration.spec.md'], ['specs/socai/native-orchestration.spec.md'], ['.claude/skills/socai-plan/SKILL.md']]),
    [],
    'spec 自引/退役叙述/socai-plan（protocol-baseline 锚钉死）均放行',
  );
});
