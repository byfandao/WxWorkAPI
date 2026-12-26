#!/usr/bin/env python3
"""企业微信帮助中心（18 大分类）纯 HTTP 中文导航提取与文档同步引擎。

特点：
1. 无需 Chrome / Playwright CDP，纯 HTTP 解析 SSR DOM 与 `window.settings`。
2. 强制携带 `Cookie: ww_lang=zh_CN` 与 `Accept-Language: zh-CN`，并强校验 `languageType == "zh"`，
   彻底杜绝海外代理出口将 `_meta/nav-help.json` 与 `docs/帮助中心/` 污染为英文目录。
3. 自动完成 Pass 1（一级/二级导航）与 Pass 2（列表页子文章发现与抓取），忽略空行差异做哈希比对，
   并清理已下线的孤儿帮助文档。
"""
import argparse
import datetime
import hashlib
import json
import os
import re
import sys
import time
import urllib.request
from pathlib import Path

from bs4 import BeautifulSoup, NavigableString, Tag

ROOT = Path(__file__).resolve().parent.parent
HELP_DOCS_DIR = ROOT / "docs" / "帮助中心"
META_DIR = ROOT / "_meta"
TMP_DIR = ROOT / ".tmp"
BASE = "https://open.work.weixin.qq.com"
DEFAULT_PROXY = os.environ.get("HTTPS_PROXY") or os.environ.get("HTTP_PROXY") or "http://127.0.0.1:18575"
UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"


def safe_name(name: str) -> str:
    cleaned = re.sub(r'[<>:"/\\|?*]', "_", name)
    return re.sub(r"\s+", " ", cleaned).strip()


def content_hash(text: str) -> str:
    normalized = re.sub(r"^crawl_date:.*$", "", text, flags=re.M)
    normalized = re.sub(r"^last_update:.*$", "", normalized, flags=re.M)
    normalized = re.sub(r"^breadcrumbs:.*$", "", normalized, flags=re.M)
    lines = [ln for ln in normalized.splitlines() if ln.strip() != ""]
    return hashlib.sha256("\n".join(lines).encode("utf-8")).hexdigest()


def build_opener(proxy_url: str):
    if proxy_url:
        return urllib.request.build_opener(urllib.request.ProxyHandler({"http": proxy_url, "https": proxy_url}))
    return urllib.request.build_opener()


def fetch_html(opener, path_or_url: str, delay_sec: float) -> str:
    url = path_or_url if path_or_url.startswith("http") else f"{BASE}{path_or_url}"
    headers = {
        "User-Agent": UA,
        "Accept-Language": "zh-CN,zh;q=0.9",
        "Cookie": "ww_lang=zh_CN",
    }
    last_err = "unknown"
    for attempt in range(5):
        if attempt > 0:
            if "429" in last_err:
                print(f"    ⏳ 帮助中心触发 429 限速，冷却 65s 重试 (attempt {attempt}/4)...", flush=True)
                time.sleep(65.0)
            else:
                time.sleep(max(delay_sec * 2, 3.0 * attempt))
        try:
            req = urllib.request.Request(url, headers=headers)
            with opener.open(req, timeout=30) as resp:
                html = resp.read().decode("utf-8", errors="replace")
            if "<title>验证码" in html:
                raise RuntimeError("captcha_triggered")
            return html
        except Exception as exc:
            last_err = str(exc)
            if "captcha_triggered" in last_err:
                break
    raise RuntimeError(last_err)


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
    if "markdown-toc" in (node.get("class") or []):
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
        abs_href = href if href.startswith("http") else (f"https:{href}" if href.startswith("//") else f"{BASE}{href}")
        return f"[{children_md()}]({abs_href})"
    if tag == "img":
        src = (node.get("src") or node.get("data-src") or "").strip()
        return f"![]({src})" if src else ""
    if tag in ("ul", "ol"):
        return f"\n{children_md()}\n"
    if tag == "li":
        return f"- {children_md().strip()}\n"
    if tag == "table":
        return f"\n{table_md(node)}\n"
    if tag == "blockquote":
        quoted = children_md().strip().replace("\n", "\n> ")
        return f"\n> {quoted}\n"
    if tag == "hr":
        return "\n---\n"
    return children_md()


