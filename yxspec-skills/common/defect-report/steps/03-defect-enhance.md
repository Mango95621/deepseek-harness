
> **本步原则**：增强必经确定性补丁协议（源硬约束逐字）：补丁只能由 generate_enhancement_patches.py 生成，**禁止**手写 patch、禁止用临时 Python/脚本/自由文本增强器替代、禁止直接改写 Markdown；唯一允许的人工介入是**编辑对应 shard JSON 里的 replacement**（脚本分类与实际情况不符时），再重新 apply——不得绕过生成器从头手写全部 patch。锚点完备是完成判据——所有 DEF report 必须完成两个 def.* 锚点（def.summary.responsibility / def.location.statement）增强，summary 必须完成五个 batch.* 锚点增强；缺任一锚点不得报告「完成」。增强内容固定三行结构（判定:/证据:/下一步:），证据必须引用 def-ctx 字段或 report §3/§4/§5 事实，不得空泛。过程文件不是交付物——校验通过后批次目录下 enhancement*.json 必须清零（remaining=0），正式交付禁止保留。失败降级（源表逐字）：生成器 rc≠0 → 查 def-ctx.defects[] 完整性，数据缺失则回退 defect-context 步补全，脚本异常则跳过增强并在产出中标注「AI增强: failed — 脚本异常」，仍允许进入下游；部分 shard 应用失败 → 已成功 shard 保留，仅对失败 shard 重新生成并 apply，仍失败则跳过该 shard 并标注未增强锚点。校验失败必须修复增强内容或回退锚点修改，不得带病进入下游闭环。

## 会话台账（Step级）

**step 指标台账** —— post 通过后**必须**追加一行（append-only；停步也照记；字段纪律与可选参数见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/ledger-step.py --trace-root project/traceability --stage defect-report --node defect-enhance \
  --action "<策略标识，<capability>/<impl>>" \
  --in <输入规模> --out <产出规模> --skipped <跳过数> --retry <重试数> --error <失败数> \
  --summary "<一句话 + 关键计数>"
```

**gate（前置门控）** —— 本步开始前确认**所需输入**就绪；缺任 → 停步，不得自报完成：

```bash
for p in project/inputs/extracted/defect-report/def-ctx.json project/tests/defect-reports; do
  [ -e "$p" ] || { echo "gate: 输入缺失 $p"; exit 1; }
done
echo "gate: 输入就绪（2 项）"
```

**策略：patches（增强锚点确定性定稿）** —— 把 report.md 的「责任归属特别说明」「显著声明」两处与 summary 的五处聚合章节，从脚本占位正文变成**有证据的定稿判断**。全程走确定性补丁协议：**生成 → 应用 → 校验 → 清零**，AI 不直接写 Markdown。

```bash
python3 project/traceability/mounts/scripts/enhance-patches.py \
  --batch-summary-glob "project/tests/defect-reports/*/defect-summary-*.md" \
  --shard-size 10 \
  --gen-failure-policy degrade \
  --out project/inputs/extracted/defect-report/enhance-status.json --context project/inputs/extracted/defect-report/def-ctx.json --json
