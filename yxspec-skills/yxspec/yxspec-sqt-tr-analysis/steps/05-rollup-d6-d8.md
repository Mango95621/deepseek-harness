
> **本步原则**：本步是车载强制项项目级 rollup 的唯一确定性判定执行点——禁止各 FUNC 域文件/IF 文件本文件级自判 D6/D8 blocked（单个域如 DISP/SND 可合法拥有 0 条周期报文 TR）；D6 周期报文 TR <1（汇总 IF+FUNC）→ 项目级 FAIL，全部三类文件阶段状态强制 blocked（报告 0 贡献域文件清单，提示按 G8 隐含需求补齐或经 review 确认确无周期报文场景）；D8 首次上电+OTA TR <2（汇总 FUNC）→ 项目级 WARN（阶段状态最高 completed_with_warnings，不产生 blocked）。触发条件：仅当 --all 全量或三类文件已在工作区全部齐备时执行；单次 --domain=<单域> 或 --top=<单类别> 局部生成自跳，对应文件保留「待项目级 rollup」占位。回写是 Edit 现有文件非重新生成。

## 会话台账（Step级）

**step 指标台账** —— post 通过后**必须**追加一行（append-only；停步也照记；字段纪律与可选参数见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/ledger-step.py --trace-root project/traceability --stage sqt-tr-analysis --node rollup-d6-d8 \
  --action "<策略标识，<capability>/<impl>>" \
  --in <输入规模> --out <产出规模> --skipped <跳过数> --retry <重试数> --error <失败数> \
  --summary "<一句话 + 关键计数>"
```

**gate（前置门控）** —— 本步开始前确认**所需输入**就绪；缺任 → 停步，不得自报完成：

```bash
for p in project/specs/sqt-tr; do
  [ -e "$p" ] || { echo "gate: 输入缺失 $p"; exit 1; }
done
echo "gate: 输入就绪（1 项）"
```

**策略：cross-category（车载强制项项目级 rollup，确定性脚本）** —— 本步是 D6/D8 项目级判定的**唯一确定性执行点**（纯 Glob+计数+Σ 判定+回写，标准 run.py 步；根因：各 FUNC 域文件 §7.1 各自把 D6 当本文件级门控自判，单个域合法拥有 0 条周期报文 TR 时被误判 blocked——本步取代一切本文件级判定）。分批/并行生成时各文件生成期**不判** D6/D8，统一在本步执行**一次** rollup。

**① 触发条件判定**（不满足 → 本步自跳，零回写）：仅当本轮为 `--all` 全量生成，或 `--domain`/`--top` 分批执行后 `project/specs/sqt-tr/sqt-tr-func-*.md` FUNC 全部域文件 + `project/specs/sqt-tr/sqt-tr-nfr-*.md` NFR 文件 + `project/specs/sqt-tr/sqt-tr-if-*.md` IF 文件已在工作区**全部**存在时执行（IF 类 blocked 场景按二类齐备口径判定——blocked 类别文件不存在不算缺口）。单次 `--domain=<单域>` 或 `--top=<单类别>` 局部生成 → 自跳，对应文件 D6/D8 行保留 `待项目级 rollup` 占位，不判定、不阻塞当次局部生成。

**② Σ 判定**（rc 语义 = 停步判据；阈值 `1`/`2`，判定语义权威 §0.19 车载 rollup 行）：

```bash
python3 project/traceability/mounts/scripts/rollup.py --tr-dir project/specs/sqt-tr \
  --func-glob "project/specs/sqt-tr/sqt-tr-func-*.md" --nfr-glob "project/specs/sqt-tr/sqt-tr-nfr-*.md" --if-glob "project/specs/sqt-tr/sqt-tr-if-*.md" \
  --d6-anchor "通信可靠性TR（D6" --d8-anchor "生命周期TR（D8" \
  --d6-min 1 --d8-min 2 \
  --writeback-text "项目级 {verdict}（ΣD6={sum_d6} / ΣD8={sum_d8}，{date} Step 4.5 rollup）" \
  --writeback-anchors "<!-- AI_FILL: 见项目级 rollup 结论，本文件不单独判定 -->|<!-- AI_FILL: 若本轮为 --all 全量生成且已执行 Step 4.5 rollup，填入项目级结论(PASS/FAIL)；若本文件为 --domain 单域生成、rollup 尚未执行，填"待项目级 rollup（见本 controller Step 4.5）" -->||<!-- AI_FILL: N条（本功能域） -->|<!-- AI_FILL: 同上机制，填入项目级结论(PASS/WARN/FAIL)或"待项目级 rollup" -->" --write-back \
  --out project/inputs/extracted/sqt-tr-analysis/d6-d8-rollup.json --json
