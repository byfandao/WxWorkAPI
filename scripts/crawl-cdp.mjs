#!/usr/bin/env node
/**
 * 企业微信文档爬取 — CDP 模式
 *
 * 连接到已运行的 Chrome 浏览器（带你真实的 cookie 和 profile），
 * 绕过验证码检测。
 *
 * 用法:
 *   1. 关闭所有 Chrome 窗口
 *   2. 运行: node scripts/crawl-cdp.mjs --start-chrome
 *      （会启动带调试端口的 Chrome，你手动访问企微文档过一次验证码）
 *   3. 验证码通过后，按 Enter 开始爬取
 *
 * 或者手动启动 Chrome:
 *   chrome.exe --remote-debugging-port=9222
 *   然后运行: node scripts/crawl-cdp.mjs
 *
 * 参数:
 *   --start-chrome    自动启动 Chrome（会用你的默认 profile）
 *   --category <name> 只爬指定分类
 *   --concurrency N   并发数（默认 1，建议不超过 2）
 *   --force           强制重写所有文件
 *   --quick           文件存在则跳过
 */
import { chromium } from 'playwright';
import { writeFileSync, readFileSync, mkdirSync, existsSync } from 'fs';
import { createHash } from 'crypto';
import { dirname, join } from 'path';
import { execSync, spawn } from 'child_process';
import { createInterface } from 'readline';

const DOCS_DIR = join(import.meta.dirname, '..', 'docs', '开发者中心');
const META_DIR = join(import.meta.dirname, '..', '_meta');
const BASE = 'https://developer.work.weixin.qq.com';
const CDP_PORT = 9222;
const CDP_URL = `http://127.0.0.1:${CDP_PORT}`;
const CHROME_PATH = 'C:/Program Files/Google/Chrome/Application/chrome.exe';

const CONCURRENCY = parseInt(process.argv.find((_, i, a) => a[i-1] === '--concurrency') || '1');
const CATEGORY_FILTER = process.argv.find((_, i, a) => a[i-1] === '--category') || '';
const FORCE_WRITE = process.argv.includes('--force');
const QUICK_SKIP = process.argv.includes('--quick');
const START_CHROME = process.argv.includes('--start-chrome');
const DELAY_MS = 2500; // 每页间隔 2.5s，模拟人类浏览速度
const MAX_RETRIES = 2;
const CONSECUTIVE_FAIL_LIMIT = 5;

// ─── 工具函数 ───────────────────────────────────────────────

function contentHash(text) {
  const normalized = text
    .replace(/^crawl_date:.*$/m, '')
    .replace(/^last_update:.*$/m, '');
  return createHash('sha256').update(normalized).digest('hex');
}

function randomDelay(min, max) {
  return new Promise(r => setTimeout(r, min + Math.random() * (max - min)));
}

function askUser(question) {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  return new Promise(resolve => {
    rl.question(question, answer => { rl.close(); resolve(answer); });
  });
}

// ─── Chrome 启动 ────────────────────────────────────────────

