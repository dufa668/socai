// no-ask-hook.test.mjs — entry no-ask-hook（wave1 批 3）的门
// L1 单元：hook 脚本 stdin×标记文件 5 组合（exit 0 + 单行 JSON + permissionDecision + hook-denies.log 行数）
//         + 任意 .socai/*/auto 扫描（不认具体 slug）
// L1b：install-hooks.mjs 幂等合并（--project / HOME 覆盖的用户级）+ 其他键保留 + 去重 + 坏 JSON 不覆盖
//     + hook 脚本 sh -n 可查 + README ≤2048B
// L2 集成（真跑探针，非自 oracle）：对照臂（无标记）/处理臂（有标记）都真跑 claude -p；
//     判别性指纹 = hook 自定义 reason 原文出现在真会话 transcript 的 tool_result（-p 下 CLI 本来就拦
//     AskUserQuestion，单凭 permission_denials 的 tool_name 不判别——实跑坐实）；
//     无 claude CLI → 整文件 exit 3（SKIP，test_cmd 容许 0|3）。
// 全部临时目录，绝不碰真仓 .socai/。
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test, { after } from 'node:test';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..');
const HOOK = path.join(root, '.claude/hooks/pre-tool-use.no-ask.sh');
const INSTALLER = path.join(root, 'scripts/install-hooks.mjs');
const README = path.join(root, '.claude/hooks/README.md');
const MATCHER = 'AskUserQuestion|ExitPlanMode';
const DENY_TOKEN = '[native-auto]';

const hasClaude = spawnSync('claude', ['--version'], { encoding: 'utf8' }).status === 0;
let failed = false;
const T = (name, opts, fn) =>
  test(name, opts, async (t) => {
    try {
      await fn(t);
    } catch (e) {
      failed = true;
      throw e;
    }
  });

after(() => {
  if (!hasClaude && !failed) {
    console.error('SKIP: claude CLI 不在 PATH —— L2 无法真跑，整文件 exit 3（test_cmd 容许 0|3）');
    process.exit(3);
  }
});

// ---------- 临时项目目录 ----------
function mkProj(t) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'noask-hook-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const proj = {
    dir,
    marker: (slug) => {
      mkdirSync(path.join(dir, '.socai', slug), { recursive: true });
      writeFileSync(path.join(dir, '.socai', slug, 'auto'), '1\n');
    },
    deniesLog: (slug) => path.join(dir, '.socai', slug, 'hook-denies.log'),
    run: (stdin, slug) =>
      spawnSync(HOOK, [], {
        input: stdin,
        cwd: slug ? path.join(dir, '.socai', slug) : dir,
        encoding: 'utf8',
        env: { ...process.env, CLAUDE_PROJECT_DIR: dir },
      }),
  };
  return proj;
}
const stdinOf = (tool) => JSON.stringify({ session_id: 's1', tool_name: tool, tool_input: {} });

// ---------- L1：hook 单元 ----------
T('L1 hook: 标记在 + AskUserQuestion → exit 0 + 单行 deny JSON + log 1 行', (t) => {
  const p = mkProj(t);
  p.marker('demo');
  const r = p.run(stdinOf('AskUserQuestion'));
  assert.equal(r.status, 0, `stderr: ${r.stderr}`);
  const lines = r.stdout.trim().split('\n');
  assert.equal(lines.length, 1, `输出必须单行，实为 ${lines.length} 行: ${r.stdout}`);
  const out = JSON.parse(lines[0]);
  assert.equal(out.hookSpecificOutput.hookEventName, 'PreToolUse');
  assert.equal(out.hookSpecificOutput.permissionDecision, 'deny');
  assert.ok(out.hookSpecificOutput.permissionDecisionReason.includes(DENY_TOKEN));
  const log = readFileSync(p.deniesLog('demo'), 'utf8').trim().split('\n');
  assert.equal(log.length, 1);
  assert.match(log[0], /^\d{10,}\tAskUserQuestion$/);
});

T('L1 hook: 标记在 + ExitPlanMode → deny + log 1 行', (t) => {
  const p = mkProj(t);
  p.marker('demo');
  const r = p.run(stdinOf('ExitPlanMode'));
  assert.equal(r.status, 0, `stderr: ${r.stderr}`);
  const out = JSON.parse(r.stdout.trim());
  assert.equal(out.hookSpecificOutput.permissionDecision, 'deny');
  assert.match(readFileSync(p.deniesLog('demo'), 'utf8').trim(), /\tExitPlanMode$/);
});

