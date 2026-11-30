#!/usr/bin/env python3
"""socai-memory.py — 本地 SQLite(FTS5 trigram) 教训记忆后端。

life-kb 不可用时 bug-memory.sh 把 recall / ingest / doctor / ingest-dir 转发到这里
（STORE=sqlite）；life-kb 可用时本脚本不被调用，路由顺序 life-kb > sqlite > 显式降级。

通道契约（沿用 bug-memory.sh）：stdout 只出数据（markdown / inserted 状态 / doctor 行），
状态行与诊断一律 stderr —— stdout/stderr 零渗漏。

用法（python3 -I 调用，仅 stdlib sqlite3，python3 ≥3.9）：
  socai-memory.py ingest <file.md> [--source X]
  socai-memory.py recall <slug> <query...>
  socai-memory.py ingest-dir <dir>
  socai-memory.py doctor

DB：$SOCAI_MEMORY_DB 优先，否则 ~/.local/share/socai/memory.db。
lesson 四段：行首 症状：|症状: / 根因 / 修复 / 防回归断言（全半角冒号均可）。
"""
from __future__ import annotations

import argparse
import hashlib
import json
import os
import re
import sqlite3
import sys
from datetime import datetime, timezone

RECALL_LIMIT = 8      # FTS MATCH 命中 top-k
PARADIGM_LIMIT = 3    # 范式保底每类并入条数
SECTIONS = ("症状", "根因", "修复", "防回归断言")
SECTION_COLUMN = {"症状": "symptom", "根因": "root_cause", "修复": "fix", "防回归断言": "assertion"}

SCHEMA = """
CREATE TABLE IF NOT EXISTS lessons (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  slug TEXT UNIQUE,
  paradigm_class TEXT NOT NULL DEFAULT '',
  trigger_keywords TEXT NOT NULL DEFAULT '[]',
  symptom TEXT NOT NULL DEFAULT '',
  root_cause TEXT NOT NULL DEFAULT '',
  fix TEXT NOT NULL DEFAULT '',
  assertion TEXT NOT NULL DEFAULT '',
  source TEXT NOT NULL DEFAULT 'ai-inferred',
  content_hash TEXT NOT NULL UNIQUE,
  created_at TEXT NOT NULL
);
CREATE VIRTUAL TABLE IF NOT EXISTS lessons_fts USING fts5(
  lesson_id UNINDEXED,
  learn_text,
  keywords,
  paradigm,
  tokenize='trigram'
);
"""

FRONTMATTER_RE = re.compile(r"\A---[ \t]*\r?\n(.*?)\r?\n---[ \t]*\r?\n?", re.DOTALL)
SECTION_RE = re.compile(r"^(症状|根因|修复|防回归断言)[ \t]*[：:]", re.MULTILINE)


def eprint(*args: object) -> None:
    print(*args, file=sys.stderr)


# ---------------------------------------------------------------- 解析


def parse_frontmatter(text: str):
    """→ (frontmatter 块, 正文)；无 frontmatter → (None, 原文)。"""
    m = FRONTMATTER_RE.match(text)
    if not m:
        return None, text
    return m.group(1), text[m.end():]


def parse_scalar(block: str, key: str):
    m = re.search(r"^%s[ \t]*:[ \t]*(.*)$" % re.escape(key), block, re.MULTILINE)
    if not m:
        return None
    val = m.group(1).strip().strip('"').strip("'").strip()
    return val or None


def parse_trigger_keywords(block: str) -> list:
    """两种写法：行内 `[a, b]`（或裸逗号串）与 yaml 列表 `  - a`。"""
    m = re.search(r"^trigger_keywords[ \t]*:[ \t]*(.*)$", block, re.MULTILINE)
    inline = m.group(1).strip() if m else ""
    kws: list = []
    if inline:
        if inline.startswith("["):
            end = inline.rfind("]")
            inner = inline[1:end] if end > 0 else inline[1:]
        else:
            inner = inline
        kws = [k.strip().strip('"').strip("'") for k in inner.split(",")]
    else:
        in_list = False
        for line in block.splitlines():
            if re.match(r"^trigger_keywords[ \t]*:[ \t]*$", line):
                in_list = True
                continue
            if in_list:
                item = re.match(r"^[ \t]+-[ \t]*(.+)$", line)
                if item:
                    kws.append(item.group(1).strip().strip('"').strip("'"))
                else:
                    break  # 列表结束
    return [k for k in (k.strip() for k in kws) if k]


