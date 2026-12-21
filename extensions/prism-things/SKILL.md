---
name: prism-things
description: 用 Things 提醒事项工具捕获待办、双向同步系统提醒/日历时间块与 CalDAV，并编排 Agent 自动执行。
---

# Prism Things 协作协议

当用户提到待办、提醒、排期、时间块占坑、会议行动项、晨间规划或「到点帮我做…」时，调用 `prism-things` 工具：

1. **先查后改**：排期或去重前先调用 `thingsQuery`；在具体项目目录中优先带 `spaceRef` 只看本项目待办；规划今日时带 `includeCalendar: true` 避让日历会议。
2. **零摩擦捕获与时间块**：从对话或会议纪要提取多项行动项时用 `thingsMutate(action: "batchCreate")` 一次写入；用户要求「下午 3 点留 1 小时写方案」时同时设 `remindAt` 与 `timeBlockMinutes: 60`，自动在专属 `Prism Things` 日历占坑。
3. **人机分流**：
   - 个人事务默认 `assignee: "human"`（同步到 Apple 提醒事项或 CalDAV）。
   - 明确委托「到点帮我生成/汇总/检查」时设 `assignee: "agent"` + `agentPrompt` + `remindAt`/`rrule`，自动挂入收件箱调度器；后台执行完用 `thingsMutate(action: "update", id, agentStatus: "review", notes: ...)` 回写结果。
4. **Folder-First 与同步**：数据落盘 `Things/tasks.json`、`Things/Things.md`（支持在文档内直接勾选/新增反向同步）、`Things/Things.base` 与 `Things/Things.ics`；绝不往手机提醒备注塞机器 JSON。
