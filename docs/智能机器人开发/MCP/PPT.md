---
title: "PPT"
source: "https://developer.work.weixin.qq.com/document/path/101974"
last_update: "2026/12/11"
crawl_date: "2026-12-26"
---

# PPT

> 使用前需在机器人管理后台授权「**文档**」能力权限，授权方式参考开发前必读 — 能力授权。

## 工具说明

| 工具 | 说明 |
| --- | --- |
| slide_designs_get | 读取当前文档已持久化的 DESIGN.md 设计契约 |
| slide_designs_update | 持久化 AI 产出的 DESIGN.md 到当前文档（TTL 24h） |
| slide_get | 获取演示文稿元数据（幻灯片总数、有序 slide_ids、幻灯片尺寸） |
| slide_images_upload | 上传文件到文档，得到 url |
| slide_pages_add | 在演示文稿中插入一张新幻灯片 |
| slide_pages_addjsx | 通过 JSX 代码生成一页幻灯片并插入到指定位置 |
| slide_pages_delete | 删除指定位置的幻灯片 |
| slide_pages_get | 获取幻灯片上所有形状的摘要信息和动画列表 |
