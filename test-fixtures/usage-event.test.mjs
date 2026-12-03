// usage-event.test.mjs — feature usage-event：socai-call exec / diff-review 完成一次调用后
// 向活跃 run 落 type=usage 事件（model/tokens/costUsd/context；usage 为空 → usage_missing=true）。
// 跑法：node --test test-fixtures/usage-event.test.mjs
// 独立可跑（不 import 其他 fixture）；注入 fake-agent.sh + MA_FAKE_USAGE 控制 token 数。

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(here, '..');
const FAKE_AGENT = path.join(here, 'fake-agent.sh');
const SOCAI_CALL = path.join(ROOT, 'socai-call.mjs');
const RUN_LOG = path.join(ROOT, '.claude', 'skills', 'socai', '_runtime', 'run-log.sh');

function runCall({ configHome, cwd, args, env = {} }) {
  return spawnSync(process.execPath, [SOCAI_CALL, ...args], {
    cwd,
    encoding: 'utf8',
    env: {
      ...process.env,
      MA_CONFIG_HOME: configHome,
      MA_AGENT_BIN_KIMI: FAKE_AGENT,
      MA_AGENT_BIN_CLAUDE: FAKE_AGENT,
      SOCAI_RUN_SLUG: '',
      ...env,
    },
    timeout: 60_000,
    maxBuffer: 10 * 1024 * 1024,
  });
}

function startRun(logRoot, slug, cwd) {
  mkdirSync(logRoot, { recursive: true });
  const r = spawnSync('bash', [RUN_LOG, 'start', '--slug', slug], {
    cwd, encoding: 'utf8', env: { ...process.env, SOCAI_LOG_ROOT: logRoot },
  });
  const runId = (r.stdout || '').trim();
  assert.match(runId, new RegExp(`-${slug}$`), `start 应输出 run_id（stderr: ${r.stderr}）`);
  return runId;
}

function readEvents(logRoot, runId) {
  return readFileSync(path.join(logRoot, 'runs', `${runId}.jsonl`), 'utf8')
    .trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));
}

function makeExecFixtures({ executor = { backend: 'claude-deepseek' } } = {}) {
  const dir = mkdtempSync(path.join(tmpdir(), 'usage-exec-'));
  const cfgHome = path.join(dir, 'cfg');
  mkdirSync(cfgHome, { recursive: true });
  writeFileSync(path.join(cfgHome, 'config.json'), JSON.stringify({ roles: { executor } }));
  const promptFile = path.join(dir, 'batch.prompt.md');
  writeFileSync(promptFile, '你是 socai-executor\n\n实现 batch X：add pow(a,b)。test-first，commit 到分支，回 ≤6 行摘要。');
  return { cfgHome, dir, promptFile };
}

function makeDiffRepo() {
  const dir = mkdtempSync(path.join(tmpdir(), 'usage-diff-'));
  const git = (args) => spawnSync('git', args, { cwd: dir, encoding: 'utf8' });
  const cfg = ['-c', 'user.email=t@t', '-c', 'user.name=t'];
  git(['init', '-q']);
  writeFileSync(path.join(dir, 'a.txt'), 'baseline\n');
  git([...cfg, 'add', '-A']); git([...cfg, 'commit', '-q', '-m', 'base']);
  writeFileSync(path.join(dir, 'a.txt'), 'changed\n');
  git([...cfg, 'add', '-A']); git([...cfg, 'commit', '-q', '-m', 'change']);
  return dir;
}

