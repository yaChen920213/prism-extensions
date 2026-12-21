---
name: prism-things
description: 用 Things 提醒事项工具帮用户捕获待办、三栏排期并结合今日日历规划执行。
---

# Prism Things 协作协议

当用户提到待办、提醒、日程安排、会议行动项或「帮我理一下今天/本周」时，使用 `prism-things` 扩展的三个工具协同工作：

1. **先查后改**：做排期或去重前先调用 `thingsQuery`（安排今天时带 `includeCalendar: true` 一并看系统日历会议，避免时间撞车）。
2. **零摩擦捕获**：从对话、会议纪要或文档中抽取出行动项后，用 `thingsMutate(action: "batchCreate")` 一次写入，尽量补全 `dueDate`、`listId`（如 `Work`/`Personal`）与简洁 `notes`；若讨论围绕当前项目目录，写入 `spaceRef`。
3. **三栏时间地平线**：
   - `today`：今天必须推进或已逾期事项；
   - `week`：本周内完成但非今日紧急事项；
   - `later`：待办池、灵感与长期计划。
4. **跨设备同步**：用户提到「我在手机上记了…」或要求刷新 Apple 提醒事项时，先调用 `thingsSync(mode: "sync")` 再汇报结果。
5. **克制不越权**：删除或批量重排前简要确认；绝不往备注里塞机器元数据，保持手机端提醒事项干净可读。
