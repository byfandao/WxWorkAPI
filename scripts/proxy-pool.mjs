#!/usr/bin/env node
/**
 * 代理池 + 反风控模块
 *
 * 功能:
 * - SSH SOCKS5 隧道自动建立/复用
 * - 代理轮换（Round-Robin + 故障剔除）
 * - 随机延迟 + 自适应限速
 * - 验证码检测 + 自动暂停恢复
 * - 浏览器指纹轮换（UA、viewport）
 *
 * 用法:
 *   import { ProxyPool, AntiDetect } from './proxy-pool.mjs';
 *   const pool = new ProxyPool();
 *   await pool.init();
 *   const browser = await pool.launchBrowser(proxyIndex);
 */
import { chromium } from 'playwright';
import { execSync } from 'child_process';
import { existsSync, readFileSync } from 'fs';
import { dirname, join } from 'path';
import { fileURLToPath } from 'url';

const __dirname = dirname(fileURLToPath(import.meta.url));

// ─── 代理配置 ───────────────────────────────────────────────
// 可通过 --exclude-proxy <name> 排除特定代理
// 外部 SSH 代理节点从本地私有配置 _proxy/ssh-proxies.json 或环境变量 WXWORK_SSH_PROXIES_JSON 读取，不硬编码进公开仓库
const EXCLUDE_PROXIES = new Set(
  process.argv.filter((_, i, a) => a[i-1] === '--exclude-proxy')
);

function loadCustomProxies() {
  if (process.env.WXWORK_SSH_PROXIES_JSON) {
    return JSON.parse(process.env.WXWORK_SSH_PROXIES_JSON);
  }
  const localCfg = join(__dirname, '..', '_proxy', 'ssh-proxies.json');
  if (existsSync(localCfg)) {
    return JSON.parse(readFileSync(localCfg, 'utf-8'));
  }
  return [];
}

const ALL_PROXY_CONFIGS = [
  { name: 'direct', server: null, port: null },
  ...loadCustomProxies(),
];

const PROXY_CONFIGS = ALL_PROXY_CONFIGS.filter(c => !EXCLUDE_PROXIES.has(c.name));

// ─── User-Agent 池 ──────────────────────────────────────────
const USER_AGENTS = [
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36',
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:133.0) Gecko/20100101 Firefox/133.0',
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.2 Safari/605.1.15',
];

// ─── Viewport 池 ────────────────────────────────────────────
const VIEWPORTS = [
  { width: 1920, height: 1080 },
  { width: 1536, height: 864 },
  { width: 1440, height: 900 },
  { width: 1366, height: 768 },
  { width: 1680, height: 1050 },
];

// ─── 工具函数 ───────────────────────────────────────────────

function randomInt(min, max) {
  return Math.floor(Math.random() * (max - min + 1)) + min;
}

function randomChoice(arr) {
  return arr[Math.floor(Math.random() * arr.length)];
}

/** 随机延迟 (ms)，带抖动 */
export function randomDelay(minMs = 1500, maxMs = 4000) {
  return new Promise(r => setTimeout(r, randomInt(minMs, maxMs)));
}

/** 检查 SSH 隧道端口是否已在监听 */
function isPortListening(port) {
  try {
    const out = execSync(`netstat -an | findstr "127.0.0.1:${port}"`, { encoding: 'utf-8', timeout: 3000 });
    return out.includes('LISTENING') || out.includes('ESTABLISHED');
  } catch { return false; }
}

// ─── ProxyPool ──────────────────────────────────────────────

export class ProxyPool {
  constructor(configs = PROXY_CONFIGS) {
    this.configs = configs;
    this.healthy = new Set(configs.map((_, i) => i));
    this.failCounts = new Map(); // proxyIndex -> consecutive fails
    this.roundRobinIdx = 0;
    this.cooldowns = new Map(); // proxyIndex -> resume timestamp
  }