async function startChrome() {
  // 先检查 CDP 端口是否已经在监听（Chrome 已带调试端口运行）
  try {
    const resp = await fetch(`${CDP_URL}/json/version`);
    if (resp.ok) {
      console.log('✅ Chrome CDP 端口已就绪（复用已有实例）');
      return true;
    }
  } catch {}

  // 检查 Chrome 是否已在运行（不带调试端口）
  let chromeRunning = false;
  try {
    const out = execSync('tasklist /FI "IMAGENAME eq chrome.exe" /NH', { encoding: 'utf-8', timeout: 5000 });
    chromeRunning = out.includes('chrome.exe');
  } catch {}

  if (chromeRunning) {
    console.log('⚠️  Chrome 已在运行但没有调试端口。');
    console.log('   两个选择：');
    console.log('   A) 关闭所有 Chrome 窗口，然后按 Enter（脚本会重新启动 Chrome）');
    console.log('   B) 手动在地址栏输入 chrome://version 查看是否有 --remote-debugging-port\n');
    await askUser('关闭 Chrome 后按 Enter...');

    // 等 Chrome 进程退出
    for (let i = 0; i < 10; i++) {
      await new Promise(r => setTimeout(r, 1000));
      try {
        const out = execSync('tasklist /FI "IMAGENAME eq chrome.exe" /NH', { encoding: 'utf-8', timeout: 5000 });
        if (!out.includes('chrome.exe')) break;
      } catch { break; }
      if (i === 9) {
        console.log('   Chrome 进程仍在运行，尝试强制启动...');
      }
    }
  }

  console.log('🚀 启动 Chrome (调试端口 9222)...\n');

  // 用独立的 user-data-dir 避免和已有 Chrome 冲突
  // 但仍然基于默认 profile 的 cookie（通过 --profile-directory）
  const crawlerProfile = join(import.meta.dirname, '..', '_proxy', 'chrome-profile');
  mkdirSync(crawlerProfile, { recursive: true });

  const child = spawn(CHROME_PATH, [
    `--remote-debugging-port=${CDP_PORT}`,
    `--user-data-dir=${crawlerProfile}`,
    '--no-first-run',
    '--no-default-browser-check',
    `${BASE}/document/path/90193`,
  ], {
    detached: true,
    stdio: 'ignore',
  });
  child.unref();

  // 等待 Chrome 启动
  for (let i = 0; i < 20; i++) {
    await new Promise(r => setTimeout(r, 1000));
    try {
      const resp = await fetch(`${CDP_URL}/json/version`);
      if (resp.ok) {
        console.log('✅ Chrome 已启动，调试端口就绪');
        return true;
      }
    } catch {}
  }
  console.error('❌ Chrome 启动超时。请手动运行：');
  console.error(`   "${CHROME_PATH}" --remote-debugging-port=${CDP_PORT}`);
  console.error('   然后重新运行本脚本（不带 --start-chrome）');
  return false;
}

// ─── 页面内容提取 ───────────────────────────────────────────

function extractPageContent() {
  const titleEl = document.querySelector('.ep-doc-area-title');
  const title = titleEl ? titleEl.textContent.trim() : '';
  const dateEl = document.querySelector('.ep-doc-area-subtitle');
  const lastUpdate = dateEl ? dateEl.textContent.trim().replace('最后更新：', '') : '';
  const contentEl = document.querySelector('.ep-doc-area-cherry');
  if (!contentEl) return { title, lastUpdate, content: '' };

  function toMd(node) {
    if (node.nodeType === 3) return node.textContent;
    if (node.nodeType !== 1) return '';
    const tag = node.tagName.toLowerCase();
    const ch = () => Array.from(node.childNodes).map(c => toMd(c)).join('');
    switch (tag) {
      case 'h1': return '\n# ' + ch() + '\n';
      case 'h2': return '\n## ' + ch() + '\n';
      case 'h3': return '\n### ' + ch() + '\n';
      case 'h4': return '\n#### ' + ch() + '\n';
      case 'h5': return '\n##### ' + ch() + '\n';
      case 'p': return '\n' + ch() + '\n';
      case 'br': return '\n';
      case 'strong': case 'b': return '**' + ch() + '**';
      case 'em': case 'i': return '*' + ch() + '*';
      case 'code': {
        if (node.parentElement && node.parentElement.tagName === 'PRE') return node.textContent;
        return '`' + ch() + '`';
      }
      case 'pre': {
        const c = node.querySelector('code');
        const lang = c?.className?.match(/language-(\w+)/)?.[1] || '';
        const t = c ? c.textContent : node.textContent;
        return '\n```' + lang + '\n' + t.trim() + '\n```\n';
      }
      case 'a': {
        const href = node.getAttribute('href') || '';
        if (href.startsWith('#') || href.startsWith('javascript:')) return ch();
        return '[' + ch() + '](' + href + ')';
      }
      case 'img': return '![' + (node.getAttribute('alt')||'') + '](' + (node.getAttribute('src')||'') + ')';
      case 'ul': case 'ol': return '\n' + ch() + '\n';
      case 'li': return '- ' + ch().trim() + '\n';
      case 'table': return '\n' + tableMd(node) + '\n';
      case 'blockquote': return '\n> ' + ch().trim() + '\n';
      case 'dir': return '';
      default: return ch();
    }
  }
  function tableMd(table) {
    const rows = Array.from(table.querySelectorAll('tr'));
    if (!rows.length) return '';
    const r = [];
    rows.forEach((row, i) => {
      const cells = Array.from(row.querySelectorAll('th, td'));
      const line = '| ' + cells.map(c =>
        c.textContent.trim().replace(/\n/g, ' ').replace(/\|/g, '\\|')
      ).join(' | ') + ' |';
      r.push(line);
      if (i === 0) r.push('| ' + cells.map(() => '---').join(' | ') + ' |');
    });
    return r.join('\n');
  }
  return { title, lastUpdate, content: toMd(contentEl) };
}

