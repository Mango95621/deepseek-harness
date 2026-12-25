
> **本步原则**：❄ 冻结点必须主会话执行：展示 preview/review 后等用户确认，禁止委派 subagent 代确认、禁止自动跳过；用户笼统词（确认/OK/通过/可以/留空）立即盖章，修改意见 → 改写 preview 后再确认，不盖章不得进入下一步。preview 必须完整模块清单表格（禁省略/「…共 N 个」/TBD），机械渲染列禁手改。盖章前必须核对：裁决依据（user-constraints 逐条落地）、模块清单、SWR 映射、module_action（SRV/HAL evolve 需显式授权）、质量决策 C1~C5、负载分布。

## 会话台账（Step级）

**step 指标台账** —— post 通过后**必须**追加一行（append-only；停步也照记；字段纪律与可选参数见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/ledger-step.py --trace-root project/traceability --stage swe-arch --node freeze \
  --action "<策略标识，<capability>/<impl>>" \
  --in <输入规模> --out <产出规模> --skipped <跳过数> --retry <重试数> --error <失败数> \
  --summary "<一句话 + 关键计数>"
```

**gate（前置门控）** —— 本步开始前确认**所需输入**就绪；缺任 → 停步，不得自报完成：

```bash
TRACK="$(cat project/runtime/swe-arch/track_current 2>/dev/null || true)"
EX="project/inputs/extracted/swe-arch${TRACK:+/$TRACK}"
ARCH="project/specs/sw-arch${TRACK:+/$TRACK}/sw-arch-<spec_id>${TRACK:+-$TRACK}.md"
for p in $EX/mod-swr-mapping.json $EX/swr-impl-candidates.json $EX/swr-impl-symbols.json $EX/baseline-modules.json $EX/code-module-inventory.json; do
  [ -e "$p" ] || { echo "gate: 输入缺失 $p"; exit 1; }
done
echo "gate: 输入就绪（5 项）"
```

**策略：user-confirm（❄ 冻结点一：架构预览与映射冻结，BLOCKING）** —— 质量机械门 → 生成完整 PREVIEW 与
REVIEW → 主会话向用户展示并等待确认 → 盖章。口径/列定义/质量决策 C1~C5 维度见
`project/traceability/mounts/rules/preview-format.md`；冻结交互协议（整体 vs 单项、scope 四项、confirmed_at 捕获）见
`project/traceability/mounts/rules/freeze-protocol.md`。**本步必须主会话执行**（见本步原则：禁委派 subagent、禁自动跳过）。

**① 前置门禁 + 机械统计**（确定性脚本，rc≠0 停步——含旧 gate_arch --gate freeze 判定）：

```bash
TRACK="$(cat project/runtime/swe-arch/track_current 2>/dev/null || true)"
EX="project/inputs/extracted/swe-arch${TRACK:+/$TRACK}"
ARCH="project/specs/sw-arch${TRACK:+/$TRACK}/sw-arch-<spec_id>${TRACK:+-$TRACK}.md"
python3 .agents/skills/yxspec-swe-arch/scripts/freeze-user-confirm.py --mode entry --mapping $EX/mod-swr-mapping.json \
  --preview $EX/sw-arch-framework-preview.md \
  --threshold-m 10 --threshold-h 20 \
  --threshold-u-spread 15 --json
```

rc=2（mapping 缺失 / 无 impl_status）→ 停步回上游；**质量机械门与本门同批核验**（同一 rc 语义）：new/evolve
模块 `quality_decisions` 的 C1~C5 齐全且 answer∈{是,否}，缺失即 rc=2 + stderr 列名单，停步补齐（禁默认）。
`--json` 的模块计数 / 负载分布（`load[]`：`level` 逐模块 N/M/H、`base_level` 原级、`u_spread` + `load_spread`
全局不均）/ 极差直接抄进 PREVIEW（机械列禁手改）。

```bash
TRACK="$(cat project/runtime/swe-arch/track_current 2>/dev/null || true)"
EX="project/inputs/extracted/swe-arch${TRACK:+/$TRACK}"
ARCH="project/specs/sw-arch${TRACK:+/$TRACK}/sw-arch-<spec_id>${TRACK:+-$TRACK}.md"
# 质量决策机械门（旧 mapping-validate --require-arch-complete；与上条同一判据的 canonical 实现）
python3 .agents/skills/yxspec-swe-arch/scripts/freeze_user_confirm_scan_arch.py mapping-validate \
  --mapping $EX/mod-swr-mapping.json --require-arch-complete --pretty
