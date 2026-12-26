# ops 共享操作（宿主工具）

原随包脚本副本已退役；多命令共用（plan / do / verify / verify-pc）的操作由宿主工具提供，
服务于 `report 步（report/mark-verified 策略：门控 + 报告 + 残留追踪）`：

- `yxspec_swe_coding_batch` —— 批次目录反查（`command: 'current-batch'`）
- `yxspec_swe_plan_io` —— plan frontmatter 反查（`command: 'read-index-module'`：unresolved[] / resolution[]）
- `yxspec_swe_pipeline_state` —— fix_history 账本读取（`pipeline_state.json.modules.<id>.fix_history[]`）

**处置**：旧随包脚本副本退役，相关操作统一走宿主工具（红线：单源不重复）。
