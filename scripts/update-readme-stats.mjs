#!/usr/bin/env node
/**
 * 自动同步更新 README.md 中的文档数据统计表，确保 README 统计始终与 _meta/nav-*.json 及帮助中心实际篇数一致。
 */
import { existsSync, readFileSync, readdirSync, writeFileSync } from 'fs';
import { dirname, join } from 'path';
import { fileURLToPath } from 'url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = join(__dirname, '..');
const META_DIR = join(ROOT, '_meta');
const DOCS_DIR = join(ROOT, 'docs');
const README_PATH = join(ROOT, 'README.md');

function readJson(file, fallback) {
  const p = join(META_DIR, file);
  return existsSync(p) ? JSON.parse(readFileSync(p, 'utf-8')) : fallback;
}

function countHelpDocs(dir) {
  if (!existsSync(dir)) return 0;
  let n = 0;
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, e.name);
    if (e.isDirectory()) n += countHelpDocs(full);
    else if (e.name.endsWith('.md') && !e.name.startsWith('实测经验-') && !e.name.startsWith('_EXTRA-')) n++;
  }
  return n;
}

const server = readJson('nav-server.json', []).length;
const client = readJson('nav-client.json', []).length;
const robot = readJson('nav-robot.json', []).length;
const thirdparty = readJson('nav-thirdparty.json', []).length;
const customized = readJson('nav-customized.json', []).length;
const hardware = readJson('nav-hardware.json', []).length;
const other = readJson('nav-other.json', {});
const quickstart = (other['快速入门'] || []).length;
const tools = (other['工具与资源'] || []).length;
const appendix = (other['附录'] || []).length;
const changelog = (other['更新日志'] || []).length;
const help = countHelpDocs(join(DOCS_DIR, '帮助中心'));

const devTotal = server + client + robot + thirdparty + customized + hardware + quickstart + tools + appendix + changelog;
const grandTotal = devTotal + help;

const rows = [
  ['服务端API', '企业自建应用服务端接口', server],
  ['客户端API', '小程序、JS-SDK、移动端 SDK、消息推送', client],
  ['智能机器人开发', '智能机器人 API、消息/卡片、wecom-cli、MCP', robot],
  ...(thirdparty > 0 ? [['第三方应用开发', '第三方应用服务端/客户端 API、数据 API、运营规范', thirdparty]] : []),
  ...(customized > 0 ? [['服务商代开发', '代开发自建应用服务端/客户端 API 与授权指南', customized]] : []),
  ...(hardware > 0 ? [['智能硬件开发', '硬件直连接入、硬件云端接入 SDK 与协议', hardware]] : []),
  ['快速入门', '开发入门指南', quickstart],
  ['工具与资源', 'SDK 下载、加解密库、设计资源', tools],
  ['附录', '全局错误码、频率限制、回调与深色模式适配', appendix],
  ['更新日志', '官方 API 变更记录', changelog],
];

const bodyLines = rows.map(([name, desc, cnt]) => `| ${name} | ${desc} | ${cnt} |`).join('\n');

const tableBlock = `<!-- STATS:START -->
| 板块 / 分类 | 说明 | 页面数 |
|------|------|--------|
${bodyLines}
| **开发者中心小计** | **企业自建应用开发 + 智能机器人开发** | **${devTotal}** |
| 帮助中心 | 企业微信官方帮助中心（18 大中文分类） | ${help} |
| **全库总计** | **开发者中心 + 帮助中心** | **${grandTotal}** |
<!-- STATS:END -->`;

let readme = readFileSync(README_PATH, 'utf-8');
if (readme.includes('<!-- STATS:START -->') && readme.includes('<!-- STATS:END -->')) {
  readme = readme.replace(/<!-- STATS:START -->[\s\S]*?<!-- STATS:END -->/, tableBlock);
} else {
  readme = readme.replace(/## 数据统计[\s\S]*?(?=\n## 免责声明)/, `## 数据统计\n\n${tableBlock}\n`);
}

writeFileSync(README_PATH, readme, 'utf-8');
console.log(`README.md stats updated: dev=${devTotal}, help=${help}, total=${grandTotal}`);