```

> `--write-back` 必须传（缺省只判定不回写，则 §7.1/§7.7 永远停在占位 = Step 4.5 步骤 3 落空）。
> 回写锚 `<!-- AI_FILL: 见项目级 rollup 结论，本文件不单独判定 -->|<!-- AI_FILL: 若本轮为 --all 全量生成且已执行 Step 4.5 rollup，填入项目级结论(PASS/FAIL)；若本文件为 --domain 单域生成、rollup 尚未执行，填"待项目级 rollup（见本 controller Step 4.5）" -->||<!-- AI_FILL: N条（本功能域） -->|<!-- AI_FILL: 同上机制，填入项目级结论(PASS/WARN/FAIL)或"待项目级 rollup" -->` 与三件模板内标记逐字同源：`见项目级 rollup 结论，本文件不单独判定`（§7.1 D6/D8 门控结果列，FUNC+IF）与 `待项目级 rollup`（§7.7 D6/D8 状态行，FUNC）。锚文本可能出现在正文说明中，回写按锚全文就地替换；重跑以最新 Σ 覆盖旧结论（幂等）。

- **D6（周期报文通信可靠性）**：读各 `sqt-tr-func-*.md` + `sqt-tr-if-*.md` §5 中 `通信可靠性TR（D6` 行的计数，Σ 全部贡献值 ≥ `1` → 项目级 D6 = **PASS**；否则 = **FAIL** → rc=1：全部三类文件阶段状态强制 `blocked`（不仅是缺口所在单个文件），报告缺口清单（0 贡献域文件列表，提示按四层覆盖模型 G8 隐含需求补齐周期报文 TR，或经 review 确认本项目确无周期报文场景）。
- **D8（生命周期首次上电+OTA）**：读各 `sqt-tr-func-*.md` §5 中 `生命周期TR（D8` 行的计数，Σ 全部贡献值 ≥ `2` → 项目级 D8 = **PASS**；< `2`（含 0 条）→ 项目级 D8 = **WARN**（**D8 全流程恒 warning 级、不产生 blocked**，与 D6 的 FAIL 严重度不同；阶段状态最高降为 `completed_with_warnings`，报告缺口清单）。

**③ Edit 回写**（回写现有文件，非重新生成；`--write-back` 由本策略显式传给 run.py）：

- 每个 `sqt-tr-func-{fd}-*.md`：§7.1 D6/D8 两行「门控结果」列、§7.7「D6 周期报文项目级 rollup 状态」「D8 生命周期项目级 rollup 状态」两行 → 填入 `项目级 {verdict}（ΣD6={sum_d6} / ΣD8={sum_d8}，{date} Step 4.5 rollup）` 形态的项目级结论（PASS/FAIL 与 PASS/WARN，含 Σ 值与日期）。
- `sqt-tr-if-*.md`：§7.1 D6 行「门控结果」列、§7.4「整体门控结果」括注 → 同步填入 D6 结论。
- `sqt-tr-nfr-*.md`：§7.1 汇总结论行 → 填入项目级 rollup 结论括注。

各文件生成期禁止自行预填项目级结论；回写后 `project/inputs/extracted/sqt-tr-analysis/d6-d8-rollup.json` 留痕含各文件贡献值明细与 Σ 结论，post 门控可检。

> 幂等：本步重跑安全——Σ 判定是纯函数式重扫，回写以最新 Σ 值覆盖旧结论（含日期）；待 rollup 占位在触发条件不满足时保留不动。

**post（后置门控）** —— 本步完成后确认**产出物**落盘；缺任 → 停步重做，不得自报完成：

```bash
for p in project/inputs/extracted/sqt-tr-analysis/d6-d8-rollup.json; do
  [ -e "$p" ] || { echo "post: 产物缺失 $p"; exit 1; }
done
echo "post: 产物就绪（1 项）"
```

**step 快照（全局回溯点）** —— post 通过后把**本步产物**单独提交并打快照 tag（幂等/非仓不停步；回溯用法见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/snapshot-git-checkpoint.py --trace-root project/traceability --stage sqt-tr-analysis \
  --node rollup-d6-d8 --outputs "project/inputs/extracted/sqt-tr-analysis/d6-d8-rollup.json" --repo "" \
  --tag True --tag-prefix "yxspec"
```

**失败埋点（on-failure 协议）** —— 本步**任何失败先记 fault 再停步**（不记就停 = 丢现场；severity/字段纪律与可选参数见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/fault-capture.py record --trace-root project/traceability --stage sqt-tr-analysis \
  --node rollup-d6-d8 --phase <gate|execute|post|dispatch|other> \
  --category <gate_missing_input|exec_error|post_missing_output|contract_mismatch|env_dep|prose_ambiguity|other> \
  --rc <失败命令退出码，机械抄> --repro "<可重放的失败命令行，机械抄>" \
  --evidence "<错误输出头几行/缺失路径，机械抄>"
```

> 本步收尾（台账/快照/埋点）按总纲「## 步协议」执行，收尾命令在同一轮响应中一并提交；未按协议收尾 = 本步未完成。
