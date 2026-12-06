// portable-paths.test.mjs — 别人机器能跑：禁止个人路径，必须有 SOCAI_HOME / 三 host
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, chmodSync, mkdtempSync, mkdirSync, writeFileSync, existsSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.join(here, '..');

const SKILL = readFileSync(path.join(root, '.claude/skills/socai/SKILL.md'), 'utf8');
const RUNLOG = readFileSync(path.join(root, '.claude/skills/socai/_runtime/run-log.sh'), 'utf8');
const BUGMEM = readFileSync(path.join(root, '.claude/skills/socai/_runtime/bug-memory.sh'), 'utf8');
const INSTALL = readFileSync(path.join(root, 'install.sh'), 'utf8');
const README = readFileSync(path.join(root, 'README.md'), 'utf8');
const SPIKE = readFileSync(path.join(root, '.claude/skills/socai-spike/SKILL.md'), 'utf8');
const AGENTS = readFileSync(path.join(root, 'AGENTS.md'), 'utf8');

function bannedPersonalPaths(text, label) {
  const hits = [];
  if (text.includes('/Volumes/dufa-mac')) hits.push('/Volumes/dufa-mac');
  if (text.includes('$HOME/www/life') || text.includes('$HOME/www/SoCai')) hits.push('$HOME/www/…');
  if (text.includes('www/SoCai/logs')) hits.push('www/SoCai/logs');
  assert.equal(hits.join(','), '', `${label} 仍含个人路径: ${hits.join(', ')}`);
}

test('portable: 脚本/skill/readme 不含个人路径', () => {
  bannedPersonalPaths(SKILL, 'SKILL.md');
  bannedPersonalPaths(RUNLOG, 'run-log.sh');
  bannedPersonalPaths(BUGMEM, 'bug-memory.sh');
  bannedPersonalPaths(INSTALL, 'install.sh');
  bannedPersonalPaths(README, 'README.md');
  bannedPersonalPaths(SPIKE, 'socai-spike/SKILL.md');
  bannedPersonalPaths(AGENTS, 'AGENTS.md');
});

test('portable: run-log 默认 $SOCAI_HOME/logs', () => {
  assert.match(RUNLOG, /SOCAI_HOME:-\$HOME\/\.local\/share\/socai/);
  assert.match(RUNLOG, /SOCAI_LOG_ROOT:-\$SOCAI_HOME\/logs/);
});

test('portable: bug-memory 候选不含 www\/life 与 dufa-mac', () => {
  assert.equal(BUGMEM.includes('$HOME/www/life'), false);
  assert.equal(BUGMEM.includes('/Volumes/dufa-mac'), false);
  assert.match(BUGMEM, /cwd\/\.\.\/life|pwd\)\/\.\.\/life/);
});

test('portable: install.sh 支持 --host 三端 + copy fallback', () => {
  assert.match(INSTALL, /--host=cursor\|trae\|workbuddy\|all/);
  assert.match(INSTALL, /HOME\/\.agents\/skills/);
  assert.match(INSTALL, /HOME\/\.trae\/skills/);
  assert.match(INSTALL, /HOME\/\.workbuddy\/skills/);
  assert.match(INSTALL, /allowed-tools/);
  assert.match(INSTALL, /cp -R/);
});

test('portable: README 写限制（新会话 / theater / host 矩阵）', () => {
  assert.match(README, /新会话/);
  assert.match(README, /THEATER_RISK|换不了/);
  assert.match(README, /WorkBuddy/);
  assert.match(README, /Trae/);
});

// L3 lint：docs/ 全树禁个人 /Users/ 路径（别人机器点不开的 file:// 链接）。
// 不要求尾斜杠：`cd /Users/dufa` 这类裸 home 路径同样是个人机器绑定，旧式 /\/Users\/[^/]+\// 会漏。
function collectMdFiles(dir, out = []) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) collectMdFiles(full, out);
    else if (entry.name.endsWith('.md')) out.push(full);
  }
  return out;
}

function usersPathHits(text) {
  return text.match(/\/Users\/[A-Za-z0-9._-]+/g) ?? [];
}

test('portable lint 自检: 断言函数抓得到 /Users/ 路径（毒 fixture）', () => {
  assert.deepEqual(
    usersPathHits('点开 [`config.json`](file:///Users/dufa/.config/socai/config.json)'),
    ['/Users/dufa'],
    'lint 自检失败：断言函数没抓到毒 fixture，说明这个 lint 是死的'
  );
  assert.deepEqual(
    usersPathHits('cd /Users/dufa && ls'),
    ['/Users/dufa'],
    '裸 /Users/<user>（无尾斜杠）也抓——旧正则要求尾斜杠会漏'
  );
  assert.deepEqual(usersPathHits('点开 `~/.config/socai/config.json`'), [], '~ 路径是可移植写法，不该命中');
});

test('portable: docs/ 全部 .md 不含 /Users/ 个人路径', () => {
  const files = collectMdFiles(path.join(root, 'docs'));
  assert.ok(files.length > 0, 'docs/ 下扫不到任何 .md，扫描本身坏了');
  for (const f of files) {
    const hits = usersPathHits(readFileSync(f, 'utf8'));
    assert.deepEqual(hits, [], `${path.relative(root, f)} 仍含 /Users/ 个人路径: ${hits.join(', ')}`);
  }
});

test('portable: install.sh --host=cursor 在隔离 HOME 可装可验', () => {
  const home = mkdtempSync(path.join(tmpdir(), 'socai-install-'));
  mkdirSync(path.join(home, '.local', 'bin'), { recursive: true });
  const env = {
    ...process.env,
    HOME: home,
    SOCAI_HOME: path.join(home, '.local/share/socai'),
    PATH: `${path.join(home, '.local/bin')}:${process.env.PATH}`,
  };
  chmodSync(path.join(root, 'install.sh'), 0o755);
  execFileSync('sh', [path.join(root, 'install.sh'), '--host=cursor'], {
    encoding: 'utf8',
    env,
    cwd: root,
  });
  assert.ok(existsSync(path.join(home, '.agents/skills/socai/SKILL.md')));
  assert.ok(existsSync(path.join(home, '.agents/skills/socai-spike/SKILL.md')));
  assert.ok(existsSync(path.join(home, '.local/share/socai/runtime/bug-memory.sh')));
  assert.ok(existsSync(path.join(home, '.local/bin/socai-call')));
  const verify = execFileSync('sh', [path.join(root, 'install.sh'), '--verify'], {
    encoding: 'utf8',
    env,
    cwd: root,
  });
  assert.match(verify, /cursor skill socai/);
  assert.match(String(verify), /skill socai-spike/, '--verify 须覆盖 socai-spike（三 host 任一命中即可）');
  writeFileSync(path.join(home, 'ok'), '1');
});
