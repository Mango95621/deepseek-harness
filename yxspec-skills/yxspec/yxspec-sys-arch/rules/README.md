# sys-arch 命令级共享资产

## rules/SYS-AQ-rules.yaml

SYS.3 质量门规则（旧仓 `templates/SYS-AQ-rules.yaml` 迁入）：规则正文与源件 byte-faithful；
头部 `references` 指回本命令 cell 的 `templates/sys-arch.md.tpl`（源件同值，旧版曾写本仓不存在的
`templates/md/SYS-ARCH.md.tpl` + `templates/rules/sys/quality-gate-actions.yaml` 悬空引用）；
`gate_summary` 计数按 yaml 规则实况＝**26 blocking + 3 advisory + AQ-00 数据源前置门**（源件写
22 blocking / 5 advisory / `PASS_count / 27`，与其 29 条规则实况不符，属源侧笔误）。
AQ-00~AQ-29 逐项门控定义 + 综合评级判定（completed / completed_with_warnings / blocked）。
被 arch-spawn 的 Worker（自检）与 arch-verify（独立复核）共同消费——同一份规则两种口径，避免双源漂移。

## templates/sys-arch.md.tpl

SYS-ARCH 产出模板（旧仓原样迁入）：§1~§8 全部章节结构 + AI_FILL 来源锚标注。
Worker 生成正文严格按此模板结构，章节不得缺失/合并/重命名。
