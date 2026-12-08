// socai-call-verify.test.mjs — `verify` 动词：探各 backend 连通（B2 幽灵命令修复）。
// 跑法：node --test test-fixtures/socai-call-verify.test.mjs
// 此前 guide 前置写「socai verify 探各 backend 连通」——socai-call 没有这个动词，编排者照文案敲必
// 「未知命令」exit 2。本测试锁 dispatch 识别 + 表格输出 + 连通汇总退出码。
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.join(here, '..');
const CALL = path.join(root, 'socai-call.mjs');
const FAKE_AGENT = path.join(here, 'fake-agent.sh');

/** 四个 probe backend（VERIFY_BACKEND_IDS）全指 fake-agent.sh：探针快、可断言 ok 形态，不打真网络。 */
function runCall(t, args, { env = {} } = {}) {
  const dir = mkdtempSync(path.join(tmpdir(), 'socai-call-verify-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return spawnSync(process.execPath, [CALL, ...args], {
    cwd: dir,
    encoding: 'utf8',
    env: {
      ...process.env,
      MA_AGENT_BIN_CLAUDE: FAKE_AGENT,
      MA_AGENT_BIN_KIMI: FAKE_AGENT,
      MA_AGENT_BIN_CODEX: FAKE_AGENT,
      MA_AGENT_BIN_CURSOR: FAKE_AGENT,
      SOCAI_RUN_SLUG: '',
      ...env,
    },
    timeout: 120_000,
    maxBuffer: 4 * 1024 * 1024,
  });
}

test('verify: 动词被 dispatch 识别 → 不再「未知命令」，stdout 出 backend 表（B2）', (t) => {
  const r = runCall(t, ['verify']);
  assert.notEqual(r.status, 2, `verify 不应被当未知命令拒（stderr: ${r.stderr}）`);
  assert.ok(!/用法: node socai-call/.test(r.stderr), '不得走用法错误分支');
  assert.match(r.stdout, /^backend\s+status\s+reason/m, 'stdout 出 renderVerifyTable 表头');
  assert.match(r.stdout, /claude\s+ok\s+probe ok/, 'fake-agent 探针 ok');
});

test('verify: 全 backend 探活成功 → exit 0；探针 fail → exit 1（连通汇总退出码）', (t) => {
  const ok = runCall(t, ['verify']);
  assert.equal(ok.status, 0, `全 ok 应 exit 0（stdout: ${ok.stdout}）`);

  const bad = runCall(t, ['verify'], { env: { MA_FAKE_EXIT: '1', MA_FAKE_FAIL_AGENT: 'all' } });
  assert.equal(bad.status, 1, '任一 probe fail → exit 1');
  assert.match(bad.stdout, /fail/, 'fail 行仍在表里（不静默）');
});

test('wave4① 抽取契约：tmp 只放 socai-call.mjs + socai-routing.mjs + review-verdict.mjs（无 socai-backends.mjs）→ verify 仍跑通', (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), 'socai-call-decoupled-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(path.join(dir, 'socai-call.mjs'), readFileSync(CALL, 'utf8'));
  writeFileSync(path.join(dir, 'socai-routing.mjs'), readFileSync(path.join(root, 'socai-routing.mjs'), 'utf8'));
  const rtDir = path.join(dir, '.claude', 'skills', 'socai', '_runtime');
  mkdirSync(rtDir, { recursive: true });
  writeFileSync(
    path.join(rtDir, 'review-verdict.mjs'),
    readFileSync(path.join(root, '.claude', 'skills', 'socai', '_runtime', 'review-verdict.mjs'), 'utf8'),
  );
  const r = spawnSync(process.execPath, [path.join(dir, 'socai-call.mjs'), 'verify'], {
    cwd: dir,
    encoding: 'utf8',
    env: {
      ...process.env,
      MA_AGENT_BIN_CLAUDE: FAKE_AGENT,
      MA_AGENT_BIN_KIMI: FAKE_AGENT,
      MA_AGENT_BIN_CODEX: FAKE_AGENT,
      MA_AGENT_BIN_CURSOR: FAKE_AGENT,
      SOCAI_RUN_SLUG: '',
    },
    timeout: 120_000,
    maxBuffer: 4 * 1024 * 1024,
  });
  assert.ok(!/ERR_MODULE_NOT_FOUND/.test(r.stderr), `无 socai-backends.mjs 的环境 socai-call 不得断链: ${r.stderr}`);
  assert.equal(r.status, 0, `verify 应 exit 0（stdout: ${r.stdout} stderr: ${r.stderr}）`);
  assert.match(r.stdout, /^backend\s+status\s+reason/m, 'routing 自足供给 renderVerifyTable');
});

test('node --check socai-call.mjs / socai-routing.mjs（接线语法完整）', () => {
  for (const f of ['socai-call.mjs', 'socai-routing.mjs']) {
    const r = spawnSync(process.execPath, ['--check', path.join(root, f)], { encoding: 'utf8' });
    assert.equal(r.status, 0, `${f} --check 红: ${r.stderr}`);
  }
});
