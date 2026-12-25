# scripts/ops —— 共享脚本副本（[yxspec 副本]）

原型：源技能随包镜像的共享脚本（`skills/yxspec/yxspec-swe-coding-verify/scripts/`，旧仓 `.claude/scripts/`
多命令共用：plan / do / verify / verify-pc）。本目录副本服务于 `report 步（report/mark-verified 策略：门控 + 报告 + 残留追踪）`，除头部溯源注释外逐字同源。

- `coding_batch.py` —— 批次目录反查（`current-batch`）
- `plan_io.py` —— plan frontmatter 反查（`read-index-module`：unresolved[] / resolution[]）
- `pipeline_state.py` —— fix_history 账本读取（`pipeline_state.json.modules.<id>.fix_history[]`）
- `schemas/plan_aliases.json` / `schemas/coding-plan.schema.json` —— `plan_io.py` 的配置依赖
  （`Path(__file__).parent/'schemas'/…`：字段别名/禁字段表、frontmatter 必填字段表）；随源逐字复制，
  缺失时 `plan_io.py` 会静默降级（别名硬校验空转 / 必填校验跳过）
- `helpers/` —— 上述脚本共用（atomic_write / exit_codes / file_lock / module_id / subprocess）

**处置**：主会话统一归位 `core/scripts/ops/` 后本副本退役（红线：单源不重复——同 stage 其它 step 经
`strategy.yaml` 的 config 相对路径引用本目录，不另复制）。
