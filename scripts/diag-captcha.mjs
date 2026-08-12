#!/usr/bin/env node
/**
 * 诊断验证码页面内容
 */
import { chromium } from 'playwright';

const URL = 'https://developer.work.weixin.qq.com/document/path/90193';

async function diagnose(headless, label) {
  console.log(`\n=== ${label} (headless=${headless}) ===`);
  const browser = await chromium.launch({
    headless,
    args: [
      '--disable-blink-features=AutomationControlled',
      '--no-sandbox',
    ],
  });
  const context = await browser.newContext({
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

    // 截图
    const screenshotPath = `_meta/captcha-diag-${headless ? 'headless' : 'headed'}.png`;
    await page.screenshot({ path: screenshotPath, fullPage: true });
    console.log(`  截图: ${screenshotPath}`);

    // 页面信息
    const info = await page.evaluate(() => {
      return {
        title: document.title,
        url: window.location.href,
        bodyLength: document.body?.innerText?.length || 0,
        bodySnippet: (document.body?.innerText || '').slice(0, 500),
        htmlSnippet: (document.documentElement?.innerHTML || '').slice(0, 1000),
        hasTcaptcha: document.documentElement.innerHTML.includes('tcaptcha'),
        hasSlider: !!document.querySelector('[class*="slider"]'),
        iframes: Array.from(document.querySelectorAll('iframe')).map(f => f.src),
        scripts: Array.from(document.querySelectorAll('script[src]')).map(s => s.src).filter(s => s.includes('captcha') || s.includes('verify')),
      };
    });
    console.log(`  标题: ${info.title}`);
    console.log(`  URL: ${info.url}`);
    console.log(`  正文长度: ${info.bodyLength}`);
    console.log(`  tcaptcha: ${info.hasTcaptcha}`);
    console.log(`  slider: ${info.hasSlider}`);
    console.log(`  iframes: ${JSON.stringify(info.iframes)}`);
    console.log(`  captcha scripts: ${JSON.stringify(info.scripts)}`);
    console.log(`  正文片段:\n${info.bodySnippet.slice(0, 300)}`);
  } catch (err) {
    console.log(`  错误: ${err.message.slice(0, 200)}`);
  } finally {
    await browser.close();
  }
}

async function main() {
  await diagnose(true, '无头模式');
  await diagnose(false, '有头模式');
}

main().catch(console.error);