  /** 初始化: 建立 SSH 隧道，验证连通性 */
  async init() {
    console.log('🔌 初始化代理池...');
    for (let i = 0; i < this.configs.length; i++) {
      const cfg = this.configs[i];
      if (!cfg.ssh) {
        console.log(`  ✅ ${cfg.name}: 直连`);
        continue;
      }
      // 检查隧道是否已存在
      if (isPortListening(cfg.ssh.localPort)) {
        console.log(`  ✅ ${cfg.name}: 隧道已存在 (port ${cfg.ssh.localPort})`);
        continue;
      }
      // 建立 SSH 隧道
      try {
        const cmd = `ssh -o StrictHostKeyChecking=no -o ConnectTimeout=5 -i "${cfg.ssh.key}" -D ${cfg.ssh.localPort} -f -N root@${cfg.ssh.host}`;
        execSync(cmd, { timeout: 10000 });
        console.log(`  ✅ ${cfg.name}: 隧道已建立 (port ${cfg.ssh.localPort})`);
      } catch (err) {
        console.log(`  ❌ ${cfg.name}: 隧道建立失败 — ${err.message}`);
        this.healthy.delete(i);
      }
    }
    console.log(`📊 可用代理: ${this.healthy.size}/${this.configs.length}`);
    if (this.healthy.size === 0) throw new Error('没有可用代理');
  }

  /** 获取下一个健康代理 (Round-Robin) */
  next() {
    const now = Date.now();
    const healthyArr = [...this.healthy].filter(i => {
      const cd = this.cooldowns.get(i);
      return !cd || now >= cd;
    });
    if (healthyArr.length === 0) {
      // 所有代理都在冷却，取最早恢复的
      let earliest = Infinity, idx = 0;
      for (const [i, ts] of this.cooldowns) {
        if (this.healthy.has(i) && ts < earliest) { earliest = ts; idx = i; }
      }
      console.log(`  ⏳ 所有代理冷却中，等待 ${Math.ceil((earliest - now) / 1000)}s...`);
      return idx;
    }
    this.roundRobinIdx = (this.roundRobinIdx + 1) % healthyArr.length;
    return healthyArr[this.roundRobinIdx];
  }

  /** 报告代理成功 */
  reportSuccess(idx) {
    this.failCounts.set(idx, 0);
    this.cooldowns.delete(idx);
  }

  /** 报告代理失败，连续 3 次失败进入冷却 */
  reportFail(idx) {
    const count = (this.failCounts.get(idx) || 0) + 1;
    this.failCounts.set(idx, count);
    if (count >= 3) {
      const cooldownMs = Math.min(count * 30000, 180000); // 30s-180s
      this.cooldowns.set(idx, Date.now() + cooldownMs);
      console.log(`  🧊 ${this.configs[idx].name} 进入冷却 ${cooldownMs / 1000}s (连续 ${count} 次失败)`);
    }
  }

  /** 获取代理配置 (给 Playwright) */
  getProxyConfig(idx) {
    const cfg = this.configs[idx];
    if (!cfg.server) return undefined;
    return { server: cfg.server };
  }

  /** 获取代理名称 */
  getName(idx) {
    return this.configs[idx].name;
  }

  /** 关闭所有 SSH 隧道 */
  async cleanup() {
    // SSH -f -N 进程在 Windows 上需要手动 kill
    // 但通常让它们保持运行也没问题，下次复用
    console.log('🔌 代理池保持运行（下次复用）');
  }
}

// ─── AntiDetect ─────────────────────────────────────────────

export class AntiDetect {
  /** 创建带指纹随机化的浏览器上下文 */
  static async createContext(browser, proxyConfig) {
    const ua = randomChoice(USER_AGENTS);
    const vp = randomChoice(VIEWPORTS);
    const contextOpts = {
      userAgent: ua,
      viewport: vp,
      locale: 'zh-CN',
      timezoneId: 'Asia/Shanghai',
      // 禁用 webdriver 标记
      javaScriptEnabled: true,
    };
    if (proxyConfig) contextOpts.proxy = proxyConfig;
    const context = await browser.newContext(contextOpts);
    // 注入反检测脚本
    await context.addInitScript(() => {
      // 隐藏 webdriver 标记
      Object.defineProperty(navigator, 'webdriver', { get: () => false });
      // 伪造 plugins 数量
      Object.defineProperty(navigator, 'plugins', {
        get: () => [1, 2, 3, 4, 5],
      });
      // 伪造 languages
      Object.defineProperty(navigator, 'languages', {
        get: () => ['zh-CN', 'zh', 'en-US', 'en'],
      });
    });
    return context;
  }

