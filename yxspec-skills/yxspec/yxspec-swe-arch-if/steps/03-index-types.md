
> **本步原则**：聚合区禁止手改——§1.1/§1.2/§2 只由 if_index_aggregate 从落盘 IF-MOD 机械渲染，AI 仅编写 §1.3 接口拓扑。追溯断裂（derived_from 缺失）re-spawn 限 1 轮，超限标 unresolved + 接口降级 provider_only + UF 继续（IF-INDEX 仍定版）；zone 三区断言为软断言（差集 + UF + continue）；IG 门部分失败禁止整体回滚（fix-once 两段式）。IF-INDEX + sw-shared-types.md 落盘且追溯闸门 rc=0（或 unresolved + UF）才算完成。

## 会话台账（Step级）

**step 指标台账** —— post 通过后**必须**追加一行（append-only；停步也照记；字段纪律与可选参数见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/ledger-step.py --trace-root project/traceability --stage swe-arch-if --node index-types \
  --action "<策略标识，<capability>/<impl>>" \
  --in <输入规模> --out <产出规模> --skipped <跳过数> --retry <重试数> --error <失败数> \
  --summary "<一句话 + 关键计数>"
```

**gate（前置门控）** —— 本步开始前确认**所需输入**就绪；缺任 → 停步，不得自报完成：

```bash
TRACK="$(cat project/runtime/swe-arch/track_current 2>/dev/null || true)"
EX="project/inputs/extracted/swe-arch${TRACK:+/$TRACK}"
SDIR="project/specs/sw-arch${TRACK:+/$TRACK}"
ARCHDOC="project/specs/sw-arch${TRACK:+/$TRACK}/sw-arch-<SPEC_ID>${TRACK:+-$TRACK}.md"
for p in $SDIR/sw-if $EX/sw-if-plan.json $EX/sw-arch-if-contract.json $EX/mod-swr-mapping.json $SDIR $EX/.spawn; do
  [ -e "$p" ] || { echo "gate: 输入缺失 $p"; exit 1; }
done
echo "gate: 输入就绪（6 项）"
```

**策略：aggregate（IF-INDEX 机械聚合 + 共享类型三区 + IG1~IG7 质量门）** —— 前置门禁 → api-id 分配 →
机械聚合 → AI 补拓扑 → 追溯闸门 → 三区终版 → 质量门。IF-INDEX 结构与 derived_from 硬约束见
`.agents/skills/yxspec-swe-arch-if/rules/index-format.md`；IG 表 + fail_action + 并发部分失败两段式（fix-once·IF-B10）
见 `.agents/skills/yxspec-swe-arch-if/rules/quality-gates.md`；classify/render 失败回滚矩阵见
`.agents/skills/yxspec-swe-arch-if/rules/rollback-matrix.md`；needs_review 升级矩阵见
`.agents/skills/yxspec-swe-arch-if/rules/needs-review-matrix.md`。

**① 前置门禁（rc≠0 停步——含旧 gate_arch_if --gate index-types 判定）**：

```bash
TRACK="$(cat project/runtime/swe-arch/track_current 2>/dev/null || true)"
EX="project/inputs/extracted/swe-arch${TRACK:+/$TRACK}"
SDIR="project/specs/sw-arch${TRACK:+/$TRACK}"
ARCHDOC="project/specs/sw-arch${TRACK:+/$TRACK}/sw-arch-<SPEC_ID>${TRACK:+-$TRACK}.md"
python3 .agents/skills/yxspec-swe-arch-if/scripts/index-types-aggregate.py --mode entry --if-dir $SDIR/sw-if --json
```

**② api-id-plan（首次必跑）**——if_index_aggregate 依赖 `project/inputs/extracted/swe-arch/api-id-allocation.json`，首次生成
IF-INDEX 时该文件不存在：

```bash
TRACK="$(cat project/runtime/swe-arch/track_current 2>/dev/null || true)"
EX="project/inputs/extracted/swe-arch${TRACK:+/$TRACK}"
SDIR="project/specs/sw-arch${TRACK:+/$TRACK}"
ARCHDOC="project/specs/sw-arch${TRACK:+/$TRACK}/sw-arch-<SPEC_ID>${TRACK:+-$TRACK}.md"
python3 .agents/skills/yxspec-swe-arch-if/scripts/scan_arch.py api-id-plan \
  --if-index $SDIR/sw-if/sw-if-<SPEC_ID>-index.md \
  --modules <delta=changed 模块 MOD-NNN:name 逗号分隔> --start 1 \
  --out $EX/api-id-allocation.json --pretty
