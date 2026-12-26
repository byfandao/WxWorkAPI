#!/usr/bin/env python3
"""企业微信开发者中心全场景（5 大开发场景）纯 HTTP 导航提取与文档同步引擎。

特点：
1. 无需 Chrome / Playwright CDP，直接解析官方 SSR `window.settings.categories` 全站树
   （企业自建应用开发、智能机器人开发、第三方应用开发、服务商代开发、智能硬件开发，及未来新增场景）。
2. 按底层 `doc_id` 全局去重调用 `POST /docFetch/fetchCnt`，一次请求复用分发到多场景目录，
   请求量较逐路径抓取减少约 50%，并保持既有根目录结构 100% 向后兼容。
3. 强制 `zh-CN` 语言头与 Cookie，忽略空行差异做内容哈希比对（未变更不改写 `crawl_date`），
   自动清理官方已下线/改名的孤儿 `.md`（严格保留本地 `实测经验-*.md` 与 `_EXTRA-*.md`）。
"""
import argparse
import datetime
import hashlib
import json
import os
import re
import subprocess
import sys
import time
import urllib.parse
import urllib.request
from pathlib import Path

from bs4 import BeautifulSoup, NavigableString, Tag

ROOT = Path(__file__).resolve().parent.parent
DOCS_DIR = ROOT / "docs"
META_DIR = ROOT / "_meta"
TMP_DIR = ROOT / ".tmp"
BASE = "https://developer.work.weixin.qq.com"
DEFAULT_PROXY = os.environ.get("HTTPS_PROXY") or os.environ.get("HTTP_PROXY") or "http://127.0.0.1:18575"
UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"
PIPE_PS1 = ROOT / "scripts" / "clash-pipe.ps1"
GROUPS = ["HK-Nodes", "SG-Nodes", "US-Nodes", "JP-Nodes", "TW-Nodes", "Europe-Nodes", "Global-Fallback"]
TZ_CN = datetime.timezone(datetime.timedelta(hours=8))


def safe_name(name: str) -> str:
    cleaned = re.sub(r'[<>:"/\\|?*]', "_", name)
    return re.sub(r"\s+", " ", cleaned).strip()


def is_protected_doc(rel_posix: str) -> bool:
    fname = rel_posix.rsplit("/", 1)[-1]
    return (
        rel_posix == "INDEX.md"
        or rel_posix.startswith("帮助中心/")
        or fname.startswith("实测经验-")
        or fname.startswith("_EXTRA-")
    )


def content_hash(text: str) -> str:
    normalized = re.sub(r"^crawl_date:.*$", "", text, flags=re.M)
    normalized = re.sub(r"^last_update:.*$", "", normalized, flags=re.M)
    lines = [ln for ln in normalized.splitlines() if ln.strip() != ""]
    return hashlib.sha256("\n".join(lines).encode("utf-8")).hexdigest()


def build_opener(proxy_url: str):
    if proxy_url:
        return urllib.request.build_opener(urllib.request.ProxyHandler({"http": proxy_url, "https": proxy_url}))
    return urllib.request.build_opener()


def table_md(table: Tag) -> str:
    rows = table.find_all("tr")
    if not rows:
        return ""
    out = []
    for idx, row in enumerate(rows):
        cells = row.find_all(["th", "td"])
        vals = [c.get_text().strip().replace("\n", " ").replace("|", "\\|") for c in cells]
        out.append("| " + " | ".join(vals) + " |")
        if idx == 0:
            out.append("| " + " | ".join(["---"] * len(cells)) + " |")
    return "\n".join(out)


def to_md(node) -> str:
    if isinstance(node, NavigableString):
        return str(node)
    if not isinstance(node, Tag):
        return ""
    tag = node.name.lower()
    if tag in ("dir", "script", "style", "noscript"):
        return ""
    children_md = lambda: "".join(to_md(c) for c in node.children)
    if tag in ("h1", "h2", "h3", "h4", "h5", "h6"):
        return f"\n{'#' * int(tag[1])} {children_md()}\n"
    if tag == "p":
        return f"\n{children_md()}\n"
    if tag == "br":
        return "\n"
    if tag in ("strong", "b"):
        return f"**{children_md()}**"
    if tag in ("em", "i"):
        return f"*{children_md()}*"
    if tag == "code":
        if isinstance(node.parent, Tag) and node.parent.name == "pre":
            return node.get_text()
        return f"`{children_md()}`"
    if tag == "pre":
        code_el = node.find("code")
        lang = ""
        for cls in (code_el.get("class", []) if code_el else []):
            m = re.match(r"language-(\w+)", cls)
            if m:
                lang = m.group(1)
                break
        txt = (code_el.get_text() if code_el else node.get_text()).strip()
        return f"\n```{lang}\n{txt}\n```\n"
    if tag == "a":
        href = (node.get("href") or "").strip()
        if not href or href.startswith("#") or href.startswith("javascript:"):
            return children_md()
        return f"[{children_md()}]({href})"
    if tag == "img":
        return f"![{node.get('alt') or ''}]({node.get('src') or ''})"
    if tag in ("ul", "ol"):
        return f"\n{children_md()}\n"
    if tag == "li":
        return f"- {children_md().strip()}\n"
    if tag == "table":
        return f"\n{table_md(node)}\n"
    if tag == "blockquote":
        return f"\n> {children_md().strip()}\n"
    return children_md()


