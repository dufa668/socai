#!/usr/bin/env bash
# Mechanical high-risk diff detection for socai orchestrator.
#
# Two stages, first hit wins:
#   ① path rules — `git diff --name-only <base>..<head>` matched against
#     high-risk-paths.txt globs (project-local file wins over the bundled one).
#   ② keywords  — grep `git diff <base>..<head>` content with patterns from
#     high-risk-keywords.txt (project-local file wins over the bundled one).
#
# Every hit prints a `rule=` line first (always, no flag needed — jsonl 命中率记账用):
#   rule=path:<glob> file=<changed-path>
#   rule=kw:<word>
# Keyword stage may match several keywords in one diff; rule= reports the longest
# (most specific) one, ties broken by file order.
#
# glob → ERE conversion for high-risk-paths.txt (portable ERE, case-sensitive):
#   `**/dir/**`   → `(^|/)dir/`            (dir 段按字面转义，可多段：`**/.github/workflows/**`)
#   `**/*.ext`    → `(^|/)[^/]*\.ext$`
#   `**/name*`    → `(^|/)name[^/]*$`
#   段内其余 `*` 同理 → `[^/]*`（如 `**/*token*` → `(^|/)[^/]*token[^/]*$`）
#   不含 `**` 的 glob → 按字面全路径匹配 `^escaped$`
#
# Usage: is-high-risk.sh <base> <head> [--explain]
#   --explain 只是语义显式，无行为差异（rule= 行默认就打）。
# Exit 0 = high risk (rule= line + match detail on stdout)
# Exit 1 = not high risk (no rule hit, incl. same-ref empty diff)
# Exit 2 = usage / infra error（缺参、非 git 仓、规则文件缺失——调用方只把 1 当低风险）
set -euo pipefail

_usage="usage: is-high-risk.sh <base> <head> [--explain]"

BASE=""
HEAD=""
for _arg in "$@"; do
  case "$_arg" in
    --explain) ;;  # accepted; rule= lines print regardless
    *)
      if [[ -z "$BASE" ]]; then
        BASE="$_arg"
      elif [[ -z "$HEAD" ]]; then
        HEAD="$_arg"
      else
        echo "is-high-risk: unexpected argument: $_arg" >&2
        echo "$_usage" >&2
        exit 2
      fi
      ;;
  esac
done
if [[ -z "$BASE" || -z "$HEAD" ]]; then
  echo "is-high-risk: $_usage" >&2
  exit 2
fi

_script_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

if ! git rev-parse --show-toplevel >/dev/null 2>&1; then
  echo "is-high-risk: not a git repository (run inside the target repo)" >&2
  exit 2
fi
_root="$(git rev-parse --show-toplevel)"

# Project-local rule files take priority (per-project override in .claude/skills/socai/_runtime/).
_local_keywords="$_root/.claude/skills/socai/_runtime/high-risk-keywords.txt"
_keywords="$_script_dir/high-risk-keywords.txt"
if [[ -f "$_local_keywords" ]]; then
  _keywords="$_local_keywords"
fi
if [[ ! -f "$_keywords" ]]; then
  echo "is-high-risk: keywords file not found: $_keywords" >&2
  exit 2
fi

_local_paths="$_root/.claude/skills/socai/_runtime/high-risk-paths.txt"
_paths_file="$_script_dir/high-risk-paths.txt"
if [[ -f "$_local_paths" ]]; then
  _paths_file="$_local_paths"
fi
if [[ ! -f "$_paths_file" ]]; then
  echo "is-high-risk: paths file not found: $_paths_file" >&2
  exit 2
fi

# Build extended-regex alternation from non-comment, non-empty lines.
# Each line may already use | as alternation; every alternative is escaped, and
# pure-word alternatives (sse, sql, auth, ...) get portable ERE word boundaries so
# substrings like PASSED no longer false-positive. Patterns containing non-word
# chars (tauri::, foo+bar) stay literal substring matches.
escape_ere() {
  printf '%s' "$1" | sed -e 's/[][\\.*^$()+?{}|]/\\&/g'
}

wrap_keyword() {
  local _raw="$1"
  if printf '%s' "$_raw" | grep -qE '^[A-Za-z0-9_]+$'; then
    printf '(^|[^A-Za-z0-9_])(%s)([^A-Za-z0-9_]|$)' "$(escape_ere "$_raw")"
  else
    escape_ere "$_raw"
  fi
}