def parse_sections(body: str):
    """行首四段；段内容含同行冒号后文字与后续行，直到下一行首段标。"""
    found = {}
    matches = list(SECTION_RE.finditer(body))
    for i, m in enumerate(matches):
        start = m.end()
        end = matches[i + 1].start() if i + 1 < len(matches) else len(body)
        content = body[start:end].strip()
        if content:
            found[m.group(1)] = content
    missing = [s for s in SECTIONS if s not in found]
    return found, missing


def parse_lesson(text: str):
    """→ (lesson dict, 缺项列表)。缺项非空 = 不合法。"""
    block, body = parse_frontmatter(text)
    lesson = {"paradigm_class": "", "trigger_keywords": [], "sections": {}}
    if block is None:
        return lesson, ["frontmatter(paradigm_class/trigger_keywords)"]
    missing = []
    cls = parse_scalar(block, "paradigm_class")
    if not cls:
        missing.append("paradigm_class")
    lesson["paradigm_class"] = cls or ""
    lesson["trigger_keywords"] = parse_trigger_keywords(block)
    sections, miss_sec = parse_sections(body)
    missing.extend(miss_sec)
    lesson["sections"] = sections
    return lesson, missing


def normalize_section(text: str) -> str:
    return re.sub(r"\s+", " ", text).strip()


def content_hash(sections: dict) -> str:
    norm = "\n".join(normalize_section(sections[s]) for s in SECTIONS)
    return hashlib.sha256(norm.encode("utf-8")).hexdigest()


def learn_text_of(sections: dict) -> str:
    return "\n".join("%s：%s" % (s, sections[s]) for s in SECTIONS)


# ---------------------------------------------------------------- DB


def db_path() -> str:
    env = (os.environ.get("SOCAI_MEMORY_DB") or "").strip()
    if env:
        return env
    home = (os.environ.get("SOCAI_HOME") or "").strip()
    if home:
        return os.path.join(home, "memory.db")
    return os.path.join(os.path.expanduser("~"), ".local", "share", "socai", "memory.db")


def open_db(path: str = None) -> sqlite3.Connection:
    path = path or db_path()
    parent = os.path.dirname(os.path.abspath(path))
    if parent:
        os.makedirs(parent, exist_ok=True)
    conn = sqlite3.connect(path)
    conn.row_factory = sqlite3.Row
    conn.executescript(SCHEMA)
    return conn


def load_keywords(row: sqlite3.Row) -> list:
    try:
        kws = json.loads(row["trigger_keywords"] or "[]")
        return [k for k in kws if k]
    except ValueError:
        return []


def row_rank(row: sqlite3.Row) -> float:
    try:
        return float(row["rank"] or 0.0)
    except (IndexError, KeyError, TypeError, ValueError):
        return 0.0


# ---------------------------------------------------------------- 检索


def fts_tokens(query: str) -> list:
    # trigram 最小 3 字符；更短的词靠 trigger_keywords 子串命中兜底
    return [t for t in re.findall(r"\w+", query, re.UNICODE) if len(t) >= 3]


def fts_match(tokens: list) -> str:
    return " OR ".join('"%s"' % t.replace('"', '""') for t in tokens)


def fts_search(conn: sqlite3.Connection, match_str: str, limit: int, paradigm_class: str = None) -> list:
    if not match_str:
        return []
    sql = (
        "SELECT l.*, bm25(lessons_fts) AS rank FROM lessons_fts "
        "JOIN lessons l ON l.id = lessons_fts.lesson_id "
        "WHERE lessons_fts MATCH ?"
    )
    args = [match_str]
    if paradigm_class:
        sql += " AND l.paradigm_class = ?"
        args.append(paradigm_class)
    sql += " ORDER BY rank LIMIT ?"
    args.append(limit)
    try:
        return conn.execute(sql, args).fetchall()
    except sqlite3.OperationalError as exc:
        eprint("socai-memory: FTS MATCH 失败（%s），跳过该路检索" % exc)
        return []


