#!/usr/bin/env node
/**
 * 代理池 + 反风控测试脚本
 * 用法: node scripts/test-proxy.mjs
 *
 * 测试内容:
 * 1. 通过每个代理访问企微文档，验证可达性
 * 2. 检测是否触发验证码
 * 3. 测试轮换爬取 5 个页面
 */
import { chromium } from 'playwright';
import { ProxyPool, AntiDetect, AdaptiveThrottler, randomDelay } from './proxy-pool.mjs';

const TEST_URLS = [
  { name: '通讯录管理', url: 'https://developer.work.weixin.qq.com/document/path/90193' },
  { name: '获取access_token', url: 'https://developer.work.weixin.qq.com/document/path/91039' },
  { name: '发送消息', url: 'https://developer.work.weixin.qq.com/document/path/90236' },
  { name: '创建部门', url: 'https://developer.work.weixin.qq.com/document/path/90205' },
  { name: '获取部门列表', url: 'https://developer.work.weixin.qq.com/document/path/90208' },
];

async function testSingleProxy(pool, proxyIdx) {
  const name = pool.getName(proxyIdx);
  const proxyConfig = pool.getProxyConfig(proxyIdx);
  console.log(`\n--- 测试代理: ${name} ---`);

  const browser = await chromium.launch({ headless: true });
  try {
    const context = await AntiDetect.createContext(browser, proxyConfig);
    const page = await context.newPage();

    const url = TEST_URLS[proxyIdx % TEST_URLS.length].url;
    const pageName = TEST_URLS[proxyIdx % TEST_URLS.length].name;
    console.log(`  访问: ${pageName}`);

    const start = Date.now();
    await page.goto(url, { waitUntil: 'networkidle', timeout: 30000 });

    // 检测风控
    const captcha = await AntiDetect.detectCaptcha(page);
    if (captcha) {
      console.log(`  ❌ 风控检测: ${captcha}`);
      return { proxy: name, ok: false, reason: captcha };
    }

    // 检查内容是否加载
    try {
      await page.waitForSelector('.ep-doc-area-cherry', { timeout: 10000 });
      const title = await page.evaluate(() => {
        const el = document.querySelector('.ep-doc-area-title');
        return el ? el.textContent.trim() : '(无标题)';
      });
      const elapsed = Date.now() - start;
      console.log(`  ✅ 成功: "${title}" (${elapsed}ms)`);
      return { proxy: name, ok: true, title, elapsed };
    } catch {
      console.log(`  ⚠️ 内容未加载（可能页面结构不同）`);
      return { proxy: name, ok: false, reason: 'content_not_loaded' };
    }
  } catch (err) {
    console.log(`  ❌ 错误: ${err.message.slice(0, 100)}`);
    return { proxy: name, ok: false, reason: err.message.slice(0, 100) };
  } finally {
    await browser.close();
  }
}

async function testRoundRobin(pool) {
  console.log('\n\n=== 轮换爬取测试 (5 页) ===');
  const throttler = new AdaptiveThrottler();
  const browser = await chromium.launch({ headless: true });
  const results = [];

  for (let i = 0; i < TEST_URLS.length; i++) {
    const proxyIdx = pool.next();
    const proxyConfig = pool.getProxyConfig(proxyIdx);
    const proxyName = pool.getName(proxyIdx);
    const { name, url } = TEST_URLS[i];

    console.log(`\n[${i + 1}/${TEST_URLS.length}] ${name} via ${proxyName} (${throttler.status()})`);

    const context = await AntiDetect.createContext(browser, proxyConfig);
    const page = await context.newPage();

    try {
      const start = Date.now();
      await page.goto(url, { waitUntil: 'networkidle', timeout: 30000 });

      // 模拟人类行为
      await AntiDetect.humanBehavior(page);

      // 风控检测
      const captcha = await AntiDetect.detectCaptcha(page);
      if (captcha) {
        console.log(`  ❌ 风控: ${captcha}`);
        throttler.reportFail(captcha === 'captcha');
        pool.reportFail(proxyIdx);
        results.push({ name, proxy: proxyName, ok: false, reason: captcha });
      } else {
        await page.waitForSelector('.ep-doc-area-cherry', { timeout: 10000 });
        const title = await page.evaluate(() => {
          const el = document.querySelector('.ep-doc-area-title');
          return el ? el.textContent.trim() : '(无标题)';
        });
        const elapsed = Date.now() - start;
        console.log(`  ✅ "${title}" (${elapsed}ms)`);
        throttler.reportSuccess();
        pool.reportSuccess(proxyIdx);
        results.push({ name, proxy: proxyName, ok: true, title, elapsed });
      }
    } catch (err) {
      console.log(`  ❌ ${err.message.slice(0, 80)}`);
      throttler.reportFail(false);
      pool.reportFail(proxyIdx);
      results.push({ name, proxy: proxyName, ok: false, reason: err.message.slice(0, 80) });
    } finally {
      await context.close();
    }

    // 自适应延迟
    if (i < TEST_URLS.length - 1) {
      const delay = throttler.getDelay();
      console.log(`  ⏱️ 等待 ${Math.round(delay)}ms`);
      await new Promise(r => setTimeout(r, delay));
    }
  }

  await browser.close();

  // 汇总
  console.log('\n\n=== 测试结果 ===');
  const ok = results.filter(r => r.ok).length;
  console.log(`成功: ${ok}/${results.length}`);
  for (const r of results) {
    const status = r.ok ? `✅ ${r.elapsed}ms` : `❌ ${r.reason}`;
    console.log(`  ${r.name} [${r.proxy}] ${status}`);
  }
}

async function main() {
  const pool = new ProxyPool();
  await pool.init();

  // 阶段 1: 逐个代理测试
  console.log('\n=== 阶段 1: 逐个代理连通性测试 ===');
  const healthyIndices = [...pool.healthy];
  for (const idx of healthyIndices) {
    await testSingleProxy(pool, idx);
    await randomDelay(1000, 2000);
  }

  // 阶段 2: 轮换爬取测试
  await testRoundRobin(pool);

  await pool.cleanup();
}

main().catch(console.error);
