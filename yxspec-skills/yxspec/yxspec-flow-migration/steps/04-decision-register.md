
> **本步原则**：**登记是流程的一部分，不是可选整理**——未登记的裁决下一轮节点会当作未决问题重新问一遍。表内既有行只能由用户确认后修改；追加行 ID 连续、不复用、不改写历史行。`locked-decisions.md` 是多会话共享的**追加型**文件：push 前 fetch/rebase 整合，追加行冲突默认双侧保留 + 重排 ID，ID 语义冲突停给用户裁决。基线表（出厂权威）只读，只作播种与格式权威。

## 会话台账（Step级）

**step 指标台账** —— post 通过后**必须**追加一行（append-only；停步也照记；字段纪律与可选参数见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/ledger-step.py --trace-root project/traceability --stage flow-migration --node decision-register \
  --action "<策略标识，<capability>/<impl>>" \
  --in <输入规模> --out <产出规模> --skipped <跳过数> --retry <重试数> --error <失败数> \
  --summary "<一句话 + 关键计数>"
```

**gate（前置门控）** —— 本步开始前确认**所需输入**就绪；缺任 → 停步，不得自报完成：

```bash
for p in project/inputs/migration-records; do
  [ -e "$p" ] || { echo "gate: 输入缺失 $p"; exit 1; }
done
echo "gate: 输入就绪（1 项）"
```

**策略：register（裁决落登记表）** —— 把设计检查点里**用户当场拍板**的每一项裁决登记进本轮记录侧的裁决表 `project/inputs/migration-records/<target>/locked-decisions.md`，格式与出厂权威表 `project/traceability/mounts/references/locked-decisions.md` **完全一致**（4 列：`ID` / `决策` / `迁移时的动作` / `来源（带日期）`）。

```bash
# ① 首次：由出厂权威表播种记录表（byte-identical；已有则不动——既有行只读）
mkdir -p "project/inputs/migration-records/<target>"
[ -f "project/inputs/migration-records/<target>/locked-decisions.md" ] || \
  cp "project/traceability/mounts/references/locked-decisions.md" "project/inputs/migration-records/<target>/locked-decisions.md"
# ② 追加行 ID：从记录表现有最大号 +1 起（LD + 3 位）
grep -oE '^\| LD-[0-9]+' "project/inputs/migration-records/<target>/locked-decisions.md" | sort | tail -1
# ③ 追加本轮裁决行（append-only；ID 连续、不复用、不改写历史行）
```

- **登记对象**：会在后续节点**重复遇到**的裁决——config 驱动化、模板能力取舍、task 文件去留、worker 迁移完整度等；每行写明「迁移时怎么做」与「来源（谁在什么日期拍的板）」。
- **未登记 = 白问**：这一轮没登记的裁决，下一轮节点会当作未决问题重新问一遍——登记是流程的一部分，不是可选整理。
- **改行须用户确认**：既有行（含出厂基线行）只能由用户确认后修改；发现 source 事实与表内决策冲突 → **停并报告冲突本身**，不自行改决策。
- **多会话并发（追加型共享文件）**：push 前 fetch/rebase 整合远程；追加行冲突默认**双侧保留 + 重排 ID**；ID 语义冲突（同一 ID 两种含义）停给用户裁决。行号引用一律用 ID（`LD-NNN`），别写「第 N 行」。
- **引用义务**：本轮每条新裁决的 ID 必须在 `migration-ledger.md`（audit-deliver 步）被引用；登记表字段与 ledger 行模板见 `project/traceability/mounts/references/evidence-templates.md`。
- **幂等**：重跑只做「有则追加、无则播种」；重复登记同一裁决（同 ID）视为已完成，不重复追加。

**完成条件**：记录侧 `locked-decisions.md` 落盘（首轮 = 出厂基线播种、既有行零改写），本轮新裁决逐条追加且 ID 连续；`migration-ledger.md` 引用到这些 ID（本步先写占位引用行，audit-deliver 步收口）。

**post（后置门控）** —— 本步完成后确认**产出物**落盘；缺任 → 停步重做，不得自报完成：

```bash
for p in project/inputs/migration-records; do
  [ -e "$p" ] || { echo "post: 产物缺失 $p"; exit 1; }
done
echo "post: 产物就绪（1 项）"
```

**step 快照（全局回溯点）** —— post 通过后把**本步产物**单独提交并打快照 tag（幂等/非仓不停步；回溯用法见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/snapshot-git-checkpoint.py --trace-root project/traceability --stage flow-migration \
  --node decision-register --outputs "project/inputs/migration-records" --repo "" \
  --tag True --tag-prefix "yxspec"
```

**失败埋点（on-failure 协议）** —— 本步**任何失败先记 fault 再停步**（不记就停 = 丢现场；severity/字段纪律与可选参数见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/fault-capture.py record --trace-root project/traceability --stage flow-migration \
  --node decision-register --phase <gate|execute|post|dispatch|other> \
  --category <gate_missing_input|exec_error|post_missing_output|contract_mismatch|env_dep|prose_ambiguity|other> \
  --rc <失败命令退出码，机械抄> --repro "<可重放的失败命令行，机械抄>" \
  --evidence "<错误输出头几行/缺失路径，机械抄>"
```

> 本步收尾（台账/快照/埋点）按总纲「## 步协议」执行，收尾命令在同一轮响应中一并提交；未按协议收尾 = 本步未完成。