```

**③ IF-INDEX 机械聚合（单源；rc=1 → 某模块缺 api-id range，补跑 ② 后重聚合）**：

```bash
TRACK="$(cat project/runtime/swe-arch/track_current 2>/dev/null || true)"
EX="project/inputs/extracted/swe-arch${TRACK:+/$TRACK}"
SDIR="project/specs/sw-arch${TRACK:+/$TRACK}"
ARCHDOC="project/specs/sw-arch${TRACK:+/$TRACK}/sw-arch-<SPEC_ID>${TRACK:+-$TRACK}.md"
python3 .agents/skills/yxspec-swe-arch-if/scripts/if_index_aggregate.py \
  --if-dir $SDIR/sw-if \
  --plan $EX/sw-if-plan.json \
  --contract $EX/sw-arch-if-contract.json \
  --allocation $EX/api-id-allocation.json \
  --spec <SPEC_ID> --out $SDIR/sw-if/sw-if-<SPEC_ID>-index.md
```

§1.1/§1.2/§2 由落盘 IF-MOD md（单一事实源）机械渲染——**聚合区禁止手改**（消除 AI 重读全部 IF-MOD
从零拼索引的重算与漂移）。**AI 仅编写 §1.3 接口拓扑**：基于 contract.cross_module_contract.dependencies
绘制 Mermaid，替换 `<!-- AI:TOPOLOGY -->` 占位（节点标签 MOD-NNN_模块名，换行用 `<br/>`）。
retain 模块在 §2 引用基线（`接口定义见基线`）不生成链接——**retain 的 IF 面表达就在本步 INDEX**，
不在 ifmod 步产物。

**④ done_check 追溯闸门（IF-B9 零阻塞）**：

```bash
TRACK="$(cat project/runtime/swe-arch/track_current 2>/dev/null || true)"
EX="project/inputs/extracted/swe-arch${TRACK:+/$TRACK}"
SDIR="project/specs/sw-arch${TRACK:+/$TRACK}"
ARCHDOC="project/specs/sw-arch${TRACK:+/$TRACK}/sw-arch-<SPEC_ID>${TRACK:+-$TRACK}.md"
python3 .agents/skills/yxspec-swe-arch-if/scripts/if_index_check.py --if-index $SDIR/sw-if/sw-if-<SPEC_ID>-index.md
```

rc=1 → IG3 fail_action：re-spawn 缺追溯的模块 worker 限 1 轮；超限 →
`derived_from=unresolved` + 接口降级 `provider_only` + UF(`traceability_broken`) + continue
（IF-INDEX 仍定版，registry 仍生成）。

**⑤ 共享类型三区终版（classify + render + validate + zone 软断言）**：

```bash
TRACK="$(cat project/runtime/swe-arch/track_current 2>/dev/null || true)"
EX="project/inputs/extracted/swe-arch${TRACK:+/$TRACK}"
SDIR="project/specs/sw-arch${TRACK:+/$TRACK}"
ARCHDOC="project/specs/sw-arch${TRACK:+/$TRACK}/sw-arch-<SPEC_ID>${TRACK:+-$TRACK}.md"
python3 .agents/skills/yxspec-swe-arch-if/scripts/scan_arch.py shared-types-classify \
  --plan $EX/sw-if-plan.json \
  --contract $EX/sw-arch-if-contract.json \
  --src-root project/source/app_src \
  --out $EX/sw-shared-types-classify.json --spec-id <SPEC_ID> --pretty
python3 .agents/skills/yxspec-swe-arch-if/scripts/index-types-aggregate.py --mode shared-types \
  --classify-json $EX/sw-shared-types-classify.json \
  --template .agents/skills/yxspec-swe-arch-if/templates/sw-shared-types.md.tpl \
  --out $SDIR/sw-shared-types.md --json
python3 .agents/skills/yxspec-swe-arch-if/scripts/scan_arch.py shared-types-validate \
  --sw-shared-types $SDIR/sw-shared-types.md \
  --sw-shared-types-classify $EX/sw-shared-types-classify.json
