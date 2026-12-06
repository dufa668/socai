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

// keep: 编排者判断，无机器等价物
test('SKILL: 开工 baseline 三选一锚点齐全', () => {
  assert.match(SKILL, /baseline=clean-cut/, '缺 baseline=clean-cut');
  assert.match(SKILL, /baseline=wip-anchor-then-branch/, '缺 baseline=wip-anchor-then-branch');
  assert.match(SKILL, /baseline=reuse-head/, '缺 baseline=reuse-head');
});

// keep: 编排者判断，无机器等价物（脏树先问 + 禁默默 add -A）
test('SKILL: 脏工作区未指定 baseline → 不进 executor 先问', () => {
  assert.match(SKILL, /git status --porcelain/, '缺脏树探测命令锚点');
  assert.match(SKILL, /不进 executor，先问/, '缺「脏树先问」条文');
  assert.match(SKILL, /禁止默默 `git add -A`/, '缺禁止默默 add -A 条文');
});

// keep: 编排者判断，无机器等价物
test('SKILL: merge target 三选一锚点齐全 + 禁止默认 squash main', () => {
  assert.match(SKILL, /merge=main/, '缺 merge=main');
  assert.match(SKILL, /merge=integration:/, '缺 merge=integration:<branch>');
  assert.match(SKILL, /merge=keep-branch/, '缺 merge=keep-branch');
  assert.match(SKILL, /禁止默认 squash/, '缺「禁止默认 squash」条文');
});

// keep: auto 停点是编排者决策纪律
test('SKILL: auto 停点 = BLOCKER / 产物验收失败 / fixer 满 3 / infra_fails≥2', () => {
  assert.match(SKILL, /BLOCKER/, 'auto 停点缺 BLOCKER');
  assert.match(SKILL, /产物验收失败/, 'auto 停点缺产物验收失败');
  assert.match(SKILL, /fixer 满 3/, 'auto 停点缺 fixer 满 3');
  assert.match(SKILL, /infra_fails≥2/, 'auto 停点缺 infra_fails≥2');
  assert.match(SKILL, /不停：仅因/, '缺「不停：仅因 high-risk」反向条文');
});

// keep: 反向锚防回潮
test('SKILL: 旧句「高风险才 pause」已废止（无有效条文命中）', () => {
  assert.ok(!SKILL.includes('高风险才 pause'), 'SKILL 仍含旧句「高风险才 pause」');
});

// keep: 无人值守决策纪律
test('SKILL: auto 无人值守——禁问条文 + 默认推荐路线锚点齐全', () => {
  assert.match(SKILL, /auto = 无人值守/, '缺 auto 无人值守定义');
  assert.match(SKILL, /禁止任何形式提问\/等确认/, '缺 auto 禁问条文');
  assert.match(SKILL, /auto 默认(推荐)?路线/, '缺 auto 默认路线锚点');
  assert.match(SKILL, /AUTO_ASSUMED=1/, '缺 AUTO_ASSUMED=1 假设记账锚点');
  // 三处历史「先问」条文须有 auto 豁免或默认路线覆盖
  assert.match(SKILL, /auto 不问，走默认 `wip-anchor-then-branch`/, 'baseline 歧义缺 auto 默认路线');
  assert.match(SKILL, /auto 模式跳过人工确认，直接收口/, '收尾缺 auto 跳过人工确认条文');
});

// keep: 编排者记账纪律
test('SKILL: batch_base 治理收口条文（功能收口后清 base，治理 commit 不用旧 base）', () => {
  assert.match(SKILL, /治理 commit/, '缺治理 commit 条文');
  assert.match(SKILL, /batch_base=/, '缺 batch_base= 收口锚点');
});

// keep: 收尾产物测量命令引用（check-artifact.sh）
test('SKILL: acceptance.artifact 已落地（B05）——字段存在且收尾指向 check-artifact.sh', () => {
  assert.match(SKILL, /收尾产物测量/, 'SKILL 收尾须指向 orchestration.spec「收尾产物测量」节');
  assert.match(SKILL, /acceptance\.artifact/, 'B05 落地后 SKILL 须含 acceptance.artifact 字段协议');
  assert.match(SKILL, /check-artifact\.sh/, 'SKILL 收尾须指向 check-artifact.sh');
});

// keep: 编排者必须跑的命令引用
test('SKILL: 执行日志 run-log.sh + SOCAI_LOG_ROOT 锚点', () => {
  assert.match(SKILL, /run-log\.sh/, '缺 run-log.sh');
  assert.match(SKILL, /SOCAI_LOG_ROOT/, '缺 SOCAI_LOG_ROOT');
  assert.match(SKILL, /local\/share\/socai\/logs/, '缺 ~/.local/share/socai/logs 默认落点');
  assert.match(SKILL, /snapshot-plans/, '缺 snapshot-plans');
  assert.match(SKILL, /测试命令/, '缺 test-gate 是命令不是 spec 的条文');
  assert.match(SKILL, /BUGMEM=/, '缺 BUGMEM= 赋值，禁止只写空 $BUGMEM');
  assert.match(SKILL, /SOCAI_HOME/, '缺 SOCAI_HOME');
  assert.match(SKILL, /runtime\/bug-memory\.sh/, '缺 SOCAI_HOME/runtime bug-memory 回退');
  assert.match(SKILL, /RUNLOG=/, '缺 RUNLOG= 赋值');
  assert.match(SKILL, /\*\.prompt\.md/, 'snapshot 须含 prompt');
});

