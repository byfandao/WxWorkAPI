#!/usr/bin/env node
/**
 * 生成 docs/INDEX.md 目录索引
 * 从 _meta/nav-*.json 读取导航结构，生成大模型友好的目录树
 */
import { readFileSync, writeFileSync, existsSync, readdirSync } from 'fs';
import { join } from 'path';

const META_DIR = join(import.meta.dirname, '..', '_meta');
const DOCS_DIR = join(import.meta.dirname, '..', 'docs');

function loadNav(file) {
  const p = join(META_DIR, file);
  if (!existsSync(p)) return [];
  return JSON.parse(readFileSync(p, 'utf-8'));
}

function safeName(name) {
  return name.replace(/[<>:"/\\|?*]/g, '_').replace(/\s+/g, ' ').trim();
}

function buildTree(items, category) {
  const tree = {};
  for (const item of items) {
    const parts = item.dir ? item.dir.split('/') : [];
    let node = tree;
    for (const p of parts) {
      if (!node[p]) node[p] = {};
      node = node[p];
    }
    const fileName = safeName(item.file) + '.md';
    const filePath = [category, ...parts, fileName].join('/');
    if (!node.__files) node.__files = [];
    node.__files.push({ name: item.file, path: filePath });
  }
  return tree;
}

function renderTree(tree, indent = '') {
  let md = '';
  const dirs = Object.keys(tree).filter(k => k !== '__files').sort();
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
    } else if (entry.name.endsWith('.md')) {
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
  md += `> 自动生成于 ${now}，共计 0 个文档页面\n\n`;
  md += `> 本索引按官方导航目录结构组织，含开发者文档 + 帮助中心，便于 AI/LLM 快速定位目标文档\n\n`;

  const categories = [
    { name: '快速入门', file: 'nav-other.json', key: '快速入门' },
    { name: '服务端API', file: 'nav-server.json' },
    { name: '客户端API', file: 'nav-client.json' },
    { name: '工具与资源', file: 'nav-other.json', key: '工具与资源' },
    { name: '附录', file: 'nav-other.json', key: '附录' },
    { name: '更新日志', file: 'nav-other.json', key: '更新日志' },
    { name: '联系我们', file: 'nav-other.json', key: '联系我们' },
  ];

  let totalCount = 0;
  for (const cat of categories) {
    let items;
    if (cat.key) {
      const all = JSON.parse(readFileSync(join(META_DIR, cat.file), 'utf-8'));
      items = all[cat.key] || [];
    } else {
      items = loadNav(cat.file);
    }
    totalCount += items.length;
    const sectionName = cat.name;
    const prefix = cat.name;
    const tree = buildTree(items, prefix);
    md += `## ${sectionName}（${items.length} 篇）\n\n`;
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

  // 更新总数
  md = md.replace('0 个', `${totalCount} 个`);

  writeFileSync(join(DOCS_DIR, 'INDEX.md'), md, 'utf-8');
  console.log(`INDEX.md generated: ${totalCount} docs`);
}

main();