# Convert one path glob (one line of high-risk-paths.txt) to an ERE.
# Rules documented in the header comment; must stay bash 3.2 compatible.
glob_to_ere() {
  local _glob="$1" _body _ere
  if [[ "$_glob" == '**/'* ]]; then
    _body="${_glob#\*\*/}"
    if [[ "$_body" == *'/**' ]]; then
      # `**/dir/**` → `(^|/)dir/`
      _ere="(^|/)$(escape_ere "${_body%/\*\*}")/"
    else
      # escape non-`*` metachars first, then map remaining `*` → `[^/]*`
      _ere="(^|/)$(printf '%s' "$_body" \
        | sed -e 's/[][\\.^$()+?{}|]/\\&/g' -e 's/\*/[^\/]*/g')\$"
    fi
  else
    # no leading `**/` → literal full-path match
    _ere="^$(escape_ere "$_glob")\$"
  fi
  printf '%s' "$_ere"
}

# Stage ① — path rules on changed file names.
_path_globs=()
_path_eres=()
while IFS= read -r _line || [[ -n "$_line" ]]; do
  _line="${_line%%#*}"
  _line="$(printf '%s' "$_line" | sed 's/^[[:space:]]*//;s/[[:space:]]*$//')"
  [[ -z "$_line" ]] && continue
  _path_globs[${#_path_globs[@]}]="$_line"
  _path_eres[${#_path_eres[@]}]="$(glob_to_ere "$_line")"
done < "$_paths_file"
if [[ ${#_path_globs[@]} -eq 0 ]]; then
  echo "is-high-risk: empty path rule set in $_paths_file" >&2
  exit 2
fi

_files="$(git diff --name-only "$BASE..$HEAD" 2>/dev/null || true)"
if [[ -n "$_files" ]]; then
  for _i in "${!_path_eres[@]}"; do
    _hit="$(printf '%s\n' "$_files" | grep -Em1 "${_path_eres[$_i]}" || true)"
    if [[ -n "$_hit" ]]; then
      echo "rule=path:${_path_globs[$_i]} file=$_hit"
      exit 0
    fi
  done
fi

# Stage ② — keyword grep over diff content (word boundaries per wrap_keyword).
_pattern=""
_pattern_res=()
_pattern_words=()
while IFS= read -r _line || [[ -n "$_line" ]]; do
  _line="${_line%%#*}"
  _line="$(echo "$_line" | sed 's/^[[:space:]]*//;s/[[:space:]]*$//')"
  [[ -z "$_line" ]] && continue
  IFS='|' read -ra _parts <<< "$_line"
  for _part in "${_parts[@]}"; do
    _part="$(echo "$_part" | sed 's/^[[:space:]]*//;s/[[:space:]]*$//')"
    [[ -z "$_part" ]] && continue
    _wrapped="$(wrap_keyword "$_part")"
    if [[ -n "$_pattern" ]]; then
      _pattern="${_pattern}|${_wrapped}"
    else
      _pattern="$_wrapped"
    fi
    _pattern_res[${#_pattern_res[@]}]="$_wrapped"
    _pattern_words[${#_pattern_words[@]}]="$_part"
  done
done < "$_keywords"

if [[ -z "$_pattern" ]]; then
  echo "is-high-risk: empty keyword set in $_keywords" >&2
  exit 2
fi

_diff="$(git diff "$BASE..$HEAD" 2>/dev/null || true)"
if [[ -z "$_diff" ]]; then
  echo "is-high-risk: empty diff ($BASE..$HEAD)" >&2
  exit 1
fi

_matches="$(printf '%s\n' "$_diff" | grep -iE "$_pattern" || true)"
if [[ -n "$_matches" ]]; then
  _rule_word=""
  for _i in "${!_pattern_res[@]}"; do
    if printf '%s\n' "$_matches" | grep -qiE "${_pattern_res[$_i]}"; then
      _word="${_pattern_words[$_i]}"
      if [[ -z "$_rule_word" || ${#_word} -gt ${#_rule_word} ]]; then
        _rule_word="$_word"
      fi
    fi
  done
  if [[ -n "$_rule_word" ]]; then
    echo "rule=kw:$_rule_word"
  fi
  printf '%s\n' "$_matches"
  exit 0
fi

exit 1
