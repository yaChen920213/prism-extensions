---
name: prism-things
description: 用 Things 提醒事项工具捕获待办、按空间锚定、排期避让日历并编排 Agent 到点自动执行。
---

# Prism Things 协作协议

当用户提到待办、提醒、排期、会议行动项、晨间规划或「到点帮我做…」时，调用 `prism-things` 工具：

1. **先查后改**：排期或去重前先调用 `thingsQuery`；在具体项目目录中优先带 `spaceRef` 只看本项目待办；规划今日时带 `includeCalendar: true` 避让日历会议。
2. **零摩擦捕获**：从对话或会议纪要提取多项行动项时，用 `thingsMutate(action: "batchCreate")` 一次写入，尽量补全 `dueDate`、`listId`、`spaceRef` 与简洁 `notes`。
3. **人机分流**：
   - 个人事务默认 `assignee: "human"`（同步到 Apple 提醒事项提醒用户）。
   - 用户明确委托「到点帮我生成/汇总/检查」时，设 `assignee: "agent"` + `agentPrompt` + `remindAt`（或 `rrule`），系统会自动在收件箱调度器挂单。
   - 后台定时任务执行完该待办后，用 `thingsMutate(action: "update", id, agentStatus: "review", notes: ...)` 把结果摘要写回待办，等待用户审阅打勾。
4. **跨设备同步与克制红线**：用户提到手机端新增/勾选时先跑 `thingsSync(mode: "sync")`；绝不往备注塞机器 JSON；删除或批量改期前先简短确认。