python3 .agents/skills/yxspec-swe-arch-if/scripts/if_zone_assert.py --classify-json $EX/sw-shared-types-classify.json
```

三区：`new_definitions[]`（源码未定义需新增，核心产出）/ `existing_shared_types[]`（已定义仅索引）/
`upstream_gaps[]`（上游缺口）。classify 失败 → UF(`shared_types_classify_error`) + continue（不渲染）；
render 失败 → UF(`shared_types_render_error`) + continue（不覆盖）；zone 断言 rc=1 → 软断言
IF-B3：差集写 sw-shared-types-diff.json + UF(`shared_types_zone_mismatch`) + continue；
upstream_gaps 非空 → 台账追加回写指引（上游反馈创建，stage swe_arch，type message_bus_missing）。

**⑥ 质量门 IG1~IG7**（逐门跑，失败处置按 quality-gates 表 fail_action 字面执行）：

```bash
TRACK="$(cat project/runtime/swe-arch/track_current 2>/dev/null || true)"
EX="project/inputs/extracted/swe-arch${TRACK:+/$TRACK}"
SDIR="project/specs/sw-arch${TRACK:+/$TRACK}"
ARCHDOC="project/specs/sw-arch${TRACK:+/$TRACK}/sw-arch-<SPEC_ID>${TRACK:+-$TRACK}.md"
python3 .agents/skills/yxspec-swe-arch-if/scripts/scan_arch.py sw-if-plan-validate --plan $EX/sw-if-plan.json --pretty
python3 .agents/skills/yxspec-swe-arch-if/scripts/scan_arch.py api-id-validate --if-index $SDIR/sw-if/sw-if-<SPEC_ID>-index.md \
  --if-dir $SDIR/sw-if --sw-if-plan $EX/sw-if-plan.json --pretty
python3 .agents/skills/yxspec-swe-arch-if/scripts/scan_arch.py gate-check \
  --sw-arch $ARCHDOC \
  --sw-srs "project/specs/sw-srs/sw-srs-*.md" \
  --swe-review "project/specs/sw-srs/review-swe_analysis-*.md" \
  --if-index $SDIR/sw-if/sw-if-<SPEC_ID>-index.md --if-dir $SDIR/sw-if \
  --framework-preview $EX/sw-arch-framework-preview.md \
  --mapping $EX/mod-swr-mapping.json \
  --arch-if-contract $EX/sw-arch-if-contract.json --pretty
python3 .agents/skills/yxspec-swe-arch-if/scripts/scan_arch.py layout-check --spec <SPEC_ID> --phase post-if --strict --pretty
```

部分失败禁止整体回滚（fix-once 两段式）；超 1 轮未过 → 失败子集 `ig_persistent_fail=true` +
UF(`ig_persistent_fail`) + continue 到 registry 步（registry 按 IF-B11 降级处理）。

> 幂等：`project/specs/sw-arch/sw-if/sw-if-<SPEC_ID>-index.md` 与 `project/specs/sw-arch/sw-shared-types.md`
> 均已存在且 ④⑥ rc=0 → 本步自跳；IF-MOD 有变更 → 删 INDEX 重跑本步（聚合区永不手改）。

**post（后置门控）** —— 本步完成后确认**产出物**落盘；缺任 → 停步重做，不得自报完成：

```bash
TRACK="$(cat project/runtime/swe-arch/track_current 2>/dev/null || true)"
EX="project/inputs/extracted/swe-arch${TRACK:+/$TRACK}"
SDIR="project/specs/sw-arch${TRACK:+/$TRACK}"
ARCHDOC="project/specs/sw-arch${TRACK:+/$TRACK}/sw-arch-<SPEC_ID>${TRACK:+-$TRACK}.md"
for p in $SDIR/sw-if $SDIR/sw-shared-types.md; do
  [ -e "$p" ] || { echo "post: 产物缺失 $p"; exit 1; }
done
echo "post: 产物就绪（2 项）"
```

**step 快照（全局回溯点）** —— post 通过后把**本步产物**单独提交并打快照 tag（幂等/非仓不停步；回溯用法见总纲 §步协议）：

```bash
TRACK="$(cat project/runtime/swe-arch/track_current 2>/dev/null || true)"
EX="project/inputs/extracted/swe-arch${TRACK:+/$TRACK}"
SDIR="project/specs/sw-arch${TRACK:+/$TRACK}"
ARCHDOC="project/specs/sw-arch${TRACK:+/$TRACK}/sw-arch-<SPEC_ID>${TRACK:+-$TRACK}.md"
python3 project/traceability/mounts/scripts/snapshot-git-checkpoint.py --trace-root project/traceability --stage swe-arch-if \
  --node index-types --outputs "$SDIR/sw-if $SDIR/sw-shared-types.md" --repo "" \
  --tag True --tag-prefix "yxspec"
```

**失败埋点（on-failure 协议）** —— 本步**任何失败先记 fault 再停步**（不记就停 = 丢现场；severity/字段纪律与可选参数见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/fault-capture.py record --trace-root project/traceability --stage swe-arch-if \
  --node index-types --phase <gate|execute|post|dispatch|other> \
  --category <gate_missing_input|exec_error|post_missing_output|contract_mismatch|env_dep|prose_ambiguity|other> \
  --rc <失败命令退出码，机械抄> --repro "<可重放的失败命令行，机械抄>" \
  --evidence "<错误输出头几行/缺失路径，机械抄>"
```

> 本步收尾（台账/快照/埋点）按总纲「## 步协议」执行，收尾命令在同一轮响应中一并提交；未按协议收尾 = 本步未完成。