# 显式批次目录（默认按 glob 取最新，一般不需要）：追加 --batch-dir <批次目录>
# 仅重应用某个（人工改过的）分片：追加 --patch-file <batch>/enhancement-patches-001.json
```

**① 批次定位**：`--batch-dir` 给空串时（上面命令块默认值），按 `project/tests/defect-reports/*/defect-summary-*.md` 取**最新**一份 `defect-summary-*.md` 的父目录（`<imei>_<ts>/`，批次名含数字前缀，字典序即时序）。定位不到 = rc=1 停步（先完成 `defect-report-gen` 步）。

**② 生成补丁（强制确定性脚本）**：`project/traceability/mounts/scripts/generate_enhancement_patches.py` 读批次 `def-ctx.json` + 每个 DEF 的 `report.md` §1/§3/§4/§5 与追溯字段，产出 `enhancement-patches-001.json ~ -00N.json`（单片 ≤ `10` 个 DEF；**每个 shard 都同时含** per-DEF 两个锚点与 summary 五个锚点，故 apply 任一片即可获得完整增强）。schema 见 `project/traceability/mounts/references/enhancement-patches.schema.json`（7 个锚点枚举；`def.*` 锚点强制 `evidence_refs` 非空 + replacement 含 `判定:…证据:…下一步:` 三行），样板见 `project/traceability/mounts/references/enhancement-patches.example.json`。

**③ 应用**：`project/traceability/mounts/scripts/apply_enhancement_patches.py` **只**做两件事——替换 `<!-- enhance:begin id=… -->…<!-- enhance:end -->` 之间的正文、把章节标题从「（AI 增强占位）」同步为定稿态。它**绝不重写**锚点以外的任何内容（`## 基本信息` / `## 统计概览` / `## 缺陷清单` 等不可变标记逐字比对，数量变化即拒绝应用）。

**④ 校验定稿（完成判据）**：`project/traceability/mounts/scripts/verify_defect_enhancement.py --require-enhanced` 逐项判定——每个 DEF 的两个锚点（`def.summary.responsibility` / `def.location.statement`）与 summary 的五个锚点（`batch.common_observations` / `uncertainties` / `priority_order` / `non_def_cases` / `methodology`）都必须已定稿（无「AI 增强占位」「待补充」残留），且 def.* 锚点含具体证据引用。**缺任一锚点不得报告「完成」**；rc≠0 → 停步上报：修复增强内容或回退锚点修改后重跑本步（**不得带病进入下游闭环**）。

**⑤ 过程文件清零（硬门禁）**：校验通过后删除批次下全部 `enhancement*.json` 与私有增强脚本，并复算断言 `remaining=0`。`enhancement-patches-*.json` **不是最终交付物**，正式交付的批次目录必须无该文件；残留即 rc=1 停步。最终输出须含 `AI增强: verified` 与 `增强过程文件清理: deleted=N, remaining=0`（源 Step 0.6.6 逐字）。源 wrapper 的两个**仅调试**开关 `--no-cleanup-patches`（保留 patch JSON）与 `--skip-enhancement-verify`（跳过校验）已退役：本命令内校验与清零是**无条件硬门禁**，不提供绕过入口（源 SKILL 亦写明 `--no-cleanup-patches` 仅调试可用、正式交付禁止使用）。

**⑥ 人工覆盖的唯一合法通道**：脚本分类与实际情况不符时，**编辑对应 shard JSON 里的 `replacement`**（并按 schema 补 `evidence_refs`），再重跑本步（`--patch-file <该 shard>`）；**禁止**绕过 `project/traceability/mounts/scripts/generate_enhancement_patches.py` 从头手写全部 patch，**禁止**用临时脚本或自由文本增强器替代，**禁止**直接改写 Markdown 锚点区。

**⑦ 失败降级（源 Step 0.6.4 表逐字）**：

| 场景 | 处理方式 |
|---|---|
| 生成器 rc≠0 | 1. 检查 `def-ctx.json` 的 `defects[]` 字段完整性；2. 数据缺失 → 回退 `defect-context` 步补全；3. 脚本异常 → 跳过增强，产出标注 `AI增强: failed — 脚本异常`，仍允许进入下游（`gen_failure_policy: degrade`，默认；要停步改 `stop`） |
| 部分 shard 应用失败 | 已成功应用的 shard 保留；仅对失败 shard 重新生成并 apply；仍失败则跳过该 shard，summary 中标注未增强锚点（`enhance_status.json` 的 `apply_failed[]` 落痕） |

> **幂等**：重跑本步会重新生成同名分片并覆盖应用（apply 对已定稿锚点重复替换结果一致）；`project/inputs/extracted/defect-report/enhance-status.json` 覆盖写为最新一轮计数与判定。
> **AI 的三行内容口径**：`判定: <app_code / test_case / uncertain>，confidence=<high|medium|low>` / `证据: <引用 def-ctx 字段 + report §3/§4/§5 关键事实>` / `下一步: <补证 / 环境复测 / 测试资产修订 / 模块修复>`（源 Step 0.6.4 逐字）。根因在代码的 DEF 由下游缺陷反馈闭环转上游反馈，本步不下修复结论。

**post（后置门控）** —— 本步完成后确认**产出物**落盘；缺任 → 停步重做，不得自报完成：

```bash
for p in project/inputs/extracted/defect-report/enhance-status.json; do
  [ -e "$p" ] || { echo "post: 产物缺失 $p"; exit 1; }
done
echo "post: 产物就绪（1 项）"
```

**step 快照（全局回溯点）** —— post 通过后把**本步产物**单独提交并打快照 tag（幂等/非仓不停步；回溯用法见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/snapshot-git-checkpoint.py --trace-root project/traceability --stage defect-report \
  --node defect-enhance --outputs "project/inputs/extracted/defect-report/enhance-status.json" --repo "" \
  --tag True --tag-prefix "yxspec"
```

**失败埋点（on-failure 协议）** —— 本步**任何失败先记 fault 再停步**（不记就停 = 丢现场；severity/字段纪律与可选参数见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/fault-capture.py record --trace-root project/traceability --stage defect-report \
  --node defect-enhance --phase <gate|execute|post|dispatch|other> \
  --category <gate_missing_input|exec_error|post_missing_output|contract_mismatch|env_dep|prose_ambiguity|other> \
  --rc <失败命令退出码，机械抄> --repro "<可重放的失败命令行，机械抄>" \
  --evidence "<错误输出头几行/缺失路径，机械抄>"
```

> 本步收尾（台账/快照/埋点）按总纲「## 步协议」执行，收尾命令在同一轮响应中一并提交；未按协议收尾 = 本步未完成。
