
> **本步原则**：完整性 ≠ 自证（源 §0.8）：`uiue_complete` **禁止**由 AI 或人工「感觉齐了」置位，必须由确定性机检脚本对 ①–④ 逐层算差集/校验项并全绿（或非空项全部登记 `UF` / `out_of_scope` 且可追溯）后才允许置位；**手写状态文件无效且禁止**（无 `checks` 佐证 = 置位不成立）。本轮只有源 node-flow §七 1–8 全部跑完才算完成：任一缺失/未过 → 本轮视为未完成，**补齐后整轮重跑，不得部分放行**（`uiue_complete=false` 会被下游 SWE.1 门禁阻断，缺失则 WARN 降级）。历史复用禁止：本轮产物只许来自本轮 MasterGo 导出，含任何历史/旧产物标记即 fail。不改下游、不自动进入下一阶段：放行是人工裁决，本步只把状态卡写实。

## 会话台账（Step级）

**step 指标台账** —— post 通过后**必须**追加一行（append-only；停步也照记；字段纪律与可选参数见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/ledger-step.py --trace-root project/traceability --stage uiue-parse --node complete-gate \
  --action "<策略标识，<capability>/<impl>>" \
  --in <输入规模> --out <产出规模> --skipped <跳过数> --retry <重试数> --error <失败数> \
  --summary "<一句话 + 关键计数>"
```

**gate（前置门控）** —— 本步开始前确认**所需输入**就绪；缺任 → 停步，不得自报完成：

```bash
for p in project/inputs/parsed_ui_ue/ui project/inputs/parsed_ui_ue/ue project/traceability/uiue-parse/corpus/prefix_tree.json project/traceability/uiue-parse/export project/traceability/uiue-parse/export-reconcile.json; do
  [ -e "$p" ] || { echo "gate: 输入缺失 $p"; exit 1; }
done
echo "gate: 输入就绪（5 项）"
```

**策略：state-card（A8 完成门禁置位，脚本）** —— `uiue_complete` 只有一个生产方，就是这条命令。

```bash
python3 project/traceability/mounts/scripts/readiness-state-card.py --root project/inputs/parsed_ui_ue --state-out project/inputs/extracted/uiue/.uiue_state.json \
  --tree project/traceability/uiue-parse/corpus/prefix_tree.json --export project/traceability/uiue-parse/export \
  --verify-md project/inputs/extracted/uiue/uiue-verify.md --verify-json project/inputs/extracted/uiue/uiue-verify.json --json
```

判定（源 node-flow §七 1–8 + 契约 `project/traceability/mounts/references/uiue-output-contract.md` §四，缺一即未完成）：

| # | 必完成项 | 通过标准 |
|---|---|---|
| 1 | 屏/域识别与命名 | 每屏有交付名；fallback/重名屏**已向用户复述并人工确认定名**且 name_report 留痕（禁用塌陷屏名直交付） |
| 2 | 真实导出 + A4 复核 | 导出元素 = 真实 PNG；差集机检为 0（缺口屏已输出缺口清单交用户裁决） |
| 3 | UI 落盘 | 每屏 `ui/<大仓>/<小仓>/`：md + manifest（idx→file）+ 图片/（真实 PNG）+ 效果图，无错位 |
| 4 | 共用元素（**按源 §3 现行规格已取消**） | 该机制不在契约产物内：不回填、不要求；若产物根出现 `ui/_common/`，按源内漂移**登记**（`project/inputs/extracted/uiue` 报告里注明），不因此判 fail |
| 5 | UE 逐屏 | 每屏 `ue/<大仓>/<小仓>.md` 五节齐全（别名文档按别名口径；结构以模板为准），组件切片帧按 `ue-fragments.json` 只留 ui；UI 归 ui/、UE 归 ue/；MasterGo 没写的不写（缺口进覆盖报告），〔待确认：<冲突>〕仅用于数据冲突/错挂 |
| 6 | 无冗余目录 | 产物只含 `ui/ ue/ 总览.md README` 层级；**禁止 `_meta/` `_work/`、禁止澄清残留目录** |
| 7 | 历史复用禁止 | 本轮产物只来自本轮 MasterGo 导出+元素树；含历史/旧产物标记即 fail |

机检由脚本确定性完成（① 存在性 ui/ue 双齐 + ④ 占位符残留 / 动态元素铁律 / `UE_P` 唯一 / 空文件），本步只做三件事：跑复验 → 跑置位脚本 → 如实复述。

- **置位**：rc=0 且状态卡 `uiue_complete=true`（含非空 `checks`）→ 放行；脚本 rc≠0 → 状态卡落 `false` 且逐项列出未过项 → **本轮未完成**：补齐后**整轮重跑**，**不得部分放行**、**不得手写状态卡**（无 `checks` 佐证 = 置位不成立）。
- **复验**：`project/traceability/mounts/scripts/mg_verify_ui.py` 出 `project/inputs/extracted/uiue/uiue-verify.md`（产物↔本轮枚举树差集，含隐藏变体留痕）；需要现场真值深审时把 `audit_mode` 拨为 `final-audit` 并提供 `live_probe` 快照（`mg_verify_live.js` 现场直连，**读操作**不受只读模式影响）；缺快照时降级为不复验该层并如实标注，**不臆造真值**。
- **不越权**：本步不改下游命令、不自动进入下一阶段（放行由人工裁决）；`false` 时只报告「哪些项未过、怎么补」。
- 向用户复述：①–④ 逐层结论 + ue 正文〔待确认：<冲突>〕标记数（仅数据冲突，应≈0） + 差集数 + `uiue_complete` 终值 + 状态卡路径与 `checked_at`。

> 幂等：机检只读产物、状态卡覆盖写；同一轮重复跑结论一致（补齐后重跑才可能翻转）。

**post（后置门控）** —— 本步完成后确认**产出物**落盘；缺任 → 停步重做，不得自报完成：

```bash
for p in project/inputs/extracted/uiue/.uiue_state.json project/inputs/extracted/uiue/uiue-verify.md; do
  [ -e "$p" ] || { echo "post: 产物缺失 $p"; exit 1; }
done
echo "post: 产物就绪（2 项）"
```

**step 快照（全局回溯点）** —— post 通过后把**本步产物**单独提交并打快照 tag（幂等/非仓不停步；回溯用法见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/snapshot-git-checkpoint.py --trace-root project/traceability --stage uiue-parse \
  --node complete-gate --outputs "project/inputs/extracted/uiue/.uiue_state.json project/inputs/extracted/uiue/uiue-verify.md" --repo "" \
  --tag true --tag-prefix "yxspec"
```

**失败埋点（on-failure 协议）** —— 本步**任何失败先记 fault 再停步**（不记就停 = 丢现场；severity/字段纪律与可选参数见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/fault-capture.py record --trace-root project/traceability --stage uiue-parse \
  --node complete-gate --phase <gate|execute|post|dispatch|other> \
  --category <gate_missing_input|exec_error|post_missing_output|contract_mismatch|env_dep|prose_ambiguity|other> \
  --rc <失败命令退出码，机械抄> --repro "<可重放的失败命令行，机械抄>" \
  --evidence "<错误输出头几行/缺失路径，机械抄>"
```

> 本步收尾（台账/快照/埋点）按总纲「## 步协议」执行，收尾命令在同一轮响应中一并提交；未按协议收尾 = 本步未完成。