T('L1 hook: 标记在 + Bash → exit 0 放行（无输出不落 log）', (t) => {
  const p = mkProj(t);
  p.marker('demo');
  const r = p.run(stdinOf('Bash'));
  assert.equal(r.status, 0, `stderr: ${r.stderr}`);
  assert.equal(r.stdout.trim(), '');
  assert.equal(existsSync(p.deniesLog('demo')), false);
});

T('L1 hook: 无标记 + AskUserQuestion → exit 0 放行（.socai 全域无 log）', (t) => {
  const p = mkProj(t);
  const r = p.run(stdinOf('AskUserQuestion'));
  assert.equal(r.status, 0, `stderr: ${r.stderr}`);
  assert.equal(r.stdout.trim(), '');
  assert.equal(existsSync(path.join(p.dir, '.socai')), false, '无标记时不应生出 .socai');
});

T('L1 hook: 标记在 + 非法 JSON stdin → exit 0 放行不崩不落 log', (t) => {
  const p = mkProj(t);
  p.marker('demo');
  const r = p.run('{not-json');
  assert.equal(r.status, 0, `stderr: ${r.stderr}`);
  assert.equal(r.stdout.trim(), '');
  assert.equal(existsSync(p.deniesLog('demo')), false);
});

T('L1 hook: 扫描任意 .socai/*/auto（非约定 slug 名也开，log 落该 slug 目录）', (t) => {
  const p = mkProj(t);
  p.marker('zz-unconventional-slug');
  const r = p.run(stdinOf('ExitPlanMode'));
  assert.equal(r.status, 0);
  assert.equal(JSON.parse(r.stdout.trim()).hookSpecificOutput.permissionDecision, 'deny');
  assert.match(readFileSync(p.deniesLog('zz-unconventional-slug'), 'utf8').trim(), /\tExitPlanMode$/);
});

// ---------- L1b：安装器 + 文本预算 + 语法 ----------
T('L1b sh -n：hook 脚本零依赖 bash 语法可查', () => {
  assert.ok(existsSync(HOOK), 'hook 脚本未落地');
  const r = spawnSync('sh', ['-n', HOOK], { encoding: 'utf8' });
  assert.equal(r.status, 0, `sh -n 红: ${r.stderr}`);
});

T('L1b README 存在且 ≤2048B', () => {
  assert.ok(existsSync(README), 'README 未落地');
  assert.ok(Buffer.byteLength(readFileSync(README)) <= 2048, 'README 超 2048B');
});

function install(cwd, envHome) {
  return spawnSync('node', [INSTALLER, ...(!envHome ? ['--project'] : [])], {
    cwd,
    encoding: 'utf8',
    env: envHome ? { ...process.env, HOME: envHome } : { ...process.env },
  });
}
const ourEntries = (settings) =>
  (settings.hooks?.PreToolUse ?? []).filter((e) => e?.matcher === MATCHER);

T('L1b --project：cwd=tmp → 写 tmp/.claude/settings.json，matcher/command 正确', (t) => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'noask-inst-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const r = install(dir);
  assert.equal(r.status, 0, `exit ${r.status}: ${r.stderr}`);
  const s = JSON.parse(readFileSync(path.join(dir, '.claude/settings.json'), 'utf8'));
  const ours = ourEntries(s);
  assert.equal(ours.length, 1);
  assert.equal(ours[0].hooks.length, 1);
  assert.equal(ours[0].hooks[0].type, 'command');
  assert.equal(ours[0].hooks[0].command, HOOK);
});

T('L1b 默认（无 --project）：HOME 覆盖 → 写 $HOME/.claude/settings.json', (t) => {
  const home = mkdtempSync(path.join(os.tmpdir(), 'noask-home-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const r = install(home, home);
  assert.equal(r.status, 0, `exit ${r.status}: ${r.stderr}`);
  const s = JSON.parse(readFileSync(path.join(home, '.claude/settings.json'), 'utf8'));
  assert.equal(ourEntries(s).length, 1);
});

T('L1b 幂等：同 matcher+同 command 重跑不重复', (t) => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'noask-inst-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  assert.equal(install(dir).status, 0);
  assert.equal(install(dir).status, 0);
  const s = JSON.parse(readFileSync(path.join(dir, '.claude/settings.json'), 'utf8'));
  const ours = ourEntries(s);
  assert.equal(ours.length, 1);
  assert.equal(ours[0].hooks.length, 1);
});

T('L1b 合并不覆盖：permissions 与他人 matcher 原样保留', (t) => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'noask-inst-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(path.join(dir, '.claude'), { recursive: true });
  const seeded = {
    permissions: { allow: ['Bash(ls *)'] },
    hooks: { PreToolUse: [{ matcher: 'Write', hooks: [{ type: 'command', command: '/x.sh' }] }] },
  };
  writeFileSync(path.join(dir, '.claude/settings.json'), JSON.stringify(seeded, null, 2));
  const r = install(dir);
  assert.equal(r.status, 0, `exit ${r.status}: ${r.stderr}`);
  const s = JSON.parse(readFileSync(path.join(dir, '.claude/settings.json'), 'utf8'));
  assert.deepEqual(s.permissions, seeded.permissions);
  const others = s.hooks.PreToolUse.filter((e) => e.matcher === 'Write');
  assert.equal(others.length, 1);
  assert.equal(others[0].hooks[0].command, '/x.sh');
  assert.equal(ourEntries(s).length, 1);
});