```

**① 续 · 隐性需求承载硬门（软件级隐性需求，文档存在时）** —— 冻结前每条 IMP 必须有承载（`MOD-NNN` 或已登记的 `PROPOSAL-*`），台账不得有未分配或 stale 条目；rc≠0 **硬停**（不是 UF 零阻塞，且不得由编排器自行豁免）：

```bash
TRACK="$(cat project/runtime/swe-arch/track_current 2>/dev/null || true)"
EX="project/inputs/extracted/swe-arch${TRACK:+/$TRACK}"
DOC="project/inputs/baselines/${TRACK}-implicit-swr_srs.md"
[ -e "$DOC" ] || echo "gate: $DOC 缺席 → UF(implicit_swr_srs_missing)，本门跳过"
[ -e "$DOC" ] && python3 .agents/skills/yxspec-swe-arch/scripts/implicit_coverage.py validate \
  --doc "$DOC" --track "$TRACK" --mapping $EX/mod-swr-mapping.json --require-complete
```

proposal 条目计为已承载，但须在 PREVIEW 中逐条列出，由用户在 ④ 冻结点裁决后方可冻结。渲染方式：`python3 .agents/skills/yxspec-swe-arch/scripts/implicit_coverage.py render --track "$TRACK" --mapping $EX/mod-swr-mapping.json --out $EX/implicit-carrier-preview.md`，把其中「提案承载」段粘入 PREVIEW（机械列禁手改）。

**② 生成架构预览（project/inputs/extracted/swe-arch/sw-arch-framework-preview.md，完整表格）**——🚨 必须完整模块清单表格（禁省略 /
「…共 N 个」/TBD）：模块清单表 + 负载分析（机械渲染单源，渲染后粘贴，**禁手改机械列**；AI 仅填
`source_of_truth` / `parent_link` 两处语义占位与 H/U 拆分建议）→ 模块质量决策初判表
（new/evolve 模块 C1~C5，唯一事实源 = mapping `module_catalog[MOD-ID].quality_decisions`，从 JSON 渲染后
粘贴，禁手写表值）→ 口径/列定义/阈值照 `project/traceability/mounts/rules/preview-format.md`。

```bash
TRACK="$(cat project/runtime/swe-arch/track_current 2>/dev/null || true)"
EX="project/inputs/extracted/swe-arch${TRACK:+/$TRACK}"
ARCH="project/specs/sw-arch${TRACK:+/$TRACK}/sw-arch-<spec_id>${TRACK:+-$TRACK}.md"
python3 .agents/skills/yxspec-swe-arch/scripts/freeze_user_confirm_scan_arch.py mapping-preview-render \
  --mapping $EX/mod-swr-mapping.json --pretty          # 模块清单表 + 负载分析（机械列）
python3 .agents/skills/yxspec-swe-arch/scripts/freeze_user_confirm_scan_arch.py quality-decisions-table \
  --mapping $EX/mod-swr-mapping.json --pretty          # C1~C5 初判表（JSON 单源）
```

**③ 生成映射审核清单（project/inputs/extracted/swe-arch/sw-arch-mapping-review.md）**——按 primary 分组列全部已识别 SWR（每条仅
SWR-ID + 标题），从 mapping 渲染后粘贴禁手改；违反映射策略自检的条目补标 `POLICY-CHECK-FAIL`。可选审计：
符号覆盖分歧条目打 `MAPPING-DIVERGENCE` 供冻结点重点审（纯事后审计，不改 mapping）。

```bash
TRACK="$(cat project/runtime/swe-arch/track_current 2>/dev/null || true)"
EX="project/inputs/extracted/swe-arch${TRACK:+/$TRACK}"
ARCH="project/specs/sw-arch${TRACK:+/$TRACK}/sw-arch-<spec_id>${TRACK:+-$TRACK}.md"
python3 .agents/skills/yxspec-swe-arch/scripts/freeze_user_confirm_scan_arch.py mapping-review-render \
  --mapping $EX/mod-swr-mapping.json --pretty
python3 .agents/skills/yxspec-swe-arch/scripts/freeze_user_confirm_scan_arch.py mapping-divergence \
  --mapping $EX/mod-swr-mapping.json --code-inventory $EX/code-module-inventory.json \
  --symbols-json $EX/swr-impl-symbols.json --pretty      # 可选审计打标（覆盖严格高于 AI primary 的条目）
