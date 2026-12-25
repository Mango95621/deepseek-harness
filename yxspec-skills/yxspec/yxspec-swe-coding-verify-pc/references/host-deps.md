# 宿主依赖清单（host_supply=off，teamai 样式）

worker 提词与依赖脚本已收编进包（prompts/ 与 scripts/）；以下为真外部依赖，
工作区按名自备（步骤首段依赖门缺失即停）：

- `工程编码规则文档`
- `.claude/skills/pc-verify/SKILL.md`
- `.claude/skills/pc-verify/references/sim-contract.md`
- `.claude/tools/pc-verify/SKILL.md`
- `.claude/tools/pc-verify/_smoke_test.sh`
- `.claude/tools/pc-verify/check_params_compat.py`
- `.claude/tools/pc-verify/crash_signature.py`
- `.claude/tools/pc-verify/init_pc_verify.sh`
- `.claude/tools/pc-verify/pc_assert_audit.py`
- `.claude/tools/pc-verify/pc_build_check.py`
- `.claude/tools/pc-verify/pc_gate_tour.py`
- `.claude/tools/pc-verify/pc_gate_visualize.py`
- `.claude/tools/pc-verify/pc_log_search.py`
- `.claude/tools/pc-verify/pc_migrate_check.py`
- `.claude/tools/pc-verify/pc_pos_gate.py`
- `.claude/tools/pc-verify/pc_req_trace.py`
- `.claude/tools/pc-verify/pc_run.py`
- `.claude/tools/pc-verify/pc_smoke_run.py`
- `.claude/tools/pc-verify/pc_snapshot_run.py`
- `.claude/tools/pc-verify/pc_visual_check.py`
- `.claude/tools/pc-verify/pc_visual_diff.py`
- `.claude/tools/pc-verify/pos_gate_dashboard.html`
- `.claude/tools/pc-verify/spec_loader.py`