def fetch_all_categories(opener) -> list[dict]:
    req = urllib.request.Request(
        f"{BASE}/document/path/90664",
        headers={"User-Agent": UA, "Accept-Language": "zh-CN,zh;q=0.9", "Cookie": "ww_lang=zh_CN"},
    )
    with opener.open(req, timeout=35) as resp:
        html = resp.read().decode("utf-8", errors="replace")
    marker = "window.settings ="
    idx = html.find(marker)
    if idx < 0:
        raise RuntimeError("开发者中心首页未找到 window.settings 数据（可能触发了风控拦截）")
    settings, _ = json.JSONDecoder().raw_decode(html[idx + len(marker):].strip())
    cats = settings.get("categories") or []
    if len(cats) < 1000:
        raise RuntimeError(f"window.settings.categories 数量异常: {len(cats)}")
    return cats


def walk_tab_nodes(by_parent: dict, cid: int, dir_parts: tuple[str, ...] = ()) -> list[dict]:
    items = []
    for ch in by_parent.get(cid, []):
        title = (ch.get("title") or "").strip()
        ch_cid = ch["category_id"]
        sub = by_parent.get(ch_cid, [])
        if ch.get("type") == 1 and ch.get("doc_id", 0) > 0:
            items.append({
                "dir": "/".join(dir_parts),
                "file": title,
                "url": f"/document/path/{ch_cid}",
                "category_id": ch_cid,
                "doc_id": ch["doc_id"],
            })
        if sub:
            items.extend(walk_tab_nodes(by_parent, ch_cid, dir_parts + (title,)))
    return items


def build_navigation(cats: list[dict]) -> list[dict]:
    by_parent: dict[int, list[dict]] = {}
    for c in cats:
        if c.get("status") == 2:
            by_parent.setdefault(c.get("parent_id", -1), []).append(c)
    for children in by_parent.values():
        children.sort(key=lambda x: x.get("order_id", 0))

    tasks = []
    for root in by_parent.get(0, []):
        scene = (root.get("title") or "").strip()
        for tab in by_parent.get(root["category_id"], []):
            ttitle = (tab.get("title") or "").strip()
            tcid = tab["category_id"]
            if tab.get("type") == 1 and tab.get("doc_id", 0) > 0 and not by_parent.get(tcid):
                raw_items = [{"dir": "", "file": ttitle, "url": f"/document/path/{tcid}", "category_id": tcid, "doc_id": tab["doc_id"]}]
            else:
                raw_items = walk_tab_nodes(by_parent, tcid, ())
            for it in raw_items:
                if scene == "企业自建应用开发":
                    category, rel_dir = ttitle, it["dir"]
                elif scene == "智能机器人开发":
                    category = "智能机器人开发"
                    rel_dir = it["dir"] if ttitle == "AI 能力" else (f"{ttitle}/{it['dir']}" if it["dir"] else ttitle)
                else:
                    category = scene
                    rel_dir = f"{ttitle}/{it['dir']}" if it["dir"] else ttitle
                tasks.append({**it, "scene": scene, "tab": ttitle, "category": category, "dir": rel_dir})

    seen_paths: dict[str, int] = {}
    for t in tasks:
        base_rel = task_rel_path(t)
        if base_rel in seen_paths and seen_paths[base_rel] != t["category_id"]:
            t["file"] = f"{t['file']}_{t['category_id']}"
        seen_paths[task_rel_path(t)] = t["category_id"]
    return tasks


def task_rel_path(task: dict) -> str:
    segs = [safe_name(task["category"])]
    if task.get("dir"):
        segs.extend(safe_name(s) for s in task["dir"].split("/") if s)
    segs.append(safe_name(task["file"]) + ".md")
    return "/".join(segs)


