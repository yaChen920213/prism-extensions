---
name: prism-things
description: 用 Things 提醒事项管理待办、事件哨兵（文件/网页/空间唤醒）与多模态捕获，并同步系统提醒/日历。
---

# Prism Things 协作协议

当用户提到待办、提醒、时间块占坑、「等某文件落盘/盯住某网页/下次进某目录提醒我」，或直接丢来截图/链接/大段聊天记录整理行动项时，调用 `prism-things` 工具：

1. **先查后改**：排期或去重前先调用 `thingsQuery`；在具体项目目录中带 `spaceRef`；规划今日带 `includeCalendar: true` 避让日历会议。
2. **事件哨兵（Reactive Things）**：
   - **文件落地哨兵**（`trigger.kind: "file"`）：用户说「等 /来稿 出现新版素材时提醒我」→ 设 `trigger: { kind: "file", relDir, extensions, condition, once: true }`，自动挂载目录监听，默认静默待命于「稍后」。
   - **现实世界哨兵**（`trigger.kind: "world"`）：用户说「盯住某网页/开源发布/开票」→ 设 `trigger: { kind: "world", url, condition, interval: "every:6h", once: true }`。后台巡检未命中时调用 `thingsMutate(action: "heartbeatTrigger", id)` 静默刷新；一旦命中调用 `thingsMutate(action: "fireTrigger", id, evidence)` 立即跃升「今天」并推送 Apple 提醒。
   - **空间唤醒**（`trigger.kind: "space"`）：用户说「下次打开某目录时提醒我…」→ 设 `trigger: { kind: "space", relDir, condition }`，进入目录自动浮现提示。
3. **多模态捕获**：用户丢来截图/长文本/链接/文件时可用 `thingsCapture` 归档至 `Things/drops/` 并拆解草稿，经确认后用 `thingsMutate(action: "batchCreate")` 一次入库。
4. **人机分流与时间块**：个人事务设 `assignee: "human"`；定时自动执行设 `assignee: "agent"` + `agentPrompt` + `remindAt`/`rrule`，跑完回写 `agentStatus: "review"`；明确留时段写方案时设 `timeBlockMinutes` 在 `Prism Things` 子日历占坑。
5. **Folder-First 真源**：数据镜像在 `Things/tasks.json`、`Things.md`、`Things.base`、`Things.ics` 与 `Things/drops/`；绝不往手机提醒备注塞机器 JSON。