  /** 检测页面是否触发了验证码/风控
   *  注意: 企微页面预加载 TCaptcha.js 是正常行为，不代表验证码被触发。
   *  只检测验证码 UI 实际可见的情况。
   */
  static async detectCaptcha(page) {
    try {
      const indicators = await page.evaluate(() => {
        const body = document.body?.innerText || '';
        return {
          // 验证码弹窗实际可见（腾讯验证码会创建 iframe 或 overlay）
          hasCaptchaOverlay: !!document.querySelector('#tcaptcha_iframe, .tcaptcha-popup, [id*="tcaptcha"], .captcha-overlay'),
          // 可见文本中包含验证码提示（排除 script 标签内的）
          hasCaptchaPrompt: /请完成安全验证|请拖动滑块|人机验证|请点击完成验证/.test(body),
          // 403/429 风控拦截页
          hasBlockText: /访问频率过高|请求过于频繁|稍后再试|too many requests|rate limit|访问受限/i.test(body),
          // 页面被重定向到错误页
          isErrorPage: /^(403|429|503|访问受限)/.test(document.title),
          // 正文极短且无正常标题（可能被拦截返回空白）
          isEmpty: body.trim().length < 30 && !document.title,
        };
      });
      if (indicators.hasCaptchaOverlay || indicators.hasCaptchaPrompt) return 'captcha';
      if (indicators.hasBlockText || indicators.isErrorPage) return 'rate_limited';
      if (indicators.isEmpty) return 'blocked';
      return null;
    } catch { return null; }
  }

  /** 模拟人类行为: 随机滚动 + 鼠标移动 */
  static async humanBehavior(page) {
    try {
      // 随机等待
      await new Promise(r => setTimeout(r, randomInt(300, 800)));
      // 随机滚动
      await page.evaluate(() => {
        window.scrollBy(0, Math.random() * 300);
      });
    } catch { /* 忽略 */ }
  }
}

// ─── 自适应限速器 ───────────────────────────────────────────

export class AdaptiveThrottler {
  constructor() {
    this.baseDelay = 2000;  // 基础延迟 2s
    this.currentDelay = 2000;
    this.maxDelay = 15000;  // 最大延迟 15s
    this.minDelay = 1000;   // 最小延迟 1s
    this.successStreak = 0;
    this.failStreak = 0;
  }

  /** 成功后逐步降低延迟 */
  reportSuccess() {
    this.successStreak++;
    this.failStreak = 0;
    if (this.successStreak >= 5) {
      this.currentDelay = Math.max(this.minDelay, this.currentDelay * 0.85);
      this.successStreak = 0;
    }
  }

  /** 失败后立即增加延迟 */
  reportFail(isCaptcha = false) {
    this.failStreak++;
    this.successStreak = 0;
    if (isCaptcha) {
      // 验证码: 大幅增加延迟
      this.currentDelay = Math.min(this.maxDelay, this.currentDelay * 3);
    } else {
      this.currentDelay = Math.min(this.maxDelay, this.currentDelay * 1.5);
    }
  }

  /** 获取当前延迟 (带随机抖动) */
  getDelay() {
    const jitter = this.currentDelay * 0.3; // ±30% 抖动
    return this.currentDelay + randomInt(-jitter, jitter);
  }

  /** 获取状态描述 */
  status() {
    return `delay=${Math.round(this.currentDelay)}ms streak=${this.successStreak}ok/${this.failStreak}fail`;
  }
}
