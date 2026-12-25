# scripts/ops —— 共享脚本副本（[yxspec 副本]）

原型：源技能随包镜像的共享脚本（`skills/yxspec/yxspec-swe-coding-verify/scripts/`，旧仓 `.claude/scripts/`
多命令共用：plan / do / verify / verify-pc）。本目录副本服务于 `log-verify 步（log-verify/hil 策略：三判定规则 + G1/G2/C4/S1/M1/M2）`，除头部溯源注释与日志目录候选适配外逐字同源。

- `coding_batch.py` —— 批次目录反查（`current-batch`，全 stage 各步批次定位单源）
- `plan_io.py` —— 批次 INDEX / plan frontmatter 读写（`read-index-module` / `write-index-row`，含源 ISS-018 的 module_id 归一修复）
- `verify_sequence.py` —— C4 序列判定（rc 0 pass / 1 partial / 2 broken / 3 regression|stuck_loop）；
  除日志目录候选适配外，含 `[本仓修复]` 规约正则消费侧强校验（非法正则 → `verdict=broken` / rc=2，
  防 `safe_compile` 静默吞掉坏正则致 C4 假通过——源 handshake-worker prompt 契约要求消费侧 `re.compile` 强校验）
- `schemas/plan_aliases.json` / `schemas/coding-plan.schema.json` —— `plan_io.py` 的配置依赖
  （`Path(__file__).parent/'schemas'/…`：字段别名/禁字段表、frontmatter 必填字段表）；随源逐字复制，
  缺失时 `plan_io.py` 会静默降级（别名硬校验空转 / 必填校验跳过）
- `helpers/` —— 上述脚本共用（atomic_write / exit_codes / file_lock / module_id / subprocess）

**处置**：主会话统一归位 `core/scripts/ops/` 后本副本退役（红线：单源不重复——同 stage 其它 step 经
`strategy.yaml` 的 config 相对路径引用本目录，不另复制）。