def keyword_hits(conn: sqlite3.Connection, query_lower: str, limit: int) -> list:
    rows = conn.execute(
        "SELECT * FROM lessons ORDER BY created_at DESC, id DESC"
    ).fetchall()
    out = []
    for r in rows:
        if any(k.lower() in query_lower for k in load_keywords(r)):
            out.append(r)
            if len(out) >= limit:
                break
    return out


def paradigm_fallback(conn: sqlite3.Connection, match_str: str, query_lower: str, main_rows: list) -> list:
    """query 命中某 paradigm_class（类名出现在 query，或命中条目所属类）→ 该类 top3 并入。"""
    classes = []
    for r in conn.execute("SELECT DISTINCT paradigm_class FROM lessons WHERE paradigm_class != ''"):
        cls = r["paradigm_class"]
        if cls.lower() in query_lower and cls not in classes:
            classes.append(cls)
    for r in main_rows:
        cls = r["paradigm_class"]
        if cls and cls not in classes:
            classes.append(cls)
    seen = {r["id"] for r in main_rows}
    out = []
    for cls in classes:
        taken = 0
        # 该类 top3 并入：先取 query 相关命中（bm25），不足 3 补该类最近条目（保底与 query 无关）
        for r in fts_search(conn, match_str, PARADIGM_LIMIT, paradigm_class=cls):
            if taken >= PARADIGM_LIMIT:
                break
            if r["id"] in seen:
                continue
            seen.add(r["id"])
            out.append(r)
            taken += 1
        if taken < PARADIGM_LIMIT:
            for r in conn.execute(
                "SELECT *, 0.0 AS rank FROM lessons WHERE paradigm_class = ? "
                "ORDER BY created_at DESC, id DESC LIMIT ?",
                (cls, PARADIGM_LIMIT * 4),
            ):
                if taken >= PARADIGM_LIMIT:
                    break
                if r["id"] in seen:
                    continue
                seen.add(r["id"])
                out.append(r)
                taken += 1
    return out


def render_rows(rows: list) -> list:
    out = []
    for r in rows:
        head = "- **%s**（%s · bm25=%.3g）" % (
            r["slug"] or "（无 slug）",
            r["paradigm_class"] or "无范式",
            row_rank(r),
        )
        out.append(head)
        kws = load_keywords(r)
        if kws:
            out.append("  keywords: %s" % " ".join(kws))
        for s in SECTIONS:
            out.append("  %s：%s" % (s, (r[SECTION_COLUMN[s]] or "").strip().replace("\n", "\n  ")))
    return out


# ---------------------------------------------------------------- 命令


def insert_lesson(conn: sqlite3.Connection, lesson: dict, slug: str, source: str) -> str:
    """→ "inserted" | "duplicate"。slug 冲突且内容不同时旧条目让位（最新版本胜出）。"""
    digest = content_hash(lesson["sections"])
    existing = conn.execute("SELECT id FROM lessons WHERE content_hash = ?", (digest,)).fetchone()
    if existing:
        return "duplicate"
    old = conn.execute("SELECT id FROM lessons WHERE slug = ?", (slug,)).fetchone()
    if old:
        conn.execute("DELETE FROM lessons_fts WHERE lesson_id = ?", (old["id"],))
        conn.execute("DELETE FROM lessons WHERE id = ?", (old["id"],))
    now = datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
    cur = conn.execute(
        "INSERT INTO lessons (slug, paradigm_class, trigger_keywords, symptom, root_cause,"
        " fix, assertion, source, content_hash, created_at)"
        " VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
        (
            slug,
            lesson["paradigm_class"],
            json.dumps(lesson["trigger_keywords"], ensure_ascii=False),
            lesson["sections"]["症状"],
            lesson["sections"]["根因"],
            lesson["sections"]["修复"],
            lesson["sections"]["防回归断言"],
            source,
            digest,
            now,
        ),
    )
    conn.execute(
        "INSERT INTO lessons_fts (lesson_id, learn_text, keywords, paradigm) VALUES (?, ?, ?, ?)",
        (cur.lastrowid, learn_text_of(lesson["sections"]),
         " ".join(lesson["trigger_keywords"]), lesson["paradigm_class"]),
    )
    conn.commit()
    return "inserted"


