
> **本步原则**：决策点逐条 ID——每个决策点至少一条 SOR 依据（逐条 ID + 文件 + 行号），无依据即 N1 偏离，不臆造条文、不用「符合要求」式概括代替锚点。证据锚 raw——SOR 侧一律锚定 project/inputs/raw/ 对应文档（文件 + 行号），禁引 parser references 作证据原文。语言表述——论证表结论与缺口一律语言表述，禁 ⚠️/🔀/✅ 符号。只写论证表一件产物，不改被审产物与上游权威；单次 Write ≤50 行超出用 Edit 追加。

## 会话台账（Step级）

**step 指标台账** —— post 通过后**必须**追加一行（append-only；停步也照记；字段纪律与可选参数见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/ledger-step.py --trace-root project/traceability --stage sqt-tp-review --node decision-args \
  --action "<策略标识，<capability>/<impl>>" \
  --in <输入规模> --out <产出规模> --skipped <跳过数> --retry <重试数> --error <失败数> \
  --summary "<一句话 + 关键计数>"
```

**gate（前置门控）** —— 本步开始前确认**所需输入**就绪；缺任 → 停步，不得自报完成：

```bash
for p in project/specs/sqt-tp; do
  [ -e "$p" ] || { echo "gate: 输入缺失 $p"; exit 1; }
done
echo "gate: 输入就绪（1 项）"
```

**策略：sor-args（8 决策点 × SOR 逐条 ID 论证，旧阶段 A2）** —— 本步是需求性轴（N 轴）的**唯一取证动作**：证明「每个策略真实需要」。决策点定义与检索要点见 `project/traceability/mounts/references/decision-points.md`（D1 功能域划分 / D2 武器→结构落地 / D3 oracle 来源 / D4 层级选择 / D5 优先级预标注 / D6 裁剪排除降级 / D7 协议族完备性 / D8 标签生命周期），论证表结构唯一权威 = `project/traceability/mounts/templates/tp-review-decision-args.md.tpl`：

1. **定位（逐决策点）**：先经 `project/knowledge/index.md` 定位 raw SOR 候选源行；索引缺失或为空 → **回退直接检索** `project/inputs/raw`（降级不阻断，如实记）。
2. **取证**：Read `project/inputs/raw` 下对应 SOR 文档（产品需求规格书 / 开发计划表）条文，记 **SOR 依据逐条 ID + 文件路径 + 行号**（逐字原文摘录，禁改写/压缩；禁把 parser references 当证据原文）。
1b. **行数机械计数（F-006）**：论证表引用「功能清单 N 行」一类计数时，必须用脚本实测**数据行数**（等价 `grep -cE '^\| *[0-9]+ *\|'`），**禁止用序号最大值代替行数**（母版序号可能跳号：实测序号 1~38 实为 36 行、缺 4 与 35）；行数与序号缺号情况一并写明。
1c. **REQ-ID 双向可定位（N5 · GATE-N5-TRACE 门控）**：每个决策点的 SOR 依据除 raw `文件:行` 外，必须同时给出 **PRD 投影 REQ-ID**（`REQ-F-\d{6}` 等）——raw 行是逐字证据、REQ-ID 是 PRD 层可检索主键，两条定位链互指；只给 raw 行不给 REQ-ID 会被 GATE-N5-TRACE 判 fail。
3. **填表**：Read `project/traceability/mounts/templates/tp-review-decision-args.md.tpl` → 生成 `project/specs/sqt-tp/tp-review-{spec_id}-decision-args.md`（`{spec_id}` 取自 `project/config/yxspec.json`），四列逐行填：SOR 依据逐条 ID / 文档落点 / 合理性结论 / 缺口与待确认；把模板内 `AI_FILL` 占位**全部**替换为正文（**禁留 `AI_FILL` 残留**——gate-scan 的 GATE-TPL-ANCHOR 会查产物，本表同纪律）；同时填 §2 逐决策点明细、§3 需求性轴汇总（N1~N5）、§4 流程根因追溯（决策点层）；单次 Write ≤ `50` 行，超出用 Edit 追加。
4. **判定**：无法在 SOR 找到依据的决策点 → 记 **需求性偏离（N1 违反）** 并在该行「缺口与待确认」写明；**结论与缺口一律语言表述，禁 ⚠️/🔀/✅ 符号**（源阶段专属约束 4）。
5. **边界**：本步只写论证表一件产物；被审产物 `project/specs/sqt-tp/sqt-tp-{spec_id}.md` 与上游权威（PRD / SYS-ARCH / 常量 / 模板）**全程只读**。本表是审查报告 §3.1 流程根因追溯的**决策点层输入**（F-NNN 在 report-gen 统一编号）。

**post（后置门控：论证表落盘且 8 决策点已填）** —— 完成判据三条**全过**才算本步完成：

1. **精确落盘**：`project/specs/sqt-tp/tp-review-{spec_id}-decision-args.md`（`{spec_id}` 已替换）存在——只查目录不算通过。
2. **8 决策点行已填**：['D1', 'D2', 'D3', 'D4', 'D5', 'D6', 'D7', 'D8'] 每个决策点在 §1 总表各有 1 行，且「SOR 依据」列非空、非模板说明文字（空/仅占位的行 = 未完成）。
3. **无 `AI_FILL` 残留**：全文 grep `AI_FILL` 命中数 = 0（残留即模板未填完）。

```bash
F="project/specs/sqt-tp/tp-review-<spec_id>-decision-args.md"
[ -e "$F" ] || { echo "post: 论证表缺失 $F"; exit 1; }
grep -c "AI_FILL" "$F" | grep -qx 0 || { echo "post: AI_FILL 残留未填完"; exit 1; }
```

任一不过 → 本步未完成，**重做本步**（不得凭摘要自报完成）。注意：论证表与审查报告共享 `tp-review-` 前缀，后续步定位审查报告时**不得**把 `-decision-args.md` 当报告（命名歧义见迁移报告 §5.4）。

**step 快照（全局回溯点）** —— post 通过后把**本步产物**单独提交并打快照 tag（幂等/非仓不停步；回溯用法见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/snapshot-git-checkpoint.py --trace-root project/traceability --stage sqt-tp-review \
  --node decision-args --outputs "project/specs/sqt-tp" --repo "" \
  --tag True --tag-prefix "yxspec"
```

**失败埋点（on-failure 协议）** —— 本步**任何失败先记 fault 再停步**（不记就停 = 丢现场；severity/字段纪律与可选参数见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/fault-capture.py record --trace-root project/traceability --stage sqt-tp-review \
  --node decision-args --phase <gate|execute|post|dispatch|other> \
  --category <gate_missing_input|exec_error|post_missing_output|contract_mismatch|env_dep|prose_ambiguity|other> \
  --rc <失败命令退出码，机械抄> --repro "<可重放的失败命令行，机械抄>" \
  --evidence "<错误输出头几行/缺失路径，机械抄>"
```

> 本步收尾（台账/快照/埋点）按总纲「## 步协议」执行，收尾命令在同一轮响应中一并提交；未按协议收尾 = 本步未完成。
