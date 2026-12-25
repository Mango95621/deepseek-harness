
> **本步原则**：结论只由计数与 Blocking 门控机械推导——AI 不得覆盖 verdict；计数一律从 items.json 重算而非采信自报值（自报只作交叉核对，不一致即未收敛）；未收敛不得出报告（先补全 items.json 再重跑本步）；问题项未经用户裁决时不得判 approved/放行（问题项默认「待裁决」）；评分卡管健康画像、verdict 管放行（本步不读评分）。

## 会话台账（Step级）

**step 指标台账** —— post 通过后**必须**追加一行（append-only；停步也照记；字段纪律与可选参数见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/ledger-step.py --trace-root project/traceability --stage tr-manual-review --node verdict-derive \
  --action "<策略标识，<capability>/<impl>>" \
  --in <输入规模> --out <产出规模> --skipped <跳过数> --retry <重试数> --error <失败数> \
  --summary "<一句话 + 关键计数>"
```

**gate（前置门控）** —— 本步开始前确认**所需输入**就绪；缺任 → 停步，不得自报完成：

```bash
for p in project/inputs/tr-review/scope.json project/inputs/tr-review/items.json; do
  [ -e "$p" ] || { echo "gate: 输入缺失 $p"; exit 1; }
done
echo "gate: 输入就绪（2 项）"
```

**策略：counts（汇总与判定，旧 Step 4 + 报告 §8 机械面）** —— 结论不靠人写、靠计数推：从 scope.json（TR 总数）与 items.json（逐条判定）**重算**全部计数与健康度，判 4 条 Blocking 门控与放行条件，得出 verdict 并做计数校验，落盘 `project/inputs/tr-review/verdict.json`。

```bash
python3 project/traceability/mounts/scripts/verdict-counts.py --scope project/inputs/tr-review/scope.json --items project/inputs/tr-review/items.json \
  --out project/inputs/tr-review/verdict.json --blocking-checks CHK-TRC-001,CHK-TRC-009,CHK-TRC-012,CHK-TRC-019 \
  --rc-map approved=0,conditional=3,rejected=4,unconverged=6 --dims A,B,C,D,E,F,G,H \
  --symbols 合理✅,基本合理⚠️,存疑❌,冲突🔀 --verdicts PASS,WARN,FAIL --json
```

1. **重算计数**：审查 TR 数 / PASS / WARN / FAIL、问题总数（Blocking / Major / Minor）、综合判定符号计数（合理✅/基本合理⚠️/存疑❌/冲突🔀）、8 维通过率分布。**一律从 items.json 的逐条记录重算**；items.json 自报的 `counts` 只作交叉核对，不一致记 `self_report_mismatch` 并判未收敛。
2. **Blocking 门控**（CHK-TRC-001,CHK-TRC-009,CHK-TRC-012,CHK-TRC-019）—— 4 条全过才谈放行；任一不过 → verdict=rejected（**即使总分/通过率很高**，评分均值会稀释集中缺陷，由门控兜底）。门控结果逐条带依据（items.json 的 `blocking_gates` + 是否出现同维度 Blocking 问题）。
3. **verdict 推导**（源 Step 4.3 + 报告结论枚举，AI 不得覆盖）：

   | verdict | 条件 |
   |---|---|
   | `rejected` | 存在 Blocking/Major 问题未闭环，或任一 Blocking 门控不过 |
   | `conditional` | Major=0 且有 Minor 问题（待用户逐项确认 接受/豁免/修正） |
   | `approved` | 无问题项（全 PASS，或仅 Minor 且用户已确认可接受） |

   问题项默认「待裁决」→ 报告产出时 Minor 问题通常尚未逐项确认，故本步给的是**机械初判**；最终放行由用户在报告 §6 勾选放行条件后在 §7 签名（签名不可伪造，AI 禁填）。
4. **放行条件清单**：按报告模板 §6 逐项给出机械可判状态（`pass` / `pending` / `fail`）——Blocking 问题=0、Major 问题=0、Minor 待确认数、存疑❌ 待登记待澄清数、冲突🔀 待闭环数、审查人签名（本步恒 `pending`：签名属报告步与人工）、verdict ∈ {approved, conditional}。
5. **问题分节**（供报告 §3 按性质分节）：按 TR 综合判定符号归节——🔀 冲突 / ❌ 无源存疑 / ⚠️ 部分合理；另收 items.json 的 `observations`（观察清单：待澄清已登记 / 措辞级 / 能力缺口）。
6. **§8 计数校验（防漏审，机械）**：逐条记录数 == 汇总行数 == scope 的 TR 总数 == 综合判定符号总数 == 裁决总数，且被审文件数一致；**任一不符 → verdict=`unconverged`、rc=6、本步停步**，补全 items.json 后重跑本步（源：任一不符报告降级「未收敛」需补全）。
7. **回显**：把 `verdict` / 计数 / 门控失败项 / 未收敛项如实复述给用户；rc 语义见 strategy.yaml `rc_map`（approved=0 / conditional=3 / rejected=4 / 未收敛=6）。rejected 时提示「修正问题 TR 后复审」；conditional 时提示「逐项确认 Minor 问题」。

**post（后置门控）** —— 本步完成后确认**产出物**落盘；缺任 → 停步重做，不得自报完成：

```bash
for p in project/inputs/tr-review/verdict.json; do
  [ -e "$p" ] || { echo "post: 产物缺失 $p"; exit 1; }
done
echo "post: 产物就绪（1 项）"
```

**step 快照（全局回溯点）** —— post 通过后把**本步产物**单独提交并打快照 tag（幂等/非仓不停步；回溯用法见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/snapshot-git-checkpoint.py --trace-root project/traceability --stage tr-manual-review \
  --node verdict-derive --outputs "project/inputs/tr-review/verdict.json" --repo "" \
  --tag True --tag-prefix "yxspec"
```

**失败埋点（on-failure 协议）** —— 本步**任何失败先记 fault 再停步**（不记就停 = 丢现场；severity/字段纪律与可选参数见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/fault-capture.py record --trace-root project/traceability --stage tr-manual-review \
  --node verdict-derive --phase <gate|execute|post|dispatch|other> \
  --category <gate_missing_input|exec_error|post_missing_output|contract_mismatch|env_dep|prose_ambiguity|other> \
  --rc <失败命令退出码，机械抄> --repro "<可重放的失败命令行，机械抄>" \
  --evidence "<错误输出头几行/缺失路径，机械抄>"
```

> 本步收尾（台账/快照/埋点）按总纲「## 步协议」执行，收尾命令在同一轮响应中一并提交；未按协议收尾 = 本步未完成。