def cmd_ingest(file_path: str, source: str) -> int:
    try:
        with open(file_path, encoding="utf-8") as f:
            text = f.read()
    except OSError as exc:
        eprint("ingest: 读取失败 %s: %s" % (file_path, exc))
        return 1
    name = os.path.basename(file_path)
    lesson, missing = parse_lesson(text)
    if missing:
        eprint("ingest: %s 缺少必需字段: %s（与 distill.prompt.md 质量闸一致）" % (name, ", ".join(missing)))
        return 1
    slug = os.path.splitext(name)[0]
    try:
        conn = open_db()
    except (sqlite3.Error, OSError) as exc:
        eprint("ingest: 记忆库不可用 %s: %s" % (db_path(), exc))
        return 1
    digest = content_hash(lesson["sections"])
    try:
        status = insert_lesson(conn, lesson, slug, source)
    except sqlite3.Error as exc:
        eprint("ingest: 写入失败: %s" % exc)
        return 1
    print("inserted=%s" % ("true" if status == "inserted" else "false"))
    if status == "inserted":
        eprint("ingest: %s slug=%s keywords=%d hash=%s…" % (name, slug, len(lesson["trigger_keywords"]), digest[:8]))
    else:
        eprint("ingest: %s 内容已存在（content_hash=%s…），跳过" % (name, digest[:8]))
    return 0


def cmd_ingest_dir(directory: str) -> int:
    if not os.path.isdir(directory):
        eprint("ingest-dir: 目录不存在: %s" % directory)
        return 1
    files = sorted(
        fn for fn in os.listdir(directory)
        if fn.endswith(".md") and os.path.isfile(os.path.join(directory, fn))
    )
    if not files:
        eprint("ingest-dir: 目录无 .md 文件: %s" % directory)
        return 1
    try:
        conn = open_db()
    except (sqlite3.Error, OSError) as exc:
        eprint("ingest-dir: 记忆库不可用 %s: %s" % (db_path(), exc))
        return 1
    inserted = duplicated = skipped = 0
    for fn in files:
        try:
            with open(os.path.join(directory, fn), encoding="utf-8") as f:
                text = f.read()
            lesson, missing = parse_lesson(text)
        except OSError as exc:
            print("%s: skipped:read_error" % fn)
            eprint("ingest-dir: %s 读取失败: %s" % (fn, exc))
            skipped += 1
            continue
        if missing:
            print("%s: skipped:missing:%s" % (fn, ",".join(missing)))
            skipped += 1
            continue
        try:
            status = insert_lesson(conn, lesson, slug=os.path.splitext(fn)[0], source="ai-inferred")
        except sqlite3.Error as exc:
            print("%s: skipped:db_error" % fn)
            eprint("ingest-dir: %s 写入失败: %s" % (fn, exc))
            skipped += 1
            continue
        if status == "inserted":
            print("%s: inserted=true" % fn)
            inserted += 1
        else:
            print("%s: inserted=false" % fn)
            duplicated += 1
    eprint(
        "ingest-dir: %s total=%d inserted=%d duplicate=%d skipped=%d"
        % (directory, len(files), inserted, duplicated, skipped)
    )
    return 0