// keep: 环境判断
test('SKILL: 宿主 spawn 三选一（禁止猜）', () => {
  assert.match(SKILL, /host=cursor/, '缺 host=cursor');
  assert.match(SKILL, /host=trae/, '缺 host=trae');
  assert.match(SKILL, /host=workbuddy/, '缺 host=workbuddy');
  assert.match(SKILL, /禁止猜/, '缺「禁止猜」宿主协议');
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

// keep: reviewer 判断清单
test('B2 真值闭环: SKILL gate_summary_path 透传 + reviewer 4 类集成盲区 + fix/evidence 协议', () => {
  const reviewer = readFileSync(REVIEWER_PATH, 'utf8');
  assert.match(SKILL, /gate_summary_path/, 'SKILL 缺 gate_summary_path 透传条文');
  assert.match(SKILL, /gate-summary\.md/, 'SKILL 缺 gate-summary 文件锚点');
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

// keep: 编排者必须跑的命令引用（review-done 的 disposition/retry/exhausted 决策已由 socai-batch 行为测试覆盖）
test('B4a: SKILL 含 review-done 命令引用', () => {
  assert.match(SKILL, /socai-batch(\.mjs)? review-done/, 'SKILL 缺 review-done 动词');
});

// --- mechanical-loop B4b: finish / distill 的 SKILL 命令锚点（spec 侧条文已分流到行为测试 socai-batch.test.mjs） ---

// keep: 编排者必须传的 flag
test('B4b: SKILL 含 finish 动词 + --accept-unreviewed + --distill=prepare + distill prompt 指针', () => {
  assert.match(SKILL, /socai-batch(\.mjs)? finish/, 'SKILL 缺 finish 动词');
  assert.match(SKILL, /--accept-unreviewed/, 'SKILL 缺 --accept-unreviewed 锚点');
  assert.match(SKILL, /--distill=prepare/, 'SKILL 缺 --distill=prepare 锚点');
  assert.match(SKILL, /--distill=done/, 'SKILL 缺 --distill=done 收口锚点');
  assert.match(SKILL, /distill\.prompt\.md/, 'SKILL 缺 distill prompt 模板指针');
  assert.match(SKILL, /不收口、不 spawn|不 spawn 任何 agent/, 'SKILL 缺 socai-batch 不 spawn 铁律锚点');
});

// --- mechanical-loop B6: initializer 五件套（feature_list / orig 快照 / init.sh / repo-notes / 00-master 只留意图） ---

// keep: 编排者产物与门
test('B6: SKILL initializer 五件套锚点 + validator 门（非 0 不得进 executor，auto 不跳）', () => {
  for (const a of ['feature_list.json', 'feature_list.orig.json', 'init.sh', 'repo-notes.md']) {
    assert.ok(SKILL.includes(a), `SKILL 缺 initializer 产物锚点: ${a}`);
  }
  assert.match(SKILL, /不在 00-master 含批次清单|00-master[^。\n]*不含批次清单/, 'SKILL 缺「00-master 只留意图」条文');
  assert.match(SKILL, /validator 非 0 不得进 executor/, 'SKILL 缺 validator 门条文（BLOCKER 级）');
  assert.match(SKILL, /STOP，不降级 markdown|不降级 markdown/, 'SKILL 缺 auto 非 trivial 无 JSON → STOP 条文');
  assert.match(SKILL, /重新快照/, 'SKILL 缺修订 / 加 sweep / entry 改动重快照 orig 条文（I8）');
  assert.match(SKILL, /spec_path/, 'NN-spec 可选路径锚点（路径放 entry.spec_path）');
  assert.match(SKILL, /whitelist\+spec_sync 必填|whitelist 与 spec_sync 必填/, 'SKILL 缺非 trivial entry 必填条文');
  const spec = readFileSync(ORCH_SPEC_PATH, 'utf8');
  assert.match(spec, /initializer 产物/, 'orchestration.spec 缺 initializer 产物节');
  assert.match(spec, /feature_list\.orig\.json/, 'spec 缺 orig 快照 GWT');
  assert.match(spec, /init\.sh/, 'spec 缺 init.sh GWT');
  assert.match(spec, /repo-notes/, 'spec 缺 repo-notes GWT');
});

// --- mechanical-loop B7: 循环四动词 + executor 开工仪式 ---

// keep: 命令引用
test('B7: SKILL 循环四动词 + recall 事件描述（B8 report 要读）+ guide 指针', () => {
  assert.match(SKILL, /socai-batch(\.mjs)? plan-next/, 'SKILL 缺 plan-next 动词');
  assert.match(SKILL, /socai-batch(\.mjs)? verify/, 'SKILL 缺 verify 动词');
  assert.match(SKILL, /socai-batch(\.mjs)? review-done/, 'SKILL 缺 review-done 动词');
  assert.match(SKILL, /socai-batch(\.mjs)? finish/, 'SKILL 缺 finish 动词');
  assert.match(SKILL, /--type recall/, 'SKILL 「留」清单显式含 recall 事件描述（B8 report 要读）');
  assert.match(SKILL, /docs\/socai-guide\.md/, 'SKILL 缺瘦身细则指针（gate 清单 / attempts / batch_base / distill 闸 / isChoiceApp 命令移 guide）');
});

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

// keep: 判断（spike 分流 + Scout 落点同句防假绿）
test('B3: /socai SKILL 分流 + Scout 锚点', () => {
  assert.match(SKILL, /\/socai-spike/, '缺 spike 分流提示');
  assert.match(SKILL, /只读 Explore[^\n]*repo-notes\.md/, 'Scout 与落点须同句（防别处 repo-notes 字样兜底假绿）');
  assert.match(SKILL, /repo-notes\.md/, 'Scout 落点锚点');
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
