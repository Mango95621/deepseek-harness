# ops 共享操作（宿主工具）

原随包脚本副本已退役；多命令共用（plan / do / verify / verify-pc）的操作由宿主工具提供，
服务于 `log-verify 步（log-verify/hil 策略：三判定规则 + G1/G2/C4/S1/M1/M2）`：

- `yxspec_swe_coding_batch` —— 批次目录反查（`command: 'current-batch'`，全 stage 各步批次定位单源）
- `yxspec_swe_plan_io` —— 批次 INDEX / plan frontmatter 读写（`read-index-module` / `write-index-row`，含源 ISS-018 的 module_id 归一修复）
- `yxspec_swe_verify_sequence` —— C4 序列判定（rc 0 pass / 1 partial / 2 broken / 3 regression|stuck_loop）；
  含 `[本仓修复]` 规约正则消费侧强校验（非法正则 → `verdict=broken` / rc=2，
  防静默吞掉坏正则致 C4 假通过——源 handshake-worker prompt 契约要求消费侧 `re.compile` 强校验）

**处置**：旧随包脚本副本退役，相关操作统一走宿主工具（红线：单源不重复）。
