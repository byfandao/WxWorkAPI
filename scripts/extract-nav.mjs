import { chromium } from 'playwright';
import { writeFileSync } from 'fs';
import { join, dirname } from 'path';
import { fileURLToPath } from 'url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const META_DIR = join(__dirname, '..', '_meta');
const BASE = 'https://developer.work.weixin.qq.com';
const CDP_URL = process.env.PLAYWRIGHT_CDP_URL || 'http://127.0.0.1:18932';
const NAV_DELAY_MS = 10000;
let lastRequestAt = 0;

function extractNav() {
  const sidebar = document.querySelector('#js-ep-sidebar');
  if (!sidebar) return [];
  const items = [];
  sidebar.querySelectorAll('.ep-doc-wrap').forEach(w => {
    const level = parseInt(w.getAttribute('level') || '0');
    const link = w.querySelector(':scope > a.ep-doc-item');
    const div = w.querySelector(':scope > div.ep-doc-item');
    if (link) items.push({ l: level, t: link.textContent.trim(), h: link.getAttribute('href'), k: 'L' });
    else if (div) items.push({ l: level, t: div.textContent.trim(), k: 'C' });
  });
  const result = [];
  const ps = [];
  for (const item of items) {
    while (ps.length > item.l) ps.pop();
    if (item.k === 'C') { ps[item.l] = item.t; }
    else {
      ps[item.l] = item.t;
      result.push({ dir: ps.slice(0, item.l).join('/'), file: item.t, url: item.h });
    }
  }
  return result;
}

async function extract(page, url) {
  const waitMs = Math.max(0, NAV_DELAY_MS - (Date.now() - lastRequestAt));
  if (waitMs > 0) await new Promise(resolve => setTimeout(resolve, waitMs));
  await page.goto(BASE + url, { waitUntil: 'domcontentloaded', timeout: 60000 });
  lastRequestAt = Date.now();
  await page.waitForSelector('#js-ep-sidebar', { timeout: 15000 });
  return await page.evaluate(extractNav);
}

async function main() {
  const browser = await chromium.connectOverCDP(CDP_URL);
  const context = browser.contexts()[0];
  if (!context) throw new Error(`CDP 未提供浏览器上下文: ${CDP_URL}`);
  const page = await context.newPage();
  await page.setViewportSize({ width: 1440, height: 900 });

  const server = await extract(page, '/document/path/90664');
  writeFileSync(join(META_DIR, 'nav-server.json'), JSON.stringify(server, null, 2));
  console.log('服务端API:', server.length);

  const client = await extract(page, '/document/path/92455');
  writeFileSync(join(META_DIR, 'nav-client.json'), JSON.stringify(client, null, 2));
  console.log('客户端API:', client.length);

  const robot = await extract(page, '/document/path/101750');
  writeFileSync(join(META_DIR, 'nav-robot.json'), JSON.stringify(robot, null, 2));
  console.log('智能机器人开发:', robot.length);

  const others = {};
  for (const [name, url] of [
    ['快速入门', '/document/path/90556'],
    ['工具与资源', '/document/path/90678'],
    ['附录', '/document/path/90968'],
    ['更新日志', '/document/path/93221'],
    ['联系我们', '/document/path/90623'],
  ]) {
    const data = await extract(page, url);
    others[name] = data;
    console.log(`${name}: ${data.length}`);
  }
  writeFileSync(join(META_DIR, 'nav-other.json'), JSON.stringify(others, null, 2));

  await page.close();
  console.log('Done.');
}

main().then(() => process.exit(0)).catch(e => { console.error(e); process.exit(1); });
