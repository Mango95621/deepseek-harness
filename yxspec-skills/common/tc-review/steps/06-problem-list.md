
> **本步原则**：归类规则固定，不得自由发挥：分节由**最终**（最差维等级 + V 闸门压上限后的）质量结论决定——V2→基本合理区、V3→需改进区、任一维 G3→需改进区、G4/G5→问题区；**强制入清单不因分数豁免**（V2/V3 与任一维 G3/G4/G5 一律入列，即使总分 ≥80）；全维 G0/G1/G2 且 V0/V1 且总分 ≥ 阈值的不列。每次运行整批重算并覆盖（不增量、不与历史累加），各区数量 = 本次按规则归类的计数；红队只贡献条目与「待仲裁」标注，**不改判主判结论**。

## 会话台账（Step级）

**step 指标台账** —— post 通过后**必须**追加一行（append-only；停步也照记；字段纪律与可选参数见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/ledger-step.py --trace-root project/traceability --stage tc-review --node problem-list \
  --action "<策略标识，<capability>/<impl>>" \
  --in <输入规模> --out <产出规模> --skipped <跳过数> --retry <重试数> --error <失败数> \
  --summary "<一句话 + 关键计数>"
```

**gate（前置门控）** —— 本步开始前确认**所需输入**就绪；缺任 → 停步，不得自报完成：

```bash
for p in project/inputs/extracted/tc-review/results project/inputs/extracted/tc-review/redteam project/specs/sqt-tc/tc-review; do
  [ -e "$p" ] || { echo "gate: 输入缺失 $p"; exit 1; }
done
echo "gate: 输入就绪（3 项）"
```

**策略：classify（问题用例清单，旧 阶段 8 + 8.5d）** —— 读 `project/inputs/extracted/tc-review/results` 全部结果 JSON + `project/inputs/extracted/tc-review/redteam` findings + `project/inputs/extracted/tc-review/blocks` 编号/标题/来源文件，生成 `project/specs/sqt-tc/tc-review/problem-list.md`（**整批重算写覆盖**，不增量、不与历史累加）。

**入列条件（满足任一即入列；源阶段 8 固定规则）**：① 任一维命中 G3/G4/G5；② 测试价值 ∈ `V2,V3`（**强制，不因分数 ≥80 豁免**）；③ `用例总评分 < 80`。全维 G0/G1/G2 且 V0/V1 且总分 ≥ 阈值的不列。

**分节规则（固定，先按最差维等级，再与 V 闸门取最严）**：`G4=问题,G5=问题,G3=需改进` / `V2=基本合理 ⚠️,V3=需改进` → 落到 `问题,需改进,基本合理 ⚠️` 三节之一。**分节依据是「最终（经最差维 + V 闸门决定后的）质量结论」**，与结果 JSON 的 `conclusion` 字段一致（不一致时以最差维 + V 闸门重推为准，并在该行注明）。

**输出格式（三节齐全；无条目的节保留空表头 + 计数 0，不省节）**：

```
# 测试用例问题清单

## 问题（N 条）
| TC编号,标题,来源文件,质量结论,测试价值,X/10,用例总评分,risk_flags,问题/缺口 |
（逐条：结论/测试价值/X/10/用例总评分/risk_flags 原样来自结果 JSON；问题/缺口 = 该条的 issues 文本）

## 需改进（N 条）
（同表）

## 基本合理 ⚠️（N 条）
（同表）
```

**红队条目归口（源阶段 8.5d，只改清单不改主判）**：
- 红队 `severity=critical` 的条目 → **强制进 `问题` 区**（同一 TC 已在别节则并入该区并注明来源 = 红队）。
- 红队 `kind=missed`（漏检）→ 对应用例**补入清单**（按其重推结论分节），并在行内注明「红队漏检」。
- 红队与主判**不一致** → 在该行标 `待仲裁`，**不自动改判**（人/规则定）。
- 每节计数 = 本次按上述规则归类的条数；红队只贡献条目与标注，不改变各区判定口径。

**完成判据**：三节与其计数齐全（`问题 N 条` / `需改进 N 条` / `基本合理 ⚠️ N 条`）；列头与 `TC编号,标题,来源文件,质量结论,测试价值,X/10,用例总评分,risk_flags,问题/缺口` 逐项一致；清单里每条都能在结果 JSON 找到同名 `tc_id`（防臆造条目）。

**post（后置门控）** —— 本步完成后确认**产出物**落盘；缺任 → 停步重做，不得自报完成：

```bash
for p in project/specs/sqt-tc/tc-review/problem-list.md; do
  [ -e "$p" ] || { echo "post: 产物缺失 $p"; exit 1; }
done
echo "post: 产物就绪（1 项）"
```

**step 快照（全局回溯点）** —— post 通过后把**本步产物**单独提交并打快照 tag（幂等/非仓不停步；回溯用法见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/snapshot-git-checkpoint.py --trace-root project/traceability --stage tc-review \
  --node problem-list --outputs "project/specs/sqt-tc/tc-review/problem-list.md" --repo "" \
  --tag True --tag-prefix "yxspec"
```

**失败埋点（on-failure 协议）** —— 本步**任何失败先记 fault 再停步**（不记就停 = 丢现场；severity/字段纪律与可选参数见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/fault-capture.py record --trace-root project/traceability --stage tc-review \
  --node problem-list --phase <gate|execute|post|dispatch|other> \
  --category <gate_missing_input|exec_error|post_missing_output|contract_mismatch|env_dep|prose_ambiguity|other> \
  --rc <失败命令退出码，机械抄> --repro "<可重放的失败命令行，机械抄>" \
  --evidence "<错误输出头几行/缺失路径，机械抄>"
```

> 本步收尾（台账/快照/埋点）按总纲「## 步协议」执行，收尾命令在同一轮响应中一并提交；未按协议收尾 = 本步未完成。