def write_nav_files(tasks: list[dict]) -> None:
    META_DIR.mkdir(parents=True, exist_ok=True)
    strip_item = lambda t: {"dir": t["dir"], "file": t["file"], "url": t["url"], "doc_id": t["doc_id"]}
    server = [strip_item(t) for t in tasks if t["scene"] == "企业自建应用开发" and t["category"] == "服务端API"]
    client = [strip_item(t) for t in tasks if t["scene"] == "企业自建应用开发" and t["category"] == "客户端API"]
    other: dict[str, list[dict]] = {}
    for t in tasks:
        if t["scene"] == "企业自建应用开发" and t["category"] not in ("服务端API", "客户端API"):
            other.setdefault(t["category"], []).append(strip_item(t))

    robot = [strip_item(t) for t in tasks if t["category"] == "智能机器人开发"]
    thirdparty = [strip_item(t) for t in tasks if t["category"] == "第三方应用开发"]
    customized = [strip_item(t) for t in tasks if t["category"] == "服务商代开发"]
    hardware = [strip_item(t) for t in tasks if t["category"] == "智能硬件开发"]

    (META_DIR / "nav-server.json").write_text(json.dumps(server, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    (META_DIR / "nav-client.json").write_text(json.dumps(client, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    (META_DIR / "nav-other.json").write_text(json.dumps(other, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    (META_DIR / "nav-robot.json").write_text(json.dumps(robot, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    for extra_fn, extra_list in [
        ("nav-thirdparty.json", thirdparty),
        ("nav-customized.json", customized),
        ("nav-hardware.json", hardware),
    ]:
        p = META_DIR / extra_fn
        if extra_list:
            p.write_text(json.dumps(extra_list, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
        elif p.exists():
            p.unlink()
    (META_DIR / "nav-all-developer.json").write_text(json.dumps(tasks, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")


def maybe_rotate_proxy(group_idx: int) -> None:
    if not PIPE_PS1.exists():
        return
    target = GROUPS[group_idx % len(GROUPS)]
    body = json.dumps({"name": target})
    try:
        subprocess.run(
            ["powershell.exe", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass",
             "-File", str(PIPE_PS1), "-Path", "/proxies/WxWork-Auto", "-Method", "PUT", "-Body", body],
            stdin=subprocess.DEVNULL, capture_output=True, timeout=6,
        )
    except Exception:
        pass


def fetch_doc_by_id(opener, doc_id: int, delay_sec: float) -> dict:
    payload = urllib.parse.urlencode({"doc_id": doc_id}).encode("utf-8")
    headers = {
        "Content-Type": "application/x-www-form-urlencoded",
        "X-Requested-With": "XMLHttpRequest",
        "Referer": f"{BASE}/document/path/90664",
        "Origin": BASE,
        "Accept-Language": "zh-CN,zh;q=0.9",
        "Cookie": "ww_lang=zh_CN",
        "User-Agent": UA,
    }
    last_err = "unknown"
    for attempt in range(5):
        if attempt > 0:
            if "429" in last_err:
                wait_s = 65.0
                print(f"    ⏳ 触发 429 速率限制，冷却 {wait_s:.0f}s 等待窗口重置 (attempt {attempt}/4)...", flush=True)
                time.sleep(wait_s)
            else:
                time.sleep(max(delay_sec * 2, 3.0 * attempt))
        try:
            req = urllib.request.Request(f"{BASE}/docFetch/fetchCnt", data=payload, headers=headers, method="POST")
            with opener.open(req, timeout=25) as resp:
                raw = resp.read().decode("utf-8", errors="replace")
            if "<title>验证码" in raw or ("TCaptcha" in raw and not raw.lstrip().startswith("{")) or '"errCode":500003' in raw or "人机验证" in raw:
                raise RuntimeError("captcha_triggered: 500003 人机验证")
            obj = json.loads(raw)
            data = obj.get("data")
            if not isinstance(data, dict):
                raise RuntimeError(f"invalid_response: {raw[:160]}")
            html_body = data.get("content_html_v2") or data.get("content_html") or ""
            if not html_body.strip() and not (data.get("content_md") or "").strip():
                raise RuntimeError("empty_doc_content")
            soup = BeautifulSoup(f'<div class="ep-doc-area-cherry">{html_body}</div>', "lxml")
            cherry = soup.select_one(".ep-doc-area-cherry")
            body_md = to_md(cherry) if cherry and html_body.strip() else (data.get("content_md") or "")
            body_md = re.sub(r"\n{3,}", "\n\n", body_md).strip()
            ts = int(data.get("time") or 0)
            last_upd = datetime.datetime.fromtimestamp(ts, TZ_CN).strftime("%Y/%m/%d") if ts > 0 else ""
            return {"title": (data.get("title") or "").strip(), "last_update": last_upd, "body_md": body_md}
        except Exception as exc:
            last_err = str(exc)
            if "captcha_triggered" in last_err:
                break
    raise RuntimeError(last_err)


def apply_doc_to_task(task: dict, doc_data: dict, crawl_date: str, force: bool) -> str:
    rel = task_rel_path(task)
    out_path = DOCS_DIR / rel
    title = (doc_data["title"] or task["file"]).replace('"', '\\"')
    raw_title = doc_data["title"] or task["file"]
    url = f"{BASE}{task['url']}"
    md = (
        f'---\ntitle: "{title}"\nsource: "{url}"\n'
        f'last_update: "{doc_data["last_update"]}"\ncrawl_date: "{crawl_date}"\n---\n\n'
        f'# {raw_title}\n\n{doc_data["body_md"]}\n'
    )
    if out_path.exists():
        if not force and content_hash(md) == content_hash(out_path.read_text(encoding="utf-8")):
            return "unchanged"
        status = "updated"
    else:
        status = "new"
    out_path.parent.mkdir(parents=True, exist_ok=True)
    out_path.write_text(md, encoding="utf-8")
    return status


def prune_orphan_docs(expected_rels: set[str]) -> list[str]:
    removed = []
    if not DOCS_DIR.exists():
        return removed
    for p in sorted(DOCS_DIR.rglob("*.md")):
        rel = p.relative_to(DOCS_DIR).as_posix()
        if is_protected_doc(rel):
            continue
        if rel not in expected_rels:
            p.unlink()
            removed.append(rel)
    for d in sorted(DOCS_DIR.rglob("*"), reverse=True):
        if d.is_dir() and not any(d.iterdir()):
            d.rmdir()
    return removed


def main() -> int:
    ap = argparse.ArgumentParser(description="企业微信开发者中心全场景纯 HTTP 同步")
    ap.add_argument("--extract-nav-only", action="store_true")
    ap.add_argument("--category", default="")
    ap.add_argument("--core-only", action="store_true", help="兼容保留参数（默认即仅同步企业自建应用开发 + 智能机器人开发）")
    ap.add_argument("--all-scenes", action="store_true", help="扩展同步全部 5 大开发场景（含第三方应用/服务商代开发/智能硬件）")
    ap.add_argument("--max-requests", type=int, default=45, help="单轮最大网络请求预算（0=不限；默认 45 以避开单 IP ~130 次人机验证线）")
    ap.add_argument("--delay-ms", type=int, default=1300)
    ap.add_argument("--rotate-every", type=int, default=int(os.environ.get("ROTATE_EVERY", "0")))
    ap.add_argument("--force", action="store_true")
    ap.add_argument("--no-cache", action="store_true")
    ap.add_argument("--no-prune", action="store_true")
    args = ap.parse_args()

    opener = build_opener(DEFAULT_PROXY)
    cats = fetch_all_categories(opener)
    all_tasks = build_navigation(cats)
    if not args.all_scenes:
        all_tasks = [t for t in all_tasks if t["scene"] in ("企业自建应用开发", "智能机器人开发")]
    write_nav_files(all_tasks)
    print(f"✓ 导航提取完成：共 {len(all_tasks)} 篇开发者文档（唯一 doc_id={len({t['doc_id'] for t in all_tasks})}）", flush=True)
    if args.extract_nav_only:
        return 0

    tasks = [t for t in all_tasks if t["category"] == args.category] if args.category else all_tasks

    # 按优先级排列唯一 doc_id：① 本地缺失的新文档最优先；② 近期更新日志热点模块优先；③ 本地最早 crawl_date 的老文档次之
    recent_hot_kw = ("文件内容存档", "截屏", "录屏", "获客", "原生文件", "上传文档", "open_userid", "智能机器人", "知识集", "通用模型", "待办")
    did_priority: dict[int, tuple[int, str]] = {}
    for t in tasks:
        did = t["doc_id"]
        p = DOCS_DIR / task_rel_path(t)
        if not p.exists():
            prio = (0, "")
        else:
            try:
                head = p.read_text(encoding="utf-8")[:400]
                m = re.search(r'^crawl_date:\s*"([^"]*)"', head, re.M)
                cdate = m.group(1) if m else ""
            except Exception:
                cdate = ""
            is_hot = any(k in t["file"] or k in t.get("dir", "") for k in recent_hot_kw)
            prio = (1 if is_hot and cdate < "2026-11-01" else 2, cdate)
        if did not in did_priority or prio < did_priority[did]:
            did_priority[did] = prio
    unique_dids = sorted(did_priority.keys(), key=lambda d: did_priority[d])
    today = datetime.datetime.now(datetime.timezone.utc).strftime("%Y-%m-%d")
    TMP_DIR.mkdir(parents=True, exist_ok=True)
    cache_file = TMP_DIR / f"dev-doc-cache-{today}.json"
    cache: dict[str, dict] = {}
    if not args.no_cache and cache_file.exists():
        try:
            cache = json.loads(cache_file.read_text(encoding="utf-8"))
        except Exception:
            cache = {}

    delay_sec = max(0.0, args.delay_ms / 1000.0)
    consecutive_fails = 0
    doc_errors: dict[int, str] = {}
    fetched_net = 0

    for idx, did in enumerate(unique_dids, 1):
        key = str(did)
        if key in cache:
            continue
        if args.max_requests > 0 and fetched_net >= args.max_requests:
            print(f"  ⏸ 已达本轮请求预算上限 (--max-requests={args.max_requests})，其余老文档留待下轮滚动巡检", flush=True)
            break
        if args.rotate_every > 0 and fetched_net % args.rotate_every == 0:
            maybe_rotate_proxy(fetched_net // args.rotate_every)
        fetched_net += 1
        try:
            cache[key] = fetch_doc_by_id(opener, did, delay_sec)
            consecutive_fails = 0
            if fetched_net % 25 == 0 or idx == len(unique_dids):
                cache_file.write_text(json.dumps(cache, ensure_ascii=False), encoding="utf-8")
                print(f"  [fetchCnt {idx}/{len(unique_dids)}] 已拉取 doc_id={did} ({cache[key]['title']})", flush=True)
        except Exception as exc:
            doc_errors[did] = str(exc)
            consecutive_fails += 1
            print(f"  ❌ [fetchCnt {idx}/{len(unique_dids)}] doc_id={did} 失败: {exc}", file=sys.stderr, flush=True)
            if consecutive_fails >= 5 or "captcha_triggered" in str(exc):
                print("⚠️ 连续失败或触发风控验证码，立即熔断停止", file=sys.stderr, flush=True)
                break
        if delay_sec > 0:
            time.sleep(delay_sec)

    cache_file.write_text(json.dumps(cache, ensure_ascii=False), encoding="utf-8")

    stats = {"new": 0, "updated": 0, "unchanged": 0, "fail": 0}
    cat_stats: dict[str, dict] = {}
    failures = []
    for t in tasks:
        cat = t["category"]
        cat_stats.setdefault(cat, {"total": 0, "new": 0, "updated": 0, "unchanged": 0, "skip": 0, "fail": 0})
        cat_stats[cat]["total"] += 1
        doc_data = cache.get(str(t["doc_id"]))
        if not doc_data:
            out_file = DOCS_DIR / task_rel_path(t)
            if args.max_requests > 0 and out_file.exists() and t["doc_id"] not in doc_errors:
                cat_stats[cat]["skip"] += 1
                stats["skip"] = stats.get("skip", 0) + 1
                continue
            stats["fail"] += 1
            cat_stats[cat]["fail"] += 1
            failures.append({**t, "error": doc_errors.get(t["doc_id"], "not_fetched")})
            continue
        st = apply_doc_to_task(t, doc_data, today, args.force)
        stats[st] += 1
        cat_stats[cat][st] += 1

    if failures:
        (META_DIR / "crawl-failures.json").write_text(json.dumps(failures, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
        print(f"❌ 同步未完成：{len(failures)} 篇失败，详见 _meta/crawl-failures.json", file=sys.stderr, flush=True)
        return 1

    if (META_DIR / "crawl-failures.json").exists():
        (META_DIR / "crawl-failures.json").unlink()

    removed = []
    if not args.category and not args.no_prune:
        expected_rels = {task_rel_path(t) for t in all_tasks}
        removed = prune_orphan_docs(expected_rels)
        if removed:
            print(f"🧹 已清理 {len(removed)} 篇官方下线/旧路径孤儿文档", flush=True)

    report = {
        "date": datetime.datetime.now(datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
        "total": len(tasks),
        "unique_doc_ids": len(unique_dids),
        "pruned_orphans": len(removed),
        "stats": stats,
        "proxy": {"enabled": bool(DEFAULT_PROXY), "url": DEFAULT_PROXY},
        "categories": cat_stats,
    }
    (META_DIR / "crawl-report.json").write_text(json.dumps(report, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    print(
        f"✅ 开发者文档同步完成: total={len(tasks)}, new={stats['new']}, "
        f"updated={stats['updated']}, unchanged={stats['unchanged']}, pruned={len(removed)}",
        flush=True,
    )
    return 0


if __name__ == "__main__":
    sys.exit(main())
