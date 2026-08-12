#!/usr/bin/env node
/**
 * 压力测试: 20 个页面，代理轮换 + 反风控
 */
import { chromium } from 'playwright';
import { readFileSync } from 'fs';
import { join } from 'path';
import { ProxyPool, AntiDetect, AdaptiveThrottler } from './proxy-pool.mjs';

const META_DIR = join(import.meta.dirname, '..', '_meta');
const BASE = 'https://developer.work.weixin.qq.com';

async function main() {
  // 从导航数据中取 20 个页面
  const serverNav = JSON.parse(readFileSync(join(META_DIR, 'nav-server.json'), 'utf-8'));
  const testPages = serverNav.slice(0, 20);

  const pool = new ProxyPool();
  await pool.init();
  const throttler = new AdaptiveThrottler();

  // 每个代理一个 browser 实例，每个 browser 一个 worker
  const browsers = new Map();
  for (const idx of pool.healthy) {
    const proxyConfig = pool.getProxyConfig(idx);
    const launchOpts = { headless: true };
    const browser = await chromium.launch(launchOpts);
    browsers.set(idx, browser);
  }

  let taskIdx = 0;
  const results = [];
  const startTime = Date.now();

  // 2 个并发 worker（每个用不同代理）
  async function worker(workerId) {
    while (taskIdx < testPages.length) {
      const i = taskIdx++;
      const task = testPages[i];
      const proxyIdx = pool.next();
      const proxyName = pool.getName(proxyIdx);
      const browser = browsers.get(proxyIdx);
      const proxyConfig = pool.getProxyConfig(proxyIdx);

      const context = await AntiDetect.createContext(browser, proxyConfig);
      const page = await context.newPage();

      try {
        const url = BASE + task.url;
        const start = Date.now();
        await page.goto(url, { waitUntil: 'networkidle', timeout: 30000 });
        await AntiDetect.humanBehavior(page);

        const captcha = await AntiDetect.detectCaptcha(page);
        if (captcha) {
          console.log(`[${i+1}/20] W${workerId} ❌ ${task.file} [${proxyName}] 风控:${captcha}`);
          throttler.reportFail(captcha === 'captcha');
          pool.reportFail(proxyIdx);
          results.push({ ok: false, reason: captcha });
        } else {
          await page.waitForSelector('.ep-doc-area-cherry', { timeout: 10000 });
          const elapsed = Date.now() - start;
          console.log(`[${i+1}/20] W${workerId} ✅ ${task.file} [${proxyName}] ${elapsed}ms`);
          throttler.reportSuccess();
          pool.reportSuccess(proxyIdx);
          results.push({ ok: true, elapsed });
        }
      } catch (err) {
        console.log(`[${i+1}/20] W${workerId} ❌ ${task.file} [${proxyName}] ${err.message.slice(0, 60)}`);
        throttler.reportFail(false);
        pool.reportFail(proxyIdx);
        results.push({ ok: false, reason: err.message.slice(0, 60) });
      } finally {
        await context.close();
      }

      const delay = throttler.getDelay();
      await new Promise(r => setTimeout(r, delay));
    }
  }

  // 启动 2 个并发 worker
  await Promise.all([worker(1), worker(2)]);

  for (const [, browser] of browsers) await browser.close();

  const totalTime = ((Date.now() - startTime) / 1000).toFixed(1);
  const ok = results.filter(r => r.ok).length;
  const avgTime = ok > 0 ? Math.round(results.filter(r => r.ok).reduce((s, r) => s + r.elapsed, 0) / ok) : 0;
  console.log(`\n=== 压力测试结果 ===`);
  console.log(`成功: ${ok}/20, 总耗时: ${totalTime}s, 平均页面: ${avgTime}ms`);
  console.log(`限速器: ${throttler.status()}`);
}

main().catch(console.error);
