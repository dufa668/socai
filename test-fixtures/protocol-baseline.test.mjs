// protocol-baseline.test.mjs — capability-hardening B01 + mechanical-loop B6/B7:
// 开工协议锚点（baseline / merge target / auto 停点）+ initializer 五件套 + SKILL 预算归 scripts/text-budget.mjs 字节门
// + executor 开工仪式 / e2e trailer / 翻 passes。
// 协议批：对 SKILL.md、executor.md 与 specs/ 做字符串锚点校验，机械验条文，不验模型是否遵守。
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

import { PLAN_REVIEW_DIMS, buildPlanReviewPrompt } from '../socai-call.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.join(here, '..');
const SKILL_PATH = path.join(root, '.claude/skills/socai/SKILL.md');
const ORCH_SPEC_PATH = path.join(root, 'specs/socai/orchestration.spec.md');
const MAV3_SPEC_PATH = path.join(root, 'specs/ma-v3-architecture.spec.md');
const EXECUTOR_PATH = path.join(root, '.claude/agents/socai-executor.md');

const SKILL = readFileSync(SKILL_PATH, 'utf8');

// keep: 编排者判断，无机器等价物（run.json 节的 baseline 三选一词，词不变）
test('SKILL: 开工 baseline 三选一锚点齐全', () => {
  assert.match(SKILL, /baseline=clean-cut\|wip-anchor-then-branch\|reuse-head/, '缺 baseline 三选一词（写进 run.json）');
});

// keep: baseline 判断纪律（脏树口径 = run exit 1 停点，机器等价物在 socai-batch run D 步）
test('SKILL: baseline=clean-cut 且脏 → run exit 1（先处理再 run）', () => {
  assert.match(SKILL, /clean-cut 且脏 → run exit 1/, '缺「clean-cut 且脏 → run exit 1」锚点');
});

// keep: 编排者判断，无机器等价物（merge 收口由人是判断纪律；run.json 节的 merge 三选一词，词不变）
test('SKILL: merge target 三选一锚点齐全 + 收口由人（squash 不自动）', () => {
  assert.match(SKILL, /merge=main\|integration:<branch>\|keep-branch/, '缺 merge 三选一词（写进 run.json）');
  assert.match(SKILL, /squash 由人/, '缺「squash 由人」条文');
});