// ─── 导航数据 ───────────────────────────────────────────────

function loadNavData() {
  const allTasks = [];
  const serverNav = JSON.parse(readFileSync(join(META_DIR, 'nav-server.json'), 'utf-8'));
  for (const item of serverNav) {
    allTasks.push({ category: '服务端API', dir: item.dir, file: item.file, url: item.url });
  }
  const clientNav = JSON.parse(readFileSync(join(META_DIR, 'nav-client.json'), 'utf-8'));
  for (const item of clientNav) {
    allTasks.push({ category: '客户端API', dir: item.dir, file: item.file, url: item.url });
  }
  const otherNav = JSON.parse(readFileSync(join(META_DIR, 'nav-other.json'), 'utf-8'));
  for (const [cat, items] of Object.entries(otherNav)) {
    for (const item of items) {
      allTasks.push({ category: cat, dir: item.dir, file: item.file, url: item.url });
    }
  }
  return allTasks;
}

function buildPath(task) {
  const safeName = task.file
    .replace(/[<>:"/\\|?*]/g, '_')
    .replace(/\s+/g, ' ')
    .trim();
  const parts = [DOCS_DIR, task.category];
  if (task.dir) parts.push(...task.dir.split('/'));
  return join(...parts, safeName + '.md');
}

// ─── 爬取单页 ──────────────────────────────────────────────

async function crawlPage(page, task) {
  const url = BASE + task.url;
  const outPath = buildPath(task);
  const fileExists = existsSync(outPath);

  if (QUICK_SKIP && fileExists) {
    return { ok: true, title: task.file, path: outPath, status: 'skip' };
  }

  for (let attempt = 0; attempt <= MAX_RETRIES; attempt++) {
    try {
      if (attempt > 0) await new Promise(r => setTimeout(r, 2000 * attempt));
      await page.goto(url, { waitUntil: 'networkidle', timeout: 45000 });

      // 检查是否触发验证码
      const title = await page.title();
      if (title.includes('验证码')) {
        return { ok: false, url, error: '验证码', path: outPath, status: 'captcha' };
      }

      await page.waitForSelector('.ep-doc-area-cherry', { timeout: 20000 });
      const result = await page.evaluate(extractPageContent);
      const now = new Date().toISOString().split('T')[0];
      let md = `---\ntitle: "${result.title}"\nsource: "${url}"\n`;
      md += `last_update: "${result.lastUpdate}"\ncrawl_date: "${now}"\n---\n\n`;
      md += `# ${result.title}\n\n`;
      md += result.content.replace(/\n{3,}/g, '\n\n').trim() + '\n';

      if (!FORCE_WRITE && fileExists) {
        const newHash = contentHash(md);
        const oldHash = contentHash(readFileSync(outPath, 'utf-8'));
        if (newHash === oldHash) {
          return { ok: true, title: result.title, path: outPath, status: 'unchanged' };
        }
      }

      mkdirSync(dirname(outPath), { recursive: true });
      writeFileSync(outPath, md, 'utf-8');
      return { ok: true, title: result.title, path: outPath, status: fileExists ? 'updated' : 'new' };
    } catch (err) {
      if (attempt === MAX_RETRIES) {
        return { ok: false, url, error: err.message, path: outPath, status: 'fail' };
      }
    }
  }
}

// ─── 并发控制 ───────────────────────────────────────────────

async function runPool(tasks, context, concurrency) {
  let idx = 0;
  const results = [];
  const pages = [];
  for (let i = 0; i < concurrency; i++) {
    pages.push(await context.newPage());
  }
  let consecutiveFails = 0;
  let aborted = false;

  async function worker(page) {
    while (idx < tasks.length && !aborted) {
      const task = tasks[idx++];
      const n = idx;
      const r = await crawlPage(page, task);
      const tag = { skip: 'SKIP', unchanged: 'SAME', updated: 'UPDATE', new: 'NEW', fail: 'FAIL', captcha: 'CAPTCHA' }[r.status] || '??';
      console.log(`[${n}/${tasks.length}] ${tag}: ${task.file}${r.status === 'fail' ? ' - ' + r.error : ''}`);
      results.push({ ...task, ...r });

      if (r.status === 'fail' || r.status === 'captcha') {
        consecutiveFails++;
        if (r.status === 'captcha') {
          console.error('\n⚠️ 触发验证码！请在 Chrome 窗口中手动完成验证码，然后按 Enter 继续...');
          await askUser('按 Enter 继续爬取...');
          consecutiveFails = 0; // 重置计数
          idx--; // 重试当前页面
          continue;
        }
        if (consecutiveFails >= CONSECUTIVE_FAIL_LIMIT) {
          console.error(`\n⚠️ 连续 ${consecutiveFails} 次失败，自动停止`);
          aborted = true;
          break;
        }
      } else {
        consecutiveFails = 0;
      }

      // 随机延迟，模拟人类浏览
      await randomDelay(DELAY_MS * 0.7, DELAY_MS * 1.5);
    }
  }

  await Promise.all(pages.map(p => worker(p)));
  for (const p of pages) await p.close();
  return results;
}

// ─── 主函数 ─────────────────────────────────────────────────

async function main() {
  // 步骤 1: 启动或连接 Chrome
  if (START_CHROME) {
    const ok = await startChrome();
    if (!ok) process.exit(1);

    console.log('\n📋 请在 Chrome 中：');
    console.log('   1. 确认企微文档页面已正常加载（不是验证码页面）');
    console.log('   2. 如果看到验证码，手动完成它');
    console.log('   3. 确认文档内容可见后，回到这里按 Enter\n');
    await askUser('按 Enter 开始爬取...');
  }

  // 步骤 2: 连接到 Chrome
  console.log('🔌 连接到 Chrome (CDP)...');
  let browser;
  try {
    browser = await chromium.connectOverCDP(CDP_URL);
  } catch (err) {
    console.error(`❌ 无法连接到 Chrome CDP (${CDP_URL})`);
    console.error('   请确保 Chrome 已启动并带有 --remote-debugging-port=9222');
    console.error('   或使用 --start-chrome 参数自动启动');
    process.exit(1);
  }

  const contexts = browser.contexts();
  if (contexts.length === 0) {
    console.error('❌ Chrome 没有可用的浏览器上下文');
    process.exit(1);
  }
  const context = contexts[0];
  console.log(`✅ 已连接，${context.pages().length} 个标签页\n`);

  // 步骤 3: 加载任务
  let tasks = loadNavData();
  if (CATEGORY_FILTER) {
    tasks = tasks.filter(t => t.category === CATEGORY_FILTER);
  }
  console.log(`Total: ${tasks.length}, Concurrency: ${CONCURRENCY}, Mode: CDP`);

  // 步骤 4: 爬取
  const results = await runPool(tasks, context, CONCURRENCY);

  // 步骤 5: 统计
  const stats = { new: 0, updated: 0, unchanged: 0, skip: 0, fail: 0, captcha: 0 };
  for (const r of results) stats[r.status] = (stats[r.status] || 0) + 1;
  const fail = results.filter(r => !r.ok);
  console.log(`\nDone: ${stats.new} new, ${stats.updated} updated, ${stats.unchanged} unchanged, ${stats.skip} skipped, ${stats.fail} failed, ${stats.captcha} captcha`);

  if (fail.length > 0) {
    writeFileSync(join(META_DIR, 'crawl-failures.json'), JSON.stringify(fail, null, 2));
    console.log(`Failures saved to _meta/crawl-failures.json`);
  }

  const report = {
    date: new Date().toISOString(),
    total: tasks.length, stats,
    mode: 'cdp',
    categories: {},
  };
  for (const r of results) {
    if (!report.categories[r.category]) report.categories[r.category] = { total: 0, new: 0, updated: 0, unchanged: 0, skip: 0, fail: 0 };
    report.categories[r.category].total++;
    report.categories[r.category][r.status] = (report.categories[r.category][r.status] || 0) + 1;
  }
  writeFileSync(join(META_DIR, 'crawl-report.json'), JSON.stringify(report, null, 2));

  // 不关闭浏览器（用户可能还要用）
  browser.disconnect();
  console.log('🔌 已断开 CDP 连接（Chrome 保持运行）');
}

main().catch(console.error);