test('usage-event: exec 完成 → type=usage 事件含 model/tokens/costUsd/context（slug 走 env）', () => {
  const { cfgHome, dir, promptFile } = makeExecFixtures();
  const logRoot = path.join(mkdtempSync(path.join(tmpdir(), 'usage-log-')), 'root');
  const runId = startRun(logRoot, 'ue-exec', dir);
  try {
    // SOCAI_RUN_SLUG env + 位置参数 prompt 文件：复刻编排者真实调用（无 --slug flag）。
    // slug 解析没守卫时 rest[0]（prompt 路径）会被误当 slug → 事件静默丢失。
    const r = runCall({
      configHome: cfgHome, cwd: dir,
      args: ['exec', promptFile, '--timeout=30'],
      env: {
        SOCAI_LOG_ROOT: logRoot, SOCAI_RUN_SLUG: 'ue-exec',
        MA_AGENT_BIN_CLAUDE_DEEPSEEK: FAKE_AGENT, MA_DEEPSEEK_KEY: 'fake-key',
        MA_FAKE_USAGE: '1234',
      },
    });
    assert.equal(r.status, 0, `stdout:\n${r.stdout}\nstderr:\n${r.stderr}`);
    assert.match(r.stdout, /执行摘要/, '主流程输出不受事件写入影响');
    const usage = readEvents(logRoot, runId).filter((e) => e.type === 'usage');
    assert.equal(usage.length, 1, `应恰好一条 usage 事件（全部: ${JSON.stringify(usage)}）`);
    const ev = usage[0];
    assert.ok('model' in ev, 'payload 应含 model 字段');
    assert.equal(ev.tokens, 1234, 'tokens 应取 runAgent 解析的 usage 总数');
    assert.ok('costUsd' in ev, 'payload 应含 costUsd 字段（无 cost 的 backend 为 null）');
    assert.equal(ev.context, promptFile, 'exec 的 context 应为 prompt 文件路径');
    assert.equal(ev.backend, 'claude-deepseek');
    assert.ok(!ev.usage_missing, '有 usage 时不得标 usage_missing');
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(path.dirname(logRoot), { recursive: true, force: true });
  }
});

test('usage-event: usage 为空（kimi 不暴露）→ 仍落事件 usage_missing=true + exit 0', () => {
  const { cfgHome, dir, promptFile } = makeExecFixtures({ executor: { backend: 'kimi' } });
  const logRoot = path.join(mkdtempSync(path.join(tmpdir(), 'usage-log-')), 'root');
  const runId = startRun(logRoot, 'ue-miss', dir);
  try {
    const r = runCall({
      configHome: cfgHome, cwd: dir,
      args: ['exec', promptFile, '--timeout=30', '--slug', 'ue-miss'],
      env: { SOCAI_LOG_ROOT: logRoot, MA_AGENT_BIN_KIMI: FAKE_AGENT },
    });
    assert.equal(r.status, 0, `usage 缺失不得影响退出码。stdout:\n${r.stdout}\nstderr:\n${r.stderr}`);
    assert.match(r.stdout, /执行摘要/, '主流程输出完好');
    const usage = readEvents(logRoot, runId).filter((e) => e.type === 'usage');
    assert.equal(usage.length, 1, 'usage 为空也要落事件');
    assert.equal(usage[0].usage_missing, true, '应标 usage_missing=true');
    assert.ok(!usage[0].tokens, '无 usage 时 tokens 不应有数字');
    assert.equal(usage[0].context, promptFile);
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(path.dirname(logRoot), { recursive: true, force: true });
  }
});

test('usage-event: diff-review 完成 → usage 事件 context=base..head；仍不写 plan_review', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'usage-cfg-'));
  const cfgHome = path.join(dir, 'cfg');
  mkdirSync(cfgHome, { recursive: true });
  writeFileSync(path.join(cfgHome, 'config.json'), JSON.stringify({ roles: { reviewer: { backend: 'claude' } } }));
  const repo = makeDiffRepo();
  const logRoot = path.join(mkdtempSync(path.join(tmpdir(), 'usage-log-')), 'root');
  const runId = startRun(logRoot, 'ue-diff', repo);
  try {
    const r = runCall({
      configHome: cfgHome, cwd: repo,
      args: ['diff-review', 'HEAD~1', 'HEAD', '--slug', 'ue-diff', '--timeout=30'],
      env: { SOCAI_LOG_ROOT: logRoot, MA_FAKE_USAGE: '777' },
    });
    assert.equal(r.status, 0, `stdout:\n${r.stdout}\nstderr:\n${r.stderr}`);
    const events = readEvents(logRoot, runId);
    const usage = events.filter((e) => e.type === 'usage');
    assert.equal(usage.length, 1, `应恰好一条 usage 事件（全部: ${JSON.stringify(events.map((e) => e.type))}）`);
    assert.equal(usage[0].tokens, 777);
    assert.equal(usage[0].context, 'HEAD~1..HEAD', 'diff-review 的 context 应为 diff 区间');
    assert.equal(usage[0].cmd, 'diff-review');
    assert.ok(!events.some((e) => e.type === 'plan_review'), 'diff-review 不得写 plan_review 事件（生产写入方仅 plan-review）');
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(repo, { recursive: true, force: true });
    rmSync(path.dirname(logRoot), { recursive: true, force: true });
  }
});