def extract_help_nav(opener, delay_sec: float) -> list[dict]:
    html = fetch_html(opener, "/help2/pc/14506", delay_sec)
    marker = "window.settings ="
    idx = html.find(marker)
    if idx < 0:
        raise RuntimeError("帮助中心首页未找到 window.settings")
    settings, _ = json.JSONDecoder().raw_decode(html[idx + len(marker):].strip())
    if settings.get("languageType") != "zh":
        raise RuntimeError(f"帮助中心语言不是中文 (languageType={settings.get('languageType')})，拒绝污染导航")

    soup = BeautifulSoup(html, "lxml")
    ul = soup.select_one("ul.tree_list_container")
    if not ul:
        raise RuntimeError("帮助中心首页未找到 ul.tree_list_container")

    tasks = []
    seen_ids = set()
    for li in ul.find_all("li", recursive=False):
        a = li.select_one('a[href*="/help2/pc/"]')
        if not a:
            continue
        cat_name = a.get_text(strip=True)
        m_cat = re.search(r"/(\d+)(?:\?|$)", a.get("href", ""))
        cat_id = m_cat.group(1) if m_cat else ""
        if not cat_id:
            continue
        seen_ids.add(cat_id)
        sub_ul = li.select_one("ul.sub_tree")
        sub_links = sub_ul.select('a[href*="/help2/pc/"]') if sub_ul else []
        if not sub_links:
            tasks.append({"category": cat_name, "dir": "", "file": cat_name, "url": f"/help2/pc/{cat_id}", "id": cat_id})
            continue
        for sa in sub_links:
            m_sub = re.search(r"/(\d+)(?:\?|$)", sa.get("href", ""))
            sub_id = m_sub.group(1) if m_sub else ""
            sub_name = sa.get_text(strip=True)
            if not sub_id or sub_id in seen_ids:
                continue
            seen_ids.add(sub_id)
            tasks.append({"category": cat_name, "dir": "", "file": sub_name, "url": f"/help2/pc/{sub_id}", "id": sub_id})

    if any(re.fullmatch(r"[A-Za-z0-9 &/-]+", t["category"]) for t in tasks):
        raise RuntimeError("检测到英文一级分类名，拒绝覆盖 _meta/nav-help.json")
    META_DIR.mkdir(parents=True, exist_ok=True)
    (META_DIR / "nav-help.json").write_text(json.dumps(tasks, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    return tasks


def parse_help_page(html: str, self_id: str) -> dict:
    soup = BeautifulSoup(html, "lxml")
    title_el = soup.select_one(".que_content_title")
    title = title_el.get_text(strip=True) if title_el else ""
    breadcrumbs = [el.get_text(strip=True) for el in soup.select('.que_bread a, .que_bread span, [class*="breadcrumb"] a') if el.get_text(strip=True)]
    content_el = soup.select_one("#js_doc_content")
    body_md = re.sub(r"\n{3,}", "\n\n", to_md(content_el)).strip() if content_el else ""
    if body_md:
        return {"kind": "article", "title": title, "breadcrumbs": breadcrumbs, "body_md": body_md}

    box = soup.select_one(".apiShow_cnt_article") or soup.select_one(".right_item") or soup.select_one(".right_container")
    discovered = []
    seen = set()
    if box:
        for a in box.select('a[href*="/help2/pc/"]'):
            m = re.search(r"/(\d+)(?:\?|$)", a.get("href", ""))
            aid = m.group(1) if m else ""
            name = a.get_text(strip=True)
            if aid and name and aid != self_id and aid not in seen:
                seen.add(aid)
                discovered.append({"id": aid, "name": name})
    if discovered:
        return {"kind": "listing", "discovered": discovered}
    return {"kind": "empty"}


def task_out_path(task: dict) -> Path:
    parts = [HELP_DOCS_DIR, safe_name(task["category"])]
    if task.get("dir"):
        parts.extend(safe_name(s) for s in task["dir"].split("/") if s)
    return Path(*parts) / (safe_name(task["file"]) + ".md")


def write_help_doc(task: dict, parsed: dict, today: str, force: bool) -> tuple[str, str]:
    out_path = task_out_path(task)
    raw_title = parsed["title"] or task["file"]
    esc_title = raw_title.replace('"', '\\"')
    url = f"{BASE}{task['url']}"
    md = f'---\ntitle: "{esc_title}"\nsource: "{url}"\ncrawl_date: "{today}"\n'
    if parsed.get("breadcrumbs"):
        bc = " > ".join(parsed["breadcrumbs"]).replace('"', '\\"')
        md += f'breadcrumbs: "{bc}"\n'
    md += f"---\n\n# {raw_title}\n\n{parsed['body_md']}\n"

    if out_path.exists():
        if not force and content_hash(md) == content_hash(out_path.read_text(encoding="utf-8")):
            return "unchanged", out_path.relative_to(HELP_DOCS_DIR).as_posix()
        status = "updated"
    else:
        status = "new"
    out_path.parent.mkdir(parents=True, exist_ok=True)
    out_path.write_text(md, encoding="utf-8")
    return status, out_path.relative_to(HELP_DOCS_DIR).as_posix()


def prune_help_orphans(written_rels: set[str]) -> list[str]:
    removed = []
    if not HELP_DOCS_DIR.exists():
        return removed
    for p in sorted(HELP_DOCS_DIR.rglob("*.md")):
        rel = p.relative_to(HELP_DOCS_DIR).as_posix()
        fname = p.name
        if fname.startswith("实测经验-") or fname.startswith("_EXTRA-"):
            continue
        if rel not in written_rels:
            p.unlink()
            removed.append(rel)
    for d in sorted(HELP_DOCS_DIR.rglob("*"), reverse=True):
        if d.is_dir() and not any(d.iterdir()):
            d.rmdir()
    return removed


def main() -> int:
    ap = argparse.ArgumentParser(description="企业微信帮助中心纯 HTTP 中文同步")
    ap.add_argument("--extract-nav-only", action="store_true")
    ap.add_argument("--category", default="")
    ap.add_argument("--delay-ms", type=int, default=250)
    ap.add_argument("--force", action="store_true")
    ap.add_argument("--no-cache", action="store_true")
    ap.add_argument("--no-prune", action="store_true")
    args = ap.parse_args()

    delay_sec = max(0.0, args.delay_ms / 1000.0)
    opener = build_opener(DEFAULT_PROXY)
    nav_tasks = extract_help_nav(opener, delay_sec)
    print(f"✓ 帮助中心中文导航提取完成：共 {len(nav_tasks)} 个一级/二级条目", flush=True)
    if args.extract_nav_only:
        return 0

    tasks = [t for t in nav_tasks if t["category"] == args.category] if args.category else nav_tasks
    today = datetime.datetime.now(datetime.timezone.utc).strftime("%Y-%m-%d")
    TMP_DIR.mkdir(parents=True, exist_ok=True)
    cache_file = TMP_DIR / f"help-doc-cache-{today}.json"
    cache: dict[str, dict] = {}
    if not args.no_cache and cache_file.exists():
        try:
            cache = json.loads(cache_file.read_text(encoding="utf-8"))
        except Exception:
            cache = {}

    stats = {"new": 0, "updated": 0, "unchanged": 0, "skip": 0, "fail": 0, "listing": 0, "captcha": 0}
    cat_stats: dict[str, dict] = {}
    failures = []
    written_rels: set[str] = set()

    def process_queue(queue: list[dict], pass_name: str) -> list[dict]:
        extra = []
        seen_ids = {t["id"] for t in nav_tasks}
        consecutive_fails = 0
        for i, task in enumerate(queue, 1):
            cat = task["category"]
            cat_stats.setdefault(cat, {"total": 0, "new": 0, "updated": 0, "unchanged": 0, "skip": 0, "fail": 0, "listing": 0})
            cat_stats[cat]["total"] += 1
            tid = str(task["id"])
            parsed = cache.get(tid)
            if not parsed:
                try:
                    html = fetch_html(opener, task["url"], delay_sec)
                    parsed = parse_help_page(html, tid)
                    if parsed["kind"] != "empty":
                        cache[tid] = parsed
                    consecutive_fails = 0
                except Exception as exc:
                    err_s = str(exc)
                    st_key = "captcha" if "captcha_triggered" in err_s else "fail"
                    stats[st_key] += 1
                    cat_stats[cat]["fail"] += 1
                    failures.append({**task, "error": err_s})
                    consecutive_fails += 1
                    print(f"  ❌ [{pass_name} {i}/{len(queue)}] {task['file']} 失败: {err_s}", file=sys.stderr, flush=True)
                    if consecutive_fails >= 5 or st_key == "captcha":
                        raise RuntimeError("帮助中心连续失败或触发验证码熔断")
                    continue
                if delay_sec > 0:
                    time.sleep(delay_sec)
                if i % 40 == 0:
                    cache_file.write_text(json.dumps(cache, ensure_ascii=False), encoding="utf-8")
                    print(f"  [{pass_name} {i}/{len(queue)}] 进度正常...", flush=True)

            if parsed["kind"] == "article":
                st, rel = write_help_doc(task, parsed, today, args.force)
                written_rels.add(rel)
                stats[st] += 1
                cat_stats[cat][st] += 1
            elif parsed["kind"] == "listing":
                stats["listing"] += 1
                cat_stats[cat]["listing"] += 1
                for art in parsed["discovered"]:
                    if art["id"] not in seen_ids:
                        seen_ids.add(art["id"])
                        extra.append({
                            "category": task["category"],
                            "dir": task["file"],
                            "file": art["name"],
                            "url": f"/help2/pc/{art['id']}",
                            "id": art["id"],
                        })
            else:
                # 极个别空占位条目记为 skip 不阻断整批，若是正文缺失且无子链接则单独记录
                stats["skip"] += 1
                cat_stats[cat]["skip"] += 1
        return extra

    try:
        extra_tasks = process_queue(tasks, "Pass1")
        if extra_tasks:
            print(f"=== Pass 2: 抓取列表页发现的 {len(extra_tasks)} 篇帮助文章 ===", flush=True)
            process_queue(extra_tasks, "Pass2")
    finally:
        cache_file.write_text(json.dumps(cache, ensure_ascii=False), encoding="utf-8")

    if failures:
        (META_DIR / "crawl-help-failures.json").write_text(json.dumps(failures, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
        print(f"❌ 帮助中心同步存在 {len(failures)} 篇失败", file=sys.stderr, flush=True)
        return 1

    if (META_DIR / "crawl-help-failures.json").exists():
        (META_DIR / "crawl-help-failures.json").unlink()

    removed = []
    if not args.category and not args.no_prune:
        removed = prune_help_orphans(written_rels)
        if removed:
            print(f"🧹 已清理帮助中心 {len(removed)} 篇旧路径/下线孤儿文档", flush=True)

    report = {
        "date": datetime.datetime.now(datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
        "total": len(tasks),
        "articles_total": len(written_rels),
        "pruned_orphans": len(removed),
        "stats": stats,
        "proxy": {"enabled": bool(DEFAULT_PROXY), "url": DEFAULT_PROXY},
        "categories": cat_stats,
    }
    (META_DIR / "crawl-help-report.json").write_text(json.dumps(report, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    print(
        f"✅ 帮助中心同步完成: nav={len(tasks)}, articles={len(written_rels)}, "
        f"new={stats['new']}, updated={stats['updated']}, unchanged={stats['unchanged']}, pruned={len(removed)}",
        flush=True,
    )
    return 0


if __name__ == "__main__":
    sys.exit(main())
