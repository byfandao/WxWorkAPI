# 企业微信开发者 API 与帮助中心文档（全量本地镜像）

> 企业微信开发者中心（企业自建应用开发 + 智能机器人开发，含 `wecom-cli` 与 `MCP`）与企业微信帮助中心（全部 18 大中文分类）的本地 Markdown 镜像，专为 AI/LLM 辅助开发（Vibe Coding）与 RAG 知识库优化。

## 为什么需要这个项目？

企业微信官方文档横跨开发者中心（https://developer.work.weixin.qq.com/document ）与帮助中心（https://open.work.weixin.qq.com/help2/pc/ ）两大站点，包含企业自建应用服务端/客户端 API、智能机器人（含 `wecom-cli` 与 `MCP`）以及上千篇产品规则问答：

- 在线检索跨站点困难，AI 编程工具无法一次性建立全局目录索引
- 逐页在线拉取易触发站点频控，LLM 在无本地镜像时容易引用过期接口参数

本项目将企业微信开发者中心与全部 18 大帮助中心中文分类统一同步为结构化 Markdown 文件，按官方导航目录组织，并保持定期自动增量同步，方便：

- AI/LLM（Claude Code / Codex / Cursor 等）直接按索引读取和引用
- 本地毫秒级全文搜索（grep/ripgrep）
- 作为 RAG 知识库的数据源
- IDE 内离线查阅

## 文档结构

```
docs/
├── INDEX.md                   # 全库自动生成的总目录索引（开发者中心 + 帮助中心）
├── 快速入门/                  # 企业自建应用开发入门指南
├── 服务端API/                 # 服务端接口（通讯录、客户联系、文档、智能表格、会议、微盘、数据与智能专区等）
├── 客户端API/                 # 客户端接口（小程序、JS-SDK、移动端 SDK、消息推送）
├── 工具与资源/                # SDK 下载、加解密库、设计资源
├── 附录/                      # 错误码、频率限制、回调与深色模式指南
├── 更新日志/                  # 官方 API 变更记录
├── 智能机器人开发/            # 智能机器人 API、消息与卡片、wecom-cli、MCP、快速入门与附录
└── 帮助中心/                  # 企业微信官方帮助中心（18 大中文一级分类）
```

## 文档格式

每个 Markdown 文件包含 YAML frontmatter 元数据：

```yaml
---
title: "创建成员"
source: "https://developer.work.weixin.qq.com/document/path/90195"
last_update: "2025/07/25"
crawl_date: "2026-12-26"
---
```

| 字段 | 说明 |
|------|------|
| `title` | 文档标题（与官方一致） |
| `source` | 官方文档原始 URL |
| `last_update` | 官方标注的最后更新时间 |
| `crawl_date` | 本地首次同步或最近一次正文发生变更的日期 |

## AI/LLM 使用指南

### 作为 Claude Code / Codex / Cursor 上下文

```bash
# 查找特定 API（全场景）
rg "access_token" docs/ --files-with-matches

# 查找智能机器人 CLI / MCP 文档
rg "smartsheet" docs/智能机器人开发/

# 读取特定接口文档
cat "docs/服务端API/通讯录管理/成员管理/创建成员.md"

# 搜索全局错误码或产品规则问答
rg "errcode" docs/附录/
rg "会话内容存档" docs/帮助中心/
```

### 作为 RAG 知识库

所有文件均为纯 Markdown，可直接用于：
- LangChain / LlamaIndex 文档加载器
- Embedding 向量化后存入向量数据库
- Claude / GPT / Gemini 的上下文窗口

### 目录索引

`docs/INDEX.md` 提供完整的文档目录树，包含所有文件的标题和相对路径，方便 AI 快速定位目标文档。

## 更新文档

本项目采用**纯 HTTP 增量同步引擎**（无需启动无头浏览器）：
- **开发者中心**：解析官方 `window.settings.categories` 分类树，按底层 `doc_id` 去重拉取正文，优先抓取新增文档并按预算滚动巡检老文档，未变更文档不改写 `crawl_date`。
- **帮助中心**：强制校验中文语言环境（`ww_lang=zh_CN`），自动提取 18 大分类及列表页子问答。

### 全量同步（开发者中心 + 帮助中心）

```bash
# 同步开发者中心（自建应用 + 智能机器人）+ 帮助中心 + 重建索引 + 离线验收
npm run update:all:slow
```

### 分模块同步

```bash
# 仅同步开发者中心并验收
npm run update:slow

# 仅同步帮助中心并刷新索引
npm run update:help:slow

# 按单个分类同步（例如智能机器人开发）
python3 scripts/sync_developer.py --category 智能机器人开发 --no-prune
```

### 离线完整性验收

```bash
npm run verify
```

## 技术实现

- 纯 Python 3 + `BeautifulSoup4 (lxml)` 解析官方 SSR 结构与 `fetchCnt` 接口，按 `doc_id` 全局去重分发
- 忽略纯空白行差异的内容哈希比对，仅在文档实质内容变化时更新文件，保持 Git 历史干净
- 自动清理官方已下线或迁移目录的旧孤儿文档
- 配套 `scripts/scheduled-sync.sh` 与 systemd 定时器实现定期自动增量同步与推送验收

## 数据统计

<!-- STATS:START -->
| 板块 / 分类 | 说明 | 页面数 |
|------|------|--------|
| 服务端API | 企业自建应用服务端接口 | 738 |
| 客户端API | 小程序、JS-SDK、移动端 SDK、消息推送 | 231 |
| 智能机器人开发 | 智能机器人 API、消息/卡片、wecom-cli、MCP | 83 |
| 快速入门 | 开发入门指南 | 2 |
| 工具与资源 | SDK 下载、加解密库、设计资源 | 7 |
| 附录 | 全局错误码、频率限制、回调与深色模式适配 | 7 |
| 更新日志 | 官方 API 变更记录 | 1 |
| **开发者中心小计** | **企业自建应用开发 + 智能机器人开发** | **1069** |
| 帮助中心 | 企业微信官方帮助中心（18 大中文分类） | 1282 |
| **全库总计** | **开发者中心 + 帮助中心** | **2351** |
<!-- STATS:END -->

## 免责声明

- 本项目仅做文档格式转换和本地化存储，所有内容版权归腾讯/企业微信所有
- 文档内容可能与官方存在时间差，以官方文档为准
- 本项目不提供任何保证，使用风险自负

## License

文档内容版权归腾讯所有。爬取脚本代码以 MIT 协议开源。
