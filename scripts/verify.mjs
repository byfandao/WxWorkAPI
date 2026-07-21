#!/usr/bin/env node
/**
 * 企业微信文档本地验收脚本（不访问网络）
 *
 * 检查项：
 * 1. docs/INDEX.md 中所有本地链接都能落到实际 Markdown 文件
 * 2. 开发者文档 crawl-report 无 fail/captcha，且覆盖当前导航总数
 * 3. 帮助中心 crawl-help-report 无 fail/captcha
 * 4. 不存在误迁移的 docs/开发者中心 目录
 */
import { existsSync, readFileSync, readdirSync } from 'fs';
import { join, relative } from 'path';

const ROOT = join(import.meta.dirname, '..');
const DOCS_DIR = join(ROOT, 'docs');
const META_DIR = join(ROOT, '_meta');
const scopeIndex = process.argv.indexOf('--scope');
const scope = scopeIndex >= 0 ? process.argv[scopeIndex + 1] : 'all';
const checkHelp = scope !== 'developer';

function readJson(path) {
  return JSON.parse(readFileSync(path, 'utf-8'));
}

function walkMd(dir, base = dir, set = new Set()) {
  if (!existsSync(dir)) return set;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      walkMd(full, base, set);
    } else if (entry.name.endsWith('.md')) {
      set.add(relative(base, full).replace(/\\/g, '/'));
    }
  }
  return set;
}

function navCount() {
  const server = readJson(join(META_DIR, 'nav-server.json')).length;
  const client = readJson(join(META_DIR, 'nav-client.json')).length;
  const other = readJson(join(META_DIR, 'nav-other.json'));
  let others = 0;
  for (const items of Object.values(other)) others += items.length;
  return server + client + others;
}

function helpNavCount() {
  const path = join(META_DIR, 'nav-help.json');
  return existsSync(path) ? readJson(path).length : 0;
}

function maxReportAgeMs() {
  const daysIndex = process.argv.indexOf('--max-report-age-days');
  const raw = daysIndex >= 0 ? process.argv[daysIndex + 1] : '2';
  const days = parseFloat(raw);
  return (Number.isFinite(days) && days > 0 ? days : 2) * 24 * 60 * 60 * 1000;
}

function extractIndexLinks() {
  const indexPath = join(DOCS_DIR, 'INDEX.md');
  if (!existsSync(indexPath)) return [];
  const md = readFileSync(indexPath, 'utf-8');
  const links = [];
  for (const m of md.matchAll(/\[[^\]]+\]\(<([^>]+)>\)/g)) {
    if (!m[1].startsWith('http')) links.push(m[1]);
  }
  for (const m of md.matchAll(/\[[^\]]+\]\(([^)<][^)]*)\)/g)) {
    if (!m[1].startsWith('http')) links.push(m[1]);
  }
  return links;
}

function reportStatus(path) {
  if (!existsSync(path)) return { exists: false, fail: true, reason: 'missing report' };
  const report = readJson(path);
  const stats = report.stats || {};
  return {
    exists: true,
    report,
    fail: (stats.fail || 0) > 0 || (stats.captcha || 0) > 0,
    reason: `fail=${stats.fail || 0}, captcha=${stats.captcha || 0}`,
  };
}

const failures = [];

if (existsSync(join(DOCS_DIR, '开发者中心'))) {
  failures.push('不应存在 docs/开发者中心：会破坏既有 docs 根目录结构');
}

const files = walkMd(DOCS_DIR);
const links = extractIndexLinks();
const missingLinks = links.filter(link => !files.has(link));
if (missingLinks.length > 0) {
  failures.push(`INDEX 存在 ${missingLinks.length} 个缺失链接：${missingLinks.slice(0, 10).join(', ')}`);
}

const expectedDeveloperTotal = navCount();
const expectedHelpTotal = helpNavCount();
const maxAgeMs = maxReportAgeMs();

const crawl = reportStatus(join(META_DIR, 'crawl-report.json'));
if (!crawl.exists || crawl.fail) {
  failures.push(`开发者文档 crawl-report 未通过：${crawl.reason}`);
} else if (crawl.report.total !== expectedDeveloperTotal) {
  failures.push(`开发者文档 crawl-report 覆盖数不匹配：report.total=${crawl.report.total}, nav=${expectedDeveloperTotal}`);
} else if (Date.now() - new Date(crawl.report.date).getTime() > maxAgeMs) {
  failures.push(`开发者文档 crawl-report 过旧：date=${crawl.report.date}`);
}

const help = reportStatus(join(META_DIR, 'crawl-help-report.json'));
if (checkHelp) {
  if (!help.exists || help.fail) {
    failures.push(`帮助中心 crawl-help-report 未通过：${help.reason}`);
  } else if (help.report.total !== expectedHelpTotal) {
    failures.push(`帮助中心 crawl-help-report 覆盖数不匹配：report.total=${help.report.total}, nav-help=${expectedHelpTotal}`);
  } else if (Date.now() - new Date(help.report.date).getTime() > maxAgeMs) {
    failures.push(`帮助中心 crawl-help-report 过旧：date=${help.report.date}`);
  }
}

const summary = {
  status: failures.length === 0 ? 'PASS' : 'FAIL',
  scope,
  docs: {
    files: files.size,
    index_links: links.length,
    missing_links: missingLinks.length,
  },
  reports: {
    developer: crawl.exists ? { date: crawl.report.date, total: crawl.report.total, stats: crawl.report.stats } : null,
    help: help.exists ? { date: help.report.date, total: help.report.total, stats: help.report.stats } : null,
  },
  expected: {
    developer_nav_total: expectedDeveloperTotal,
    help_nav_total: expectedHelpTotal,
    max_report_age_days: maxAgeMs / (24 * 60 * 60 * 1000),
  },
  failures,
};

console.log(JSON.stringify(summary, null, 2));
if (failures.length > 0) process.exit(1);