```

**④ ❄ 用户冻结点（BLOCKING，本步完成前置）**——主会话向用户展示审查项（可整体「确认/OK/通过」一键签字，
或单项修改），按序：

1. 裁决依据核对：`project/inputs/extracted/swe-arch/user-constraints.json` 存在则先 Read，逐条核对是否在模块清单/映射/
   module_action 落地；未落地项显式提示。
2. 模块清单（共 N 个：X new + Y evolve + Z retain，取 ① 计数）。
3. SWR 映射（primary/secondary）。
4. module_action 判定（SRV/HAL evolve 需用户显式授权）。
5. 质量决策 C1~C5。
6. 负载分布（任一模块 >20 SWR 须写 `.c` 拆分方案；**负载拆文件不拆模块**（§C.7 全模块通用，协议模块叠加 §C.6 单一归属）；疑似重复模块注合并建议，非 BLOCKING）。

用户笼统词（确认/OK/通过/可以/留空）→ 立即盖章；修改意见 → 改写 preview 后再确认。**未盖章不得进入下一
步（不得 --next）**。

**⑤ 等待期后台预抽契约证据（复用空转窗）**——展示 preview 等待用户确认期间后台启动（不阻塞冻结交互；
`$BASELINE_ARCH` 复用 Gate Check 已绑定的单文件，禁重算）：

```bash
TRACK="$(cat project/runtime/swe-arch/track_current 2>/dev/null || true)"
EX="project/inputs/extracted/swe-arch${TRACK:+/$TRACK}"
ARCH="project/specs/sw-arch${TRACK:+/$TRACK}/sw-arch-<spec_id>${TRACK:+-$TRACK}.md"
python3 .agents/skills/yxspec-swe-arch/scripts/freeze_user_confirm_scan_arch.py contract-evidence-prescan \
  --mapping $EX/mod-swr-mapping.json --baseline-sw-arch "${BASELINE_ARCH:-$(python3 .agents/skills/yxspec-swe-arch/scripts/arch_track_cfg.py --field baseline_doc)}" \
  --code-inventory $EX/code-module-inventory.json --src-root "$(python3 .agents/skills/yxspec-swe-arch/scripts/arch_track_cfg.py --field src_root)" \
  --out $EX/contract-evidence-cache.json --pretty
```

产物（`project/inputs/extracted/swe-arch/contract-evidence-cache.json`）带 mapping sha256 指纹供 contract 阶段消费；指纹失配只对受
影响模块增量重抽。预抽失败 / 无基线 → **零阻塞**：不落 UF，contract 步按完整抽取执行（见 contract 步 ②）。

**⑥ 冻结盖章 + confirmed_at 捕获**：

```bash
TRACK="$(cat project/runtime/swe-arch/track_current 2>/dev/null || true)"
EX="project/inputs/extracted/swe-arch${TRACK:+/$TRACK}"
ARCH="project/specs/sw-arch${TRACK:+/$TRACK}/sw-arch-<spec_id>${TRACK:+-$TRACK}.md"
CONFIRMED_AT=$(python3 .agents/skills/yxspec-swe-arch/scripts/arch_freeze_stamp.py \
  --preview $EX/sw-arch-framework-preview.md --kind mapping)
```

写入 `freeze_status: confirmed` + `confirmed_at` + `confirmed_scope`（module_catalog / module_action /
swr_primary_mapping / quality_decisions 四项）；stdout 回显 confirmed_at（contract 步 if-contract
`--confirmed-at` 复用，同源同一次）。

> 幂等：已冻结（① rc=0 且 ⑥ 已盖章）→ 重入本步自跳（`--mode guard` rc=0 即已冻结），直接 `--next`；
> 反向重入 mapping/impl-judge 的守卫在各自步的 run.py rc=2。解冻走变更管理或显式 `--rebuild`。

**post（后置门控）** —— 本步完成后确认**产出物**落盘；缺任 → 停步重做，不得自报完成：

```bash
TRACK="$(cat project/runtime/swe-arch/track_current 2>/dev/null || true)"
EX="project/inputs/extracted/swe-arch${TRACK:+/$TRACK}"
ARCH="project/specs/sw-arch${TRACK:+/$TRACK}/sw-arch-<spec_id>${TRACK:+-$TRACK}.md"
for p in $EX/sw-arch-framework-preview.md $EX/sw-arch-mapping-review.md; do
  [ -e "$p" ] || { echo "post: 产物缺失 $p"; exit 1; }
done
echo "post: 产物就绪（2 项）"
```

**step 快照（全局回溯点）** —— post 通过后把**本步产物**单独提交并打快照 tag（幂等/非仓不停步；回溯用法见总纲 §步协议）：

```bash
TRACK="$(cat project/runtime/swe-arch/track_current 2>/dev/null || true)"
EX="project/inputs/extracted/swe-arch${TRACK:+/$TRACK}"
ARCH="project/specs/sw-arch${TRACK:+/$TRACK}/sw-arch-<spec_id>${TRACK:+-$TRACK}.md"
python3 project/traceability/mounts/scripts/snapshot-git-checkpoint.py --trace-root project/traceability --stage swe-arch \
  --node freeze --outputs "$EX/sw-arch-framework-preview.md $EX/sw-arch-mapping-review.md" --repo "" \
  --tag true --tag-prefix "yxspec"
```

**失败埋点（on-failure 协议）** —— 本步**任何失败先记 fault 再停步**（不记就停 = 丢现场；severity/字段纪律与可选参数见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/fault-capture.py record --trace-root project/traceability --stage swe-arch \
  --node freeze --phase <gate|execute|post|dispatch|other> \
  --category <gate_missing_input|exec_error|post_missing_output|contract_mismatch|env_dep|prose_ambiguity|other> \
  --rc <失败命令退出码，机械抄> --repro "<可重放的失败命令行，机械抄>" \
  --evidence "<错误输出头几行/缺失路径，机械抄>"
```

> 本步收尾（台账/快照/埋点）按总纲「## 步协议」执行，收尾命令在同一轮响应中一并提交；未按协议收尾 = 本步未完成。