test('usage-event: 无活跃 run（无 slug）→ 不写 usage 事件且主流程 exit 0（CLI 独立可用）', () => {
  const { cfgHome, dir, promptFile } = makeExecFixtures();
  const logRoot = path.join(mkdtempSync(path.join(tmpdir(), 'usage-log-')), 'root');
  startRun(logRoot, 'ue-other', dir); // 有活跃 run，但本次调用不挂它
  try {
    const r = runCall({
      configHome: cfgHome, cwd: dir,
      args: ['exec', promptFile, '--timeout=30'],
      env: {
        SOCAI_LOG_ROOT: logRoot,
        MA_AGENT_BIN_CLAUDE_DEEPSEEK: FAKE_AGENT, MA_DEEPSEEK_KEY: 'fake-key',
      },
    });
    assert.equal(r.status, 0, `stdout:\n${r.stdout}\nstderr:\n${r.stderr}`);
    const runId = spawnSync('cat', [path.join(logRoot, 'current', 'ue-other')], { encoding: 'utf8' }).stdout.trim();
    const events = readEvents(logRoot, runId);
    assert.ok(!events.some((e) => e.type === 'usage'), '无 slug 不得写 usage 事件');
    assert.match(r.stdout, /执行摘要/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(path.dirname(logRoot), { recursive: true, force: true });
  }
});

test('usage-event: 事件写失败（runs 路径被普通文件占用）→ 只 stderr warn，主流程仍 exit 0', () => {
  const { cfgHome, dir, promptFile } = makeExecFixtures();
  const logRoot = path.join(mkdtempSync(path.join(tmpdir(), 'usage-log-')), 'root');
  startRun(logRoot, 'ue-ro', dir);
  // 失败模拟必须与特权无关：chmod 0o400 在 root/特权环境拦不住写（verify 环境实测前提失效 → stderr 空）。
  // 改用「runs 路径是普通文件」：append_jsonl 先 `mkdir -p "$RUNS"`（run-log.sh set -euo pipefail）
  // → mkdir 对文件路径必败（EEXIST/ENOTDIR，root 也一样）→ event 退出非 0 → stderr warn。
  const runsPath = path.join(logRoot, 'runs');
  rmSync(runsPath, { recursive: true, force: true });
  writeFileSync(runsPath, 'not a directory\n');
  try {
    const r = runCall({
      configHome: cfgHome, cwd: dir,
      args: ['exec', promptFile, '--timeout=30', '--slug', 'ue-ro'],
      env: {
        SOCAI_LOG_ROOT: logRoot,
        MA_AGENT_BIN_CLAUDE_DEEPSEEK: FAKE_AGENT, MA_DEEPSEEK_KEY: 'fake-key',
        MA_FAKE_USAGE: '42',
      },
    });
    assert.equal(r.status, 0, `事件写失败不得影响退出码。stdout:\n${r.stdout}\nstderr:\n${r.stderr}`);
    assert.match(r.stdout, /执行摘要/, '主流程输出完好');
    assert.match(r.stderr, /usage/, '写失败应有 stderr 警告');
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(path.dirname(logRoot), { recursive: true, force: true });
  }
});