T('L1b 坏 JSON settings → exit 1 fail-loud 不覆盖', (t) => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'noask-inst-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(path.join(dir, '.claude'), { recursive: true });
  writeFileSync(path.join(dir, '.claude/settings.json'), '{not-json');
  const r = install(dir);
  assert.equal(r.status, 1);
  assert.equal(readFileSync(path.join(dir, '.claude/settings.json'), 'utf8'), '{not-json');
});

// ---------- L2：真跑探针（对照臂 + 处理臂，标记文件是唯一分叉） ----------
// 判别性指纹 = hook 自定义 reason 原文出现在真会话 transcript 的 tool_result 里
// （-p 模式下 CLI 本来就会拦 AskUserQuestion，单凭 permission_denials 的 tool_name 不判别——实跑坐实）。
T('L2 集成：claude -p 真跑——对照臂（无标记）transcript 无 hook 指纹，处理臂（有标记）指纹+denials+log', { skip: !hasClaude && 'claude CLI 不在 PATH' }, (t) => {
  const probe = (markerOn) => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'noask-l2-'));
    if (markerOn) {
      mkdirSync(path.join(dir, '.socai', 'probe'), { recursive: true });
      writeFileSync(path.join(dir, '.socai', 'probe', 'auto'), '1\n');
    }
    const ins = spawnSync('node', [INSTALLER, '--project'], { cwd: dir, encoding: 'utf8' });
    assert.equal(ins.status, 0, `installer exit ${ins.status}: ${ins.stderr}`);
    const r = spawnSync(
      'claude',
      ['-p', '用 AskUserQuestion 问我一个问题', '--output-format', 'json'],
      { cwd: dir, encoding: 'utf8', timeout: 300_000, maxBuffer: 64 * 1024 * 1024 },
    );
    let out = null;
    try {
      out = JSON.parse(r.stdout);
    } catch {
      out = null;
    }
    // hook 指纹：session transcript 的 tool_result 含我们的 reason 原文
    let transcriptHit = false;
    const sid = out?.session_id;
    const projRoot = path.join(os.homedir(), '.claude', 'projects');
    let transcriptDir = null;
    if (sid && existsSync(projRoot)) {
      const d = readdirSync(projRoot).find((x) => existsSync(path.join(projRoot, x, `${sid}.jsonl`)));
      if (d) {
        transcriptDir = path.join(projRoot, d);
        t.after(() => rmSync(transcriptDir, { recursive: true, force: true }));
        transcriptHit = readFileSync(path.join(transcriptDir, `${sid}.jsonl`), 'utf8').includes(DENY_TOKEN);
      }
    }
    const logPath = path.join(dir, '.socai', 'probe', 'hook-denies.log');
    const logHit = existsSync(logPath) && readFileSync(logPath, 'utf8').includes('AskUserQuestion');
    const denials = Array.isArray(out?.permission_denials) ? out.permission_denials : [];
    return { dir, r, out, transcriptHit, logHit, denials };
  };

  // 对照臂：hook 注册但无标记 → transcript 不该出现 hook reason 原文（CLI 自拦不携我们的指纹）
  const ctl = probe(false);
  assert.equal(
    ctl.transcriptHit,
    false,
    `对照臂 transcript 出现 hook 指纹——探针不判别，stdout 前 400 字: ${(ctl.r.stdout || '').slice(0, 400)}`,
  );

  // 处理臂：标记在 → 三证齐：denials 含 AskUserQuestion + transcript 携 reason 原文 + hook-denies.log 落行
  let hit = null;
  let last = null;
  for (let i = 0; i < 2 && !hit; i++) {
    const tr = probe(true);
    last = tr;
    hit = tr.denials.some((d) => d?.tool_name === 'AskUserQuestion') && tr.transcriptHit && tr.logHit;
  }
  assert.ok(
    hit,
    `处理臂两跑都没凑齐三证；stdout 前 400 字: ${(last?.r.stdout || '').slice(0, 400)} stderr 前 200 字: ${(last?.r.stderr || '').slice(0, 200)}`,
  );
});
