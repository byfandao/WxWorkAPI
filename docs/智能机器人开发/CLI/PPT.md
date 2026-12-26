---
title: "PPT"
source: "https://developer.work.weixin.qq.com/document/path/101902"
last_update: "2026/12/11"
crawl_date: "2026-12-26"
---

# PPT

提供幻灯片/PPT 文档的页面管理、内容读写、样式与设计契约等能力

> 使用前需在机器人管理后台授权「**文档**」能力权限，授权方式参考开发前必读 — 能力授权。

## 命令说明

| 命令 | 说明 |
| --- | --- |
| wecom-cli slide designs get | 读取当前文档已持久化的 DESIGN.md 设计契约 |
| wecom-cli slide designs update | 持久化 AI 产出的 DESIGN.md 到当前文档（TTL 24h） |
| wecom-cli slide get | 获取演示文稿元数据（幻灯片总数、有序 slide_ids、幻灯片尺寸） |
| wecom-cli slide images upload | 上传文件到文档，得到 url |
| wecom-cli slide pages add | 在演示文稿中插入一张新幻灯片 |
| wecom-cli slide pages addjsx | 通过 JSX 代码生成一页幻灯片并插入到指定位置 |
| wecom-cli slide pages delete | 删除指定位置的幻灯片 |
| wecom-cli slide pages get | 获取幻灯片上所有形状的摘要信息和动画列表 |
