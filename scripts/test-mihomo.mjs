#!/usr/bin/env node
/**
 * 通过独立 mihomo 代理测试企微文档访问
 */
import { chromium } from 'playwright';

const PROXY = 'socks5://127.0.0.1:19576';
const URL = 'https://developer.work.weixin.qq.com/document/path/90193';

async function test() {
  console.log('启动浏览器 (proxy:', PROXY, ')');
  const browser = await chromium.launch({ headless: true });
  const context = await browser.newContext({
    proxy: { server: PROXY },
    userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
    viewport: { width: 1920, height: 1080 },
    locale: 'zh-CN',
  });
  await context.addInitScript(() => {
    Object.defineProperty(navigator, 'webdriver', { get: () => false });
  });
  const page = await context.newPage();

  try {
    await page.goto(URL, { waitUntil: 'networkidle', timeout: 30000 });
    await new Promise(r => setTimeout(r, 3000));

    const title = await page.title();
    console.log('页面标题:', title);

    if (title.includes('验证码')) {
      console.log('触发验证码');
      // 看看验证码页面的内容
      const body = await page.evaluate(() => document.body?.innerText?.slice(0, 200));
      console.log('页面内容:', body);
    } else {
      // 尝试获取文档内容
      try {
        await page.waitForSelector('.ep-doc-area-cherry', { timeout: 10000 });
        const docTitle = await page.evaluate(() => {
          const el = document.querySelector('.ep-doc-area-title');
          return el ? el.textContent.trim() : '(无标题)';
        });
        console.log('文档标题:', docTitle);
        console.log('成功！');
      } catch {
        console.log('内容未加载');
        const body = await page.evaluate(() => document.body?.innerText?.slice(0, 300));
        console.log('页面内容:', body);
      }
    }
  } catch (err) {
    console.log('错误:', err.message.slice(0, 200));
  } finally {
    await browser.close();
  }
}

test().catch(console.error);
