# 空白会话在打开文件时"长出"内容区，而不是新建会话或占用右栏

2026-12-07 决定：用户在**空白会话**（欢迎页 / `data-content-phase` 为 `hero` 或 `settling`）里点文件时，文件插件先调 `ensureEditorArea()` 给 Conversation 注册并激活一个**视图活动目标**（`devtools-files-area`，builder 恒返回 `true`）。平台的 `conversationPhase` 因此从 `blank` 算成 `active`：标题栏、页签条、composer 一起出现，`conversation.view` 开始渲染，「编辑器」页签照常开在中间内容区。不新建会话、不替用户发消息、不收起右栏。长不出来（没有 `uiConversation`、后台会话）或右栏全屏时，退回平台官方资源页签；连 `openResource` 注入面都没有时，才在面板内联兜底。

## 为什么

- 平台在空白会话直接 `return null`（`DefaultConversationViews`），`conversation.view` 根本不挂 —— `openFile()` 注册得再成功也没人画，用户看到的是"点文件没反应"。
- 平台的 `conversationPhase` 已经把"**有活动的 view target**"算作 active（`activeTargets.size > 0`），这是官方留给视图的扩展点，不需要改平台。
- 右栏是开发面板的唯一入口：任何把中间区换成**全局面板**（`main` slot + `selectPanel`）的方案都会让右栏轨道关闭，用户明确否掉。
- 心跳式"自动新建会话再打开"解决不了问题：新建的会话同样是 `blank`（没有 `turn/start`），要让它有内容只能替用户发一条消息（跑一轮 agent、花 token、可能改文件/弹审批、污染会话列表），副作用远大于收益。

## Considered Options

- **自动新建会话 + 自动发第一条消息**：能变出真对话，但每次点文件都触发一轮 agent；会切走当前会话、右栏换成新会话的默认页、并可能让 agent 与编辑器并发修改同一文件。否。
- **全宽 `main` 全局面板承载编辑器**（插件页 / 自动化页的做法）：技术上可行，但 `activePanelId !== null` 时平台会 `closeRightbar()`，开发面板（文件树）消失；用户明确否掉。
- **右栏再开一个资源页签（官方文档预览）**：保右栏、改动最小，但只读；作为**回退**保留，不作为主路径。
- **激活视图活动目标让会话长出内容区（采纳）**：不新建会话、不发消息、不碰右栏；代价是空白会话的布局从欢迎页切成 active。

## Consequences

- 空白会话的布局会变：欢迎页（居中 composer）变成对话布局（composer 落到底部、页签条出现）。这是用户要的"有对话区域"，但欢迎页的视觉会消失。
- 平台的 active 集合是**单调**的：长出之后本次页面生命周期内不会再缩回去（关掉全部文件剩一个空对话）。要还原只能刷新页面；平台没有公开的"取消 active"入口。
- 只对**屏幕上**的会话生效（`uiConversation.binding(sessionId)` 对后台会话抛错）；拿不到时 `ensureEditorArea()` 返回 `false`，调用方退回资源页。
- `uiConversation` 作为**可选**依赖（动态 `ctx.inject`），缺了它文件面板照常工作，只是没有"长出内容区"这条增强。
- 同一份能力由 `openFile()` 统一触发（文件树、搜索结果、Problems、Markdown 链接、终端链接都走它），不是只修文件树的单击。
- 平台 `data-content-phase` 只写 `settling | hero | active`，`'blank'` 是 shell 内部值、永不落 DOM —— 选路必须判"是不是 active"，这次把这条写进了测试矩阵，防止再按 `'blank'` 写死。
