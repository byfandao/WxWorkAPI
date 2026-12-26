#!/usr/bin/env node
/**
 * 生成 docs/INDEX.md 目录索引
 * 从 _meta/nav-*.json 读取全站 5 大开发者场景导航结构 + 扫描帮助中心中文文档树，
 * 自动跳过任何本地私有的 `实测经验-*.md` 与 `_EXTRA-*.md`。
 */
import { readFileSync, writeFileSync, existsSync, readdirSync } from 'fs';
import { dirname, join } from 'path';
import { fileURLToPath } from 'url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const META_DIR = join(__dirname, '..', '_meta');
const DOCS_DIR = join(__dirname, '..', 'docs');

function loadNav(file) {
  const p = join(META_DIR, file);
  if (!existsSync(p)) return [];
  return JSON.parse(readFileSync(p, 'utf-8'));
}

function safeName(name) {
  return name.replace(/[<>:"/\\|?*]/g, '_').replace(/\s+/g, ' ').trim();
}

function isLocalPrivateDoc(fileName) {
  return fileName.startsWith('实测经验-') || fileName.startsWith('_EXTRA-');
}

function buildTree(items, category) {
  const tree = {};
  for (const item of items) {
    const parts = item.dir ? item.dir.split('/').map(safeName).filter(Boolean) : [];
    let node = tree;
    for (const p of parts) {
      if (!node[p]) node[p] = {};
      node = node[p];
    }
    const fileName = safeName(item.file) + '.md';
    if (isLocalPrivateDoc(fileName)) continue;
    const filePath = [safeName(category), ...parts, fileName].join('/');
    if (!node.__files) node.__files = [];
    node.__files.push({ name: item.file, path: filePath });
  }
  return tree;
}

function renderTree(tree, indent = '') {
  let md = '';
  const dirs = Object.keys(tree).filter(k => k !== '__files').sort((a, b) => a.localeCompare(b, 'zh-CN'));
  const files = tree.__files || [];

  for (const file of files) {
    md += `${indent}- [${file.name}](<${file.path}>)\n`;
  }
  for (const dir of dirs) {
    md += `${indent}- **${dir}/**\n`;
    md += renderTree(tree[dir], indent + '  ');
  }
  return md;
}

function walkMdRelative(root, prefix = '') {
  const entries = readdirSync(join(root, prefix), { withFileTypes: true })
    .sort((a, b) => a.name.localeCompare(b.name, 'zh-CN'));
  const files = [];
  for (const entry of entries) {
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) {
      files.push(...walkMdRelative(root, rel));
    } else if (entry.name.endsWith('.md') && !isLocalPrivateDoc(entry.name)) {
      files.push(rel);
    }
  }
  return files;
}

function buildTreeFromFiles(files, prefix) {
  const tree = {};
  for (const rel of files) {
    const parts = rel.split('/');
    const fileName = parts.pop();
    let node = tree;
    for (const p of parts) {
      if (!node[p]) node[p] = {};
      node = node[p];
    }
    if (!node.__files) node.__files = [];
    node.__files.push({
      name: fileName.replace(/\.md$/, ''),
      path: [prefix, ...parts, fileName].join('/'),
    });
  }
  return tree;
}

function main() {
  const now = new Date().toISOString().split('T')[0];
  let md = `# 企业微信 API 文档索引\n\n`;
  md += `> 自动生成于 ${now}，共计 __TOTAL_DOCS__ 个文档页面\n\n`;
  md += `> 本索引按企业微信官方导航目录结构组织，覆盖开发者中心（企业自建应用开发 + 智能机器人开发，含 CLI/MCP）与帮助中心 18 大中文分类，便于 AI/LLM 快速定位目标文档。\n\n`;

  const categories = [
    { name: '快速入门', file: 'nav-other.json', key: '快速入门' },
    { name: '服务端API', file: 'nav-server.json' },
    { name: '客户端API', file: 'nav-client.json' },
    { name: '工具与资源', file: 'nav-other.json', key: '工具与资源' },
    { name: '附录', file: 'nav-other.json', key: '附录' },
    { name: '更新日志', file: 'nav-other.json', key: '更新日志' },
    { name: '智能机器人开发', file: 'nav-robot.json' },
    { name: '第三方应用开发', file: 'nav-thirdparty.json' },
    { name: '服务商代开发', file: 'nav-customized.json' },
    { name: '智能硬件开发', file: 'nav-hardware.json' },
  ];

  const otherJsonPath = join(META_DIR, 'nav-other.json');
  const otherObj = existsSync(otherJsonPath) ? JSON.parse(readFileSync(otherJsonPath, 'utf-8')) : {};
  for (const extraKey of Object.keys(otherObj)) {
    if (!categories.some(c => c.key === extraKey)) {
      categories.push({ name: extraKey, file: 'nav-other.json', key: extraKey });
    }
  }

  let totalCount = 0;
  for (const cat of categories) {
    const items = cat.key ? (otherObj[cat.key] || []) : loadNav(cat.file);
    if (items.length === 0) continue;
    totalCount += items.length;
    const tree = buildTree(items, cat.name);
    md += `## ${cat.name}（${items.length} 篇）\n\n`;
    md += renderTree(tree);
    md += '\n';
  }

  const helpRoot = join(DOCS_DIR, '帮助中心');
  if (existsSync(helpRoot)) {
    const helpByCategory = {};
    for (const rel of walkMdRelative(helpRoot)) {
      const [category, ...rest] = rel.split('/');
      const key = rest.length > 0 ? category : '未分类';
      const fileRel = rest.length > 0 ? rest.join('/') : rel;
      if (!helpByCategory[key]) helpByCategory[key] = [];
      helpByCategory[key].push(fileRel);
    }

    for (const [category, files] of Object.entries(helpByCategory).sort((a, b) => a[0].localeCompare(b[0], 'zh-CN'))) {
      totalCount += files.length;
      const sectionName = `帮助中心/${category}`;
      md += `## ${sectionName}（${files.length} 篇）\n\n`;
      md += renderTree(buildTreeFromFiles(files, sectionName));
      md += '\n';
    }
  }

  md = md.replace('__TOTAL_DOCS__', String(totalCount));

  writeFileSync(join(DOCS_DIR, 'INDEX.md'), md, 'utf-8');
  console.log(`INDEX.md generated: ${totalCount} docs`);
}

main();