def cmd_recall(slug: str, query_words: list) -> int:
    query = " ".join(w for w in query_words if w).strip()
    try:
        conn = open_db()
    except (sqlite3.Error, OSError) as exc:
        eprint("socai-memory: 记忆库不可用 %s: %s" % (db_path(), exc))
        conn = None

    main_rows, fallback = [], []
    if conn is not None:
        q_lower = query.lower()
        match_str = fts_match(fts_tokens(query))
        seen = set()
        for r in fts_search(conn, match_str, RECALL_LIMIT):
            seen.add(r["id"])
            main_rows.append(r)
        for r in keyword_hits(conn, q_lower, RECALL_LIMIT):
            if r["id"] not in seen:
                seen.add(r["id"])
                main_rows.append(r)
        fallback = paradigm_fallback(conn, match_str, q_lower, main_rows)

    lines = []
    if not main_rows and not fallback:
        lines.append("⚠️ bug-memory 降级: 本任务无历史教训兜底 (no-hit)")
        lines.append("")
    lines.append("## 历史教训（bug memory · sqlite FTS5 top-%d）" % RECALL_LIMIT)
    lines.append("若与本任务相关：① 遵守修复方向；② 在 smoke 复用「防回归断言」（如 `mustNotExist .picked-bad`）。")
    lines.append("")
    lines.append("_source: sqlite `%s`_" % db_path())
    lines.append("")
    if not query:
        lines.append("（无 query，跳过检索）")
    elif not main_rows:
        lines.append("（无命中）")
    else:
        lines.extend(render_rows(main_rows))
    if fallback:
        lines.append("")
        lines.append("## 范式保底检索（sqlite，绕 CJK 分词缺陷）")
        lines.extend(render_rows(fallback))
    sys.stdout.write("\n".join(lines).rstrip() + "\n")
    eprint(
        "socai-memory: recall slug=%s main=%d paradigm=%d db=%s"
        % (slug, len(main_rows), len(fallback), db_path())
    )
    return 0


def cmd_doctor() -> int:
    path = db_path()
    try:
        probe = sqlite3.connect(":memory:")
        probe.execute("CREATE VIRTUAL TABLE _probe USING fts5(x, tokenize='trigram')")
        probe.close()
    except sqlite3.Error as exc:
        print("STORE=sqlite")
        print("PATH=%s" % path)
        print("FTS5=no")
        print("ROWS=0")
        eprint("doctor: FTS5/trigram 不可用: %s" % exc)
        return 1
    try:
        conn = open_db(path)
        rows = conn.execute("SELECT COUNT(*) FROM lessons").fetchone()[0]
        conn.close()
    except (sqlite3.Error, OSError) as exc:
        print("STORE=sqlite")
        print("PATH=%s" % path)
        print("FTS5=yes")
        print("ROWS=0")
        eprint("doctor: DB 不可写/不可创建: %s" % exc)
        return 1
    print("STORE=sqlite")
    print("PATH=%s" % path)
    print("FTS5=yes")
    print("ROWS=%d" % rows)
    return 0


def main(argv: list) -> int:
    p = argparse.ArgumentParser(
        prog="socai-memory.py",
        description="本地 SQLite(FTS5 trigram) 教训记忆后端（life-kb 不可用时的 socai bug-memory）",
    )
    sub = p.add_subparsers(dest="cmd", required=True)
    i = sub.add_parser("ingest", help="灌一条四元组 lesson 文件")
    i.add_argument("file")
    i.add_argument("--source", default="ai-inferred")
    r = sub.add_parser("recall", help="检索并输出 markdown 到 stdout")
    r.add_argument("slug")
    r.add_argument("query", nargs="*")
    d = sub.add_parser("ingest-dir", help="批量灌一个目录下的 .md")
    d.add_argument("directory")
    sub.add_parser("doctor", help="STORE/PATH/FTS5/ROWS 自检")
    args = p.parse_args(argv)

    if args.cmd == "ingest":
        return cmd_ingest(args.file, args.source)
    if args.cmd == "recall":
        return cmd_recall(args.slug, args.query)
    if args.cmd == "ingest-dir":
        return cmd_ingest_dir(args.directory)
    return cmd_doctor()


if __name__ == "__main__":
    raise SystemExit(main(sys.argv[1:]))