// keep: 停点节是停点白名单的人读镜像（SSOT=native-orchestration spec「## 停点」5 类；oracle=决策表 stop 集合）
test('SKILL: 停点节 = 决策表 stop 集合（恰好 5 类，run-loop 旧停点措辞退役）', () => {
  const table = JSON.parse(readFileSync(path.join(root, '.claude/skills/socai/_runtime/decisions.default.json'), 'utf8'));
  const stopSet = [...new Set(table.situations.filter((s) => s.stop).map((s) => s.stop))].sort();
  assert.deepEqual(
    stopSet,
    ['artifact_failed', 'fixer_exhausted', 'infra_fails', 'merge_conflict', 'plan_revise_exhausted'],
    '决策表 stop 集合应为 spec I-4 的 5 类',
  );
  assert.match(SKILL, /## 停点（恰好 5 类/, '缺停点节标题');
  for (const s of stopSet) {
    assert.ok(SKILL.includes(s), `SKILL 停点节缺 ${s}`);
  }
  assert.ok(!/run exit 1，人处理后再 run/.test(SKILL), '旧停点节「run exit 1，人处理后再 run」应退役（run 循环已退役，ADR 0003）');
});

// keep: 反向锚防回潮
test('SKILL: 旧句「高风险才 pause」已废止（无有效条文命中）', () => {
  assert.ok(!SKILL.includes('高风险才 pause'), 'SKILL 仍含旧句「高风险才 pause」');
});

// keep: 无人值守决策纪律
test('SKILL: auto = 无人值守——停点之外不问 + baseline/merge 写进 run.json', () => {
  assert.match(SKILL, /auto = 无人值守/, '缺 auto 无人值守定义');
  assert.match(SKILL, /停点之外不问/, '缺 auto 禁问条文');
  assert.match(SKILL, /写进 run\.json/, '缺 baseline/merge 三选一写进 run.json 锚点');
});

// keep: orch spec agent-behavior GWT 存在性锚——分流后 orchestration.spec 仍是编排者行为 SSOT 的一部分，锚丢失即 spec 静默退化
test('specs/socai/orchestration.spec.md 存在且含 baseline/merge/auto GWT 锚点', () => {
  assert.ok(existsSync(ORCH_SPEC_PATH), '缺 specs/socai/orchestration.spec.md');
  const spec = readFileSync(ORCH_SPEC_PATH, 'utf8');
  assert.match(spec, /baseline=clean-cut/);
  assert.match(spec, /merge=keep-branch/);
  assert.match(spec, /BLOCKER/);
  assert.match(spec, /GWT/, 'orchestration.spec.md 须为 GWT 形式');
  assert.match(spec, /auto 无人值守/, 'orchestration.spec.md 缺 auto 无人值守 GWT');
  assert.match(spec, /wip-anchor-then-branch/, 'spec 缺 baseline auto 默认路线');
  assert.match(spec, /AUTO_ASSUMED=1/, 'spec 缺 AUTO_ASSUMED=1 锚点');
  assert.match(spec, /run-log\.sh/, 'orchestration.spec.md 缺 run-log.sh GWT');
  assert.match(spec, /LT_DIFF_BASE\.\.HEAD/, 'orchestration.spec.md 缺 committed-diff GWT');
  assert.match(spec, /假绿/, 'orchestration.spec.md 缺目标仓旧 gate 假绿条文');
});

// --- mechanical-loop B1: reviewer 新协议锚点（socai-verdict / 四 severity / verdict_path） ---
// SKILL「blocker → fixer」消费侧锚点已由 mechanical-loop B4a 落地（见下方 B4a/B4b 节）。
const REVIEWER_PATH = path.join(root, '.claude/agents/socai-reviewer.md');

// keep: reviewer 输出协议，parser 只是兜底
test('B1 reviewer 协议：socai-verdict 围栏 + 四 severity + verdict_path 落盘 + delta + 时限', () => {
  const reviewer = readFileSync(REVIEWER_PATH, 'utf8');
  assert.match(reviewer, /```socai-verdict/, 'reviewer.md 须含 socai-verdict JSON 围栏输出协议');
  for (const sev of ['security', 'data-loss', 'crash', 'acceptance']) {
    assert.ok(reviewer.includes(sev), `reviewer.md 缺 blocker 四 severity 词: ${sev}`);
  }
  assert.match(reviewer, /verdict_path/, 'reviewer.md 须含 verdict_path 落盘协议（编排者只传路径不转录）');
  assert.match(reviewer, /heredoc/, 'verdict 落盘须走 Bash heredoc（reviewer 无 Write）');
  assert.match(reviewer, /delta_base/, 'reviewer.md 须含 delta 模式（只审 delta_base..HEAD 增量）');
  assert.match(reviewer, /10 分钟/, 'reviewer.md 须含 10 分钟时限');
  assert.match(reviewer, /unsure/, '拿不准的降 concern 并标 unsure:true');
  assert.match(reviewer, /gate-summary/, 'reviewer 须消费 gate-summary 真值文件（已绿 gate 的测试缺口不重复报）');
  assert.match(reviewer, /file:line/, '保留 file:line 引用铁律');
  assert.match(reviewer, /不改源码/, '保留不改源码铁律');
});

// --- direction-first-slim B2: 真值闭环（verify 落 gate-summary → 编排者透传 → reviewer 消费） ---

// keep: reviewer 判断清单（SKILL 透传锚已退役——run 自己把 verdict 路径传给 reviewer）
test('B2 真值闭环: reviewer 4 类集成盲区 + fix/evidence 协议', () => {
  const reviewer = readFileSync(REVIEWER_PATH, 'utf8');
  assert.match(reviewer, /gate_summary_path/, 'reviewer 缺 gate_summary_path 消费说明');
  assert.match(reviewer, /Mock 遮蔽真实边界/, 'reviewer 缺盲区1 mock');
  assert.match(reviewer, /生产未接线/, 'reviewer 缺盲区2 接线');
  assert.match(reviewer, /process\.env/, 'reviewer 缺盲区3 密钥透传');
  assert.match(reviewer, /位置耦合/, 'reviewer 缺盲区4 位置耦合');
  assert.match(reviewer, /"fix"/, 'reviewer 缺 fix 字段协议');
  assert.match(reviewer, /evidence/, 'reviewer 缺 evidence 字段协议');
});

// --- mechanical-loop B4a: review-done（blocker-only + carry disposition）协议锚点 ---

// keep: 反向锚防回潮（旧句「CONCERNS 自动修」废止）+ orch spec blocker-only/disposition 条文存在性——concern 不触发 fixer 是判断纪律，无机器等价物
test('B4a: SKILL 不再含「review CONCERNS 自动修一轮再审」，改为 blocker-only；orchestration.spec 同步', () => {
  assert.ok(!SKILL.includes('review CONCERNS 自动修一轮再审'), 'SKILL 仍含旧句「review CONCERNS 自动修一轮再审」');
  const spec = readFileSync(ORCH_SPEC_PATH, 'utf8');
  assert.ok(!spec.includes('review CONCERNS 自动修一轮再审'), 'orchestration.spec 仍含旧句');
  assert.match(spec, /blocker 才修/, 'orchestration.spec 缺「blocker 才修」表述');
  assert.match(spec, /disposition/, 'orchestration.spec 缺 concern disposition 条文');
  assert.match(spec, /永不触发 fixer/, 'orchestration.spec 缺 concern/nit 永不触发 fixer 条文');
});

// --- mechanical-loop B7: executor 开工仪式 ---

// keep: executor prompt 文本锚——executor 是 spawn 的 subagent，其开工仪式行为测试够不到，只能锚 prompt 条文
test('B7: executor.md 开工仪式 + init.sh 冒烟 + trailer + 翻 passes 锚点', () => {
  const executor = readFileSync(EXECUTOR_PATH, 'utf8');
  assert.match(executor, /开工仪式/, 'executor.md 缺开工仪式节');
  assert.match(executor, /init\.sh/, 'executor.md 缺 init.sh 冒烟');
  assert.match(executor, /repo-notes\.md/, 'executor.md 缺 repo-notes.md');
  assert.match(executor, /BLOCKER env/, 'init.sh 非 0 → 停回报 BLOCKER env');
  assert.match(executor, /E2E: pass/, 'executor.md 缺 E2E: pass trailer');
  assert.match(executor, /E2E: n\/a/, 'executor.md 缺 E2E: n/a 兜底');
  assert.match(executor, /Test-Cmd:/, 'executor.md 缺 Test-Cmd: trailer');
  assert.match(executor, /只改 passes 与 commit/, 'executor.md 缺「只改 passes 与 commit」条文（I8）');
  assert.match(executor, /≤5 行/, '开工复述 ≤5 行');
  assert.match(executor, /≤6 行/, '返回摘要 ≤6 行');
  assert.match(executor, /≤10 行/, 'repo-notes 追加 ≤10 行');
  assert.match(executor, /150 行/, 'repo-notes >150 行压缩最旧');
  assert.match(executor, /git log --oneline -10/, '开工仪式 git log 步');
  assert.match(executor, /test-first|test-first/i, '保留 test-first 纪律');
  assert.match(executor, /wip\(batch\):/, '保留 wip 规则');
  assert.match(executor, /switch\/merge\/push|绝不 switch/, '保留不 switch/merge/push 纪律');
  assert.match(executor, /禁止 `git add -A`/, '并行纪律：禁 add -A');
});

// keep: orch spec 四动词/收工 GWT 存在性锚——脚本行为分流到 socai-batch.test.mjs 后，spec 侧条文仍是 SSOT 的一部分
test('B7: orchestration.spec 循环四动词节 + executor 收工 GWT（init.sh 停 / trailer / repo-notes 追加 / I12 补）', () => {
  const spec = readFileSync(ORCH_SPEC_PATH, 'utf8');
  assert.match(spec, /四动词/, 'spec 缺循环四动词节');
  // E2E_MISSING / TRAILER_MISSING / PASSES_NOT_FLIPPED 属脚本行为，锚已分流到 socai-batch.test.mjs
  assert.match(spec, /init\.sh/, 'spec 缺开工仪式 init.sh GWT');
  assert.match(spec, /repo-notes/, 'spec 缺 repo-notes 追加纪律');
  assert.match(spec, /Test-Cmd:/, 'spec 缺翻 passes 必带 trailer GWT');
  assert.match(spec, /spawn_prompt|feature-<id>\.prompt\.md/, 'spec 缺 plan-next spawn prompt GWT');
});

// keep: ma-v3 spec 执行层/持久层 GWT 存在性锚 + 旧句「commit 到分支 + 更新 progress」废止防回潮——spine 口径的 SSOT 锚
test('B7: ma-v3 spec 执行层改「commit + 翻 passes」；持久层改 00-master（意图）+ feature_list（执行单元）', () => {
  const spec = readFileSync(MAV3_SPEC_PATH, 'utf8');
  assert.ok(!spec.includes('commit 到 socai/<slug> 分支 + 更新 .socai/<slug>/progress'), 'ma-v3 spec 仍含旧句「commit + 更新 progress」');
  assert.match(spec, /翻 feature_list|翻 passes/, 'ma-v3 spec 执行层缺「commit + 翻 passes」');
  assert.match(spec, /feature_list\.json/, 'ma-v3 spec 持久层缺 feature_list.json（执行单元）');
  assert.match(spec, /00-master/, 'ma-v3 spec 持久层缺 00-master（意图）');
});

// --- direction-first-slim B1: plan-review 两层 5 维（零能力丢失反例锚点：被删计划维由机械门禁/事后 review 接住） ---

// keep: SSOT=代码 PLAN_REVIEW_DIMS + prompt 构造，这里锚的是镜像义务——attack SKILL 侧维度漂移无行为测试兜底，只能靠镜像断言抓
// SSOT = socai-call.mjs 的 PLAN_REVIEW_DIMS + buildPlanReviewPrompt；attack SKILL.md 只镜像维度名。
test('attack 模式1: plan-review 两层 5 维（方向一票否决）+ 被删维度下线', () => {
  assert.equal(PLAN_REVIEW_DIMS.length, 5, 'PLAN_REVIEW_DIMS 应为两层 2+3 五维');
  const dir = mkdtempSync(path.join(tmpdir(), 'protocol-pr-'));
  try {
    writeFileSync(path.join(dir, 'master.md'), '# MASTER_CONTENT_X\n');
    writeFileSync(path.join(dir, '01.spec.md'), '# SPEC_CONTENT_Y\n');
    const p = buildPlanReviewPrompt(path.join(dir, 'master.md'), [path.join(dir, '01.spec.md')]);
    for (const d of PLAN_REVIEW_DIMS) {
      assert.ok(p.includes(d), `prompt 应含维度 ${d}`);
    }
    assert.ok(p.includes('第一关不通过'), 'prompt 缺「第一关不通过」早停锚点');
    assert.ok(p.includes('SPIKE_REQUIRED'), 'prompt 缺 SPIKE_REQUIRED 早停锚点');
    assert.ok(p.includes('plan-revise'), 'prompt 下一步行缺 plan-revise 修订通道（须与 attack SKILL 同文案）');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  // 镜像检查：SSOT（代码）改维度名时，attack SKILL.md 必须同步镜像，由这里抓。
  const attack = readFileSync(path.join(root, '.claude/skills/socai-attack/SKILL.md'), 'utf8');
  for (let i = 0; i < PLAN_REVIEW_DIMS.length; i++) {
    assert.ok(attack.includes(PLAN_REVIEW_DIMS[i]), `attack 模式1 缺维度镜像 ${PLAN_REVIEW_DIMS[i]}`);
  }
  assert.ok(attack.includes('plan-revise'), 'attack SKILL 下一步行缺 plan-revise 镜像（下一步行与 prompt 任一侧漂移由这里抓）');
  for (const gone of ['架构层归属', '现状拓扑', '批次大小']) {
    assert.ok(!attack.includes(gone), `attack 仍含被删维度 ${gone}`);
  }
});

// keep: 计划者判断纪律锚——方向核对自审 + spike 分流是计划期判断，无机器等价物；40%/横跨教条的废止靠反向锚防回潮
test('plan skill: 自审切方向核对（去横跨教条与 40% 假定量）', () => {
  const plan = readFileSync(path.join(root, '.claude/skills/socai-plan/SKILL.md'), 'utf8');
  assert.ok(plan.includes('方向与致命假设已核对'), 'plan 缺方向核对自审项');
  assert.ok(plan.includes('/socai-spike'), 'plan 缺 spike 分流提示');
  assert.ok(!plan.includes('40%'), 'plan 仍含 symptom+scaffold 40% 假定量');
  assert.ok(!plan.includes('横跨 3+ 层'), 'plan 仍含横跨 3+ 层教条');
});

// keep: plan skill 改 JSON-first 后必须直接产 feature_list.json（计划期门两命令）
test('plan skill: JSON-first——直接产 feature_list.json + 计划期门 --table', () => {
  const plan = readFileSync(path.join(root, '.claude/skills/socai-plan/SKILL.md'), 'utf8');
  assert.ok(plan.includes('feature_list.json'), 'plan 缺 feature_list.json 产物锚点');
  assert.ok(plan.includes('--table'), 'plan 缺计划期门 --table 人读检查锚点');
});

// keep: 五件套 + run.json 是脚本化编排（socai-batch run）的输入面，规划会话直接产；文字锚点即契约
test('plan skill: 五件套 + run.json——init.sh / repo-notes / run.json 字段 + wave 分配规则', () => {
  const plan = readFileSync(path.join(root, '.claude/skills/socai-plan/SKILL.md'), 'utf8');
  assert.ok(plan.includes('五件套 + run.json'), 'plan 缺「五件套 + run.json」产物节');
  assert.ok(plan.includes('init.sh'), 'plan 缺 init.sh 产物锚点');
  assert.ok(plan.includes('repo-notes.md'), 'plan 缺 repo-notes.md 产物锚点');
  assert.ok(plan.includes('run.json'), 'plan 缺 run.json 产物锚点');
  for (const f of ['goal', 'baseline', 'merge', 'executor', 'reviewer', 'parallel', 'wave_cmd', 'review_waves']) {
    assert.ok(plan.includes(f), `plan 缺 run.json 字段锚点 ${f}`);
  }
  assert.ok(plan.includes('.socai/<slug>/'), 'plan 缺产出目录默认 .socai/<slug>/');
  assert.ok(plan.includes('--from'), 'plan 缺 socai-batch run --from 搬运锚点');
  assert.match(plan, /每 entry 填 `?wave/, 'plan 缺 wave 分配规则');
  assert.ok(plan.includes('同 wave 白名单两两无交集'), 'plan 缺同波白名单不相交规则');
  assert.ok(plan.includes('先拆文件再拆 entry'), 'plan 缺宽度不够时先拆文件的拆法');
  assert.ok(plan.includes('init.sh 实跑 exit 0'), 'plan 缺自审项「init.sh 实跑 exit 0」');
});

// --- direction-first-slim B3: 证伪前后取舍（/socai-spike + Scout） ---
const SPIKE_PATH = path.join(root, '.claude/skills/socai-spike/SKILL.md');
const README_PATH = path.join(root, 'README.md');
const AGENTS_PATH = path.join(root, 'AGENTS.md');

// keep: 证伪轨铁律锚——隔离分支/禁直合/三裁决/禁模型自动触发是 spike 硬约束，文字存在性即契约
test('B3: socai-spike skill 存在 + 3 条硬约束锚点 + 非强制边界', () => {
  assert.ok(existsSync(SPIKE_PATH), '缺 socai-spike/SKILL.md');
  const spike = readFileSync(SPIKE_PATH, 'utf8');
  assert.match(spike, /spike\/<slug>/, '缺隔离分支锚点');
  assert.match(spike, /禁止直接 merge/, '缺禁直合 main 锚点');
  assert.match(spike, /squash/, '禁直合须同时覆盖 squash');
  for (const v of ['GO', 'PIVOT', 'KILL']) assert.ok(spike.includes(v), `缺裁决 ${v}`);
  assert.match(spike, /run-log\.sh spike|RUNLOG" spike/, '缺 run-log spike 结案锚点');
  assert.match(spike, /RUNLOG" spike --slug|run-log\.sh spike --slug/, '须含实际结案命令行（不止散文提及）');
  assert.match(spike, /^disable-model-invocation: true$/m, '须禁模型自动触发（只能用户显式 /socai-spike）');
  assert.match(spike, /关闭 spec-sync|不跑 `check-spec-sync/, '缺关闭 spec-sync 锚点');
  assert.match(spike, /确定性任务直接走/, '缺「清晰任务不强制走 spike」边界');
  assert.match(spike, /Pass \/ Fail|Pass\/Fail/, '缺客观判据锚点');
});

// keep: 判断（spike 分流是判断类锚；Scout 锚已随 initializer 编排散文退役——socai-plan 的活）
test('B3: /socai SKILL 分流锚（Scout 锚退役）', () => {
  assert.match(SKILL, /\/socai-spike/, '缺 spike 分流提示');
});

// keep: 原生编排口径是本 skill 的存在理由（防 run 循环散文回潮；循环由会话按决策表跑，ADR 0003）
test('SKILL: 原生编排口径——四步原生循环在，socai-batch run / --max-waves 散文退役', () => {
  assert.match(SKILL, /原生循环/, '缺原生循环锚点');
  assert.match(SKILL, /progress write/, '缺每批 progress 回写锚点');
  assert.match(SKILL, /decisions\.mjs validate/, '缺决策表 validate 锚点');
  assert.ok(!SKILL.includes('socai-batch run'), 'run 循环已退役——SKILL 不得再含 socai-batch run 命令锚（ADR 0003）');
  assert.ok(!SKILL.includes('--max-waves'), 'run 循环已退役——SKILL 不得再含 --max-waves');
  assert.ok(!SKILL.includes('宿主'), '宿主 spawn 表应已退役（会话直接 Agent spawn）');
});

// keep: orch spec 证伪前后取舍 GWT 存在性锚——分流后仍是 SSOT 的一部分，节被删即证伪轨契约静默丢失
test('B3: orchestration spec 证伪前后取舍 GWT 节', () => {
  const orch = readFileSync(ORCH_SPEC_PATH, 'utf8');
  assert.match(orch, /证伪前后取舍/, '缺 GWT 节标题');
  assert.match(orch, /run-log\.sh spike/, '缺 spike 结案 GWT');
  assert.match(orch, /只读 Scout|只读 Explore/, '缺 Scout GWT');
});

// keep: 入口断链防回潮——README/AGENTS 是用户照着敲的文案，删入口行/用途/非强制边界即红
test('B3: README 与 AGENTS 入口钉死（用途 + 非强制边界）', () => {
  for (const [label, text] of [['README', readFileSync(README_PATH, 'utf8')], ['AGENTS', readFileSync(AGENTS_PATH, 'utf8')]]) {
    assert.ok(text.includes('/socai-spike'), `${label} 缺 /socai-spike 入口`);
    assert.match(text, /证伪|试错/, `${label} 缺用途描述`);
    assert.match(text, /确定性任务不强制|不强制走 spike|直接走 `?\/socai/, `${label} 缺非强制边界`);
  }
});
