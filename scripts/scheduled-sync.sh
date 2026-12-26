#!/usr/bin/env bash
# 企业微信 API 与帮助中心文档定期自动同步脚本（幂等、防重入、公开安全门禁、状态落盘）
set -euo pipefail

REPO_DIR="/home/dev/Projects/Online_APIs/WxWorkAPI"
PARENT_LAST_CHECK="/home/dev/Projects/Online_APIs/_meta/last-check.json"
STATE_DIR="${HOME}/.local/state/wxworkapi-sync"
STATUS_FILE="${STATE_DIR}/status.json"
PUSH_PENDING_FILE="${STATE_DIR}/push-in-progress.json"
LOCK_FILE="${STATE_DIR}/run.lock"

mkdir -p "${STATE_DIR}"
exec 9>"${LOCK_FILE}"
if ! flock -n 9; then
  echo "[$(date -u +%Y-%m-%dT%H:%M:%SZ)] another wxworkapi-sync instance is active, skipping"
  exit 0
fi

STARTED_AT="$(date -u +%Y-%m-%dT%H:%M:%SZ)"

write_status() {
  local st="$1"
  local msg="$2"
  local changed="${3:-false}"
  local pushed="${4:-false}"
  python3 - "${STATUS_FILE}" "${st}" "${msg}" "${STARTED_AT}" "${changed}" "${pushed}" "${REPO_DIR}" <<'PY'
import datetime, json, os, subprocess, sys
from pathlib import Path

status_path, st, msg, started_at, changed_s, pushed_s, repo = sys.argv[1:8]
finished_at = datetime.datetime.now(datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
repo_p = Path(repo)

def read_json(p):
    try:
        return json.loads(p.read_text(encoding="utf-8"))
    except Exception:
        return {}

dev_rep = read_json(repo_p / "_meta" / "crawl-report.json")
help_rep = read_json(repo_p / "_meta" / "crawl-help-report.json")
try:
    head_sha = subprocess.check_output(["git", "-C", repo, "rev-parse", "HEAD"], text=True).strip()
except Exception:
    head_sha = ""

prev = read_json(Path(status_path))
last_success_at = finished_at if st == "ok" else prev.get("last_success_at")

payload = {
    "status": st,
    "summary": msg,
    "started_at": started_at,
    "finished_at": finished_at,
    "last_success_at": last_success_at,
    "changed": changed_s == "true",
    "pushed": pushed_s == "true",
    "head_sha": head_sha,
    "developer": {
        "total": dev_rep.get("total"),
        "unique_doc_ids": dev_rep.get("unique_doc_ids"),
        "stats": dev_rep.get("stats"),
    },
    "help": {
        "nav_total": help_rep.get("total"),
        "articles_total": help_rep.get("articles_total"),
        "stats": help_rep.get("stats"),
    },
}
tmp_path = status_path + ".tmp"
Path(tmp_path).write_text(json.dumps(payload, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
os.replace(tmp_path, status_path)
PY
}

cd "${REPO_DIR}"

# 1. 检查上次是否存在未决的推送状态（遵守 scheduled-tasks.md：未知外部副作用先核对状态，不盲目重放）
if [[ -f "${PUSH_PENDING_FILE}" ]]; then
  PENDING_SHA="$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1])).get("sha",""))' "${PUSH_PENDING_FILE}" 2>/dev/null || true)"
  git fetch -q origin main || true
  if [[ -n "${PENDING_SHA}" ]] && git merge-base --is-ancestor "${PENDING_SHA}" origin/main 2>/dev/null; then
    rm -f "${PUSH_PENDING_FILE}"
  else
    write_status "failed" "上次 git push (${PENDING_SHA:-unknown}) 结果未确认，等待核对后解除 push-in-progress.json" "false" "false"
    exit 1
  fi
fi

# 2. 先与远端快进对齐（若本地落后远端则快进合并）
git fetch -q origin main
if ! git merge-base --is-ancestor HEAD origin/main && ! git merge-base --is-ancestor origin/main HEAD; then
  write_status "failed" "本地 main 与 origin/main 分叉，停止自动同步等待人工核对" "false" "false"
  exit 1
fi
if ! git merge-base --is-ancestor origin/main HEAD; then
  git merge --ff-only origin/main
fi

# 3. 执行开发者中心同步（默认自建应用 + 智能机器人开发；单轮请求预算 <=45，优先新文档并滚动巡检老文档）+ 中文帮助中心同步
SYNC_SCOPE_ARGS=(--delay-ms 1500 --max-requests 45)
if [[ "${WXWORK_ALL_SCENES:-0}" == "1" ]]; then
  SYNC_SCOPE_ARGS+=(--all-scenes)
fi
if ! python3 scripts/sync_developer.py "${SYNC_SCOPE_ARGS[@]}"; then
  write_status "failed" "开发者中心文档同步失败（详见 _meta/crawl-failures.json）" "false" "false"
  exit 1
fi

if ! python3 scripts/sync_help.py --delay-ms 350; then
  write_status "failed" "帮助中心文档同步失败（详见 _meta/crawl-help-failures.json）" "false" "false"
  exit 1
fi

node scripts/gen-index.mjs
node scripts/update-readme-stats.mjs

if ! node scripts/verify.mjs; then
  write_status "failed" "离线文档验收（verify.mjs）未通过" "false" "false"
  exit 1
fi

# 4. 更新父仓库检查时间与 content-hashes.json（仅当父仓库存在时）
if [[ -f "${PARENT_LAST_CHECK}" ]]; then
  python3 - "${REPO_DIR}" "${PARENT_LAST_CHECK}" <<'PY'
import datetime, hashlib, json, re, sys
from pathlib import Path

repo_p = Path(sys.argv[1])
last_check_p = Path(sys.argv[2])
docs_dir = repo_p / "docs"
hashes = {}
for p in sorted(docs_dir.rglob("*.md")):
    if p.name.startswith("实测经验-") or p.name.startswith("_EXTRA-"):
        continue
    rel = p.relative_to(docs_dir).as_posix()
    txt = p.read_text(encoding="utf-8")
    norm = re.sub(r"^crawl_date:.*$", "", txt, flags=re.M)
    norm = re.sub(r"^last_update:.*$", "", norm, flags=re.M)
    hashes[rel] = hashlib.sha256(norm.encode("utf-8")).hexdigest()
(repo_p / "_meta" / "content-hashes.json").write_text(json.dumps(hashes, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")

st = json.loads(last_check_p.read_text(encoding="utf-8")) if last_check_p.exists() else {}
st["WxWorkAPI"] = datetime.datetime.now(datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
last_check_p.write_text(json.dumps(st, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
PY
fi

# 5. 检查文档与导航元数据是否有变更
git add -- docs/ _meta/nav-*.json _meta/crawl-help-report.json _meta/content-hashes.json README.md
if git diff --cached --quiet; then
  write_status "ok" "定期检查完成，企业微信官方文档无新增或变更" "false" "false"
  exit 0
fi

# 6. 公开仓库敏感信息硬门禁（通用私有前缀 + 本机私有规则文件，不在公开脚本中硬编码内部资产坐标）
SENSITIVE_PATTERN='(实测经验-|_EXTRA-|BEGIN [A-Z ]*PRIVATE KEY)'
EXTRA_PATTERN_FILE="${HOME}/.config/wxworkapi-sync/sensitive-pattern.regex"
if [[ -f "${EXTRA_PATTERN_FILE}" ]]; then
  EXTRA_PAT="$(tr -d '\r\n' < "${EXTRA_PATTERN_FILE}")"
  if [[ -n "${EXTRA_PAT}" ]]; then
    SENSITIVE_PATTERN="(${SENSITIVE_PATTERN}|${EXTRA_PAT})"
  fi
fi
if git diff --cached | grep -E '^\+' | grep -vE '^\+\+\+' | grep -Eq "${SENSITIVE_PATTERN}"; then
  git reset -q HEAD
  write_status "failed" "公开安全门禁拦截：暂存区包含疑似内部标识或实测经验内容，已取消提交" "true" "false"
  exit 1
fi

COMMIT_MSG="$(python3 - "${REPO_DIR}" <<'PY'
import json, sys
from pathlib import Path
rp = Path(sys.argv[1])
d = json.loads((rp / "_meta" / "crawl-report.json").read_text(encoding="utf-8"))
h = json.loads((rp / "_meta" / "crawl-help-report.json").read_text(encoding="utf-8"))
ds, hs = d.get("stats", {}), h.get("stats", {})
new_n = (ds.get("new") or 0) + (hs.get("new") or 0)
upd_n = (ds.get("updated") or 0) + (hs.get("updated") or 0)
tot = (d.get("total") or 0) + (h.get("articles_total") or 0)
print(f"docs(sync): 同步企业微信文档至 {tot} 篇（新增 {new_n} / 更新 {upd_n}）")
PY
)"

git commit -q -m "${COMMIT_MSG}"
NEW_SHA="$(git rev-parse HEAD)"

# 7. 推送前先落盘 in-progress 状态，推送成功后清除
printf '{"sha":"%s","started_at":"%s"}\n' "${NEW_SHA}" "$(date -u +%Y-%m-%dT%H:%M:%SZ)" > "${PUSH_PENDING_FILE}"
if ! git push -q origin HEAD:main; then
  write_status "failed" "已提交 ${NEW_SHA:0:7} 但推送 GitHub 失败，保留 push-in-progress.json 待核对" "true" "false"
  exit 1
fi
rm -f "${PUSH_PENDING_FILE}"

write_status "ok" "${COMMIT_MSG}（已推送 ${NEW_SHA:0:7}）" "true" "true"
