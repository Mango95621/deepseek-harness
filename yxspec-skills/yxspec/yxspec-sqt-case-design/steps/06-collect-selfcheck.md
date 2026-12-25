
> **本步原则**：抽查是硬门不是警告：invalid 判定逐字报告（worker 编号 + 失败自检码 + 违规 TC-ID），回退走设计内跳转（删该 worker 产物后 --goto dispatch-worker 重派同参），非仅报 warning；IF 子包（尤其穿透型）Z/Z2 任一 fail 即该子包不合格回退修正（oracle 错位/未查映射表）。worktree 收集前契约校验（Meta 字段集 = 当前 14 字段 / frontmatter date 为本轮 / 规范 #### TC- 标题非空）——任一不符判废弃残料不收集（防旧契约/选题错误产物回灌污染）；收集完成后注销 worktree（git worktree remove）是破坏性操作，汇总待清理清单交人工确认执行，不静默删除；扫描边界强制：只认主库 project/specs/sqt-tc/，严禁递归扫宿主隔离 worktree 目录（防废弃实验残料被当现行产物合并或对账）。缺口三清单是下游 sqt-script-gen 决策的直接输入，逐条带 TC-ID 与建议归属 step 域。

## 会话台账（Step级）

**step 指标台账** —— post 通过后**必须**追加一行（append-only；停步也照记；字段纪律与可选参数见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/ledger-step.py --trace-root project/traceability --stage sqt-case-design --node collect-selfcheck \
  --action "<策略标识，<capability>/<impl>>" \
  --in <输入规模> --out <产出规模> --skipped <跳过数> --retry <重试数> --error <失败数> \
  --summary "<一句话 + 关键计数>"
```

**gate（前置门控）** —— 本步开始前确认**所需输入**就绪；缺任 → 停步，不得自报完成：

```bash
for p in project/traceability/invocations/sqt-case-worker project/specs/sqt-tc project/inputs/extracted/sqt-case-design/context-inventory.json; do
  [ -e "$p" ] || { echo "gate: 输入缺失 $p"; exit 1; }
done
echo "gate: 输入就绪（3 项）"
```

**策略：selfcheck（Worker 自检抽查 + 缺口汇总 + worktree 收集）** —— ① 逐 worker 自检抽查（硬门）→ ② IF 子包 Z/Z2 硬校 → ③ 缺口三清单汇总 → ④ worktree 隔离产物收集与注销清单。幂等：`project/inputs/extracted/sqt-case-design/collect-summary.json` 已存在且 rc=0 → 本步自跳。

**① 逐 worker 自检抽查（确定性脚本，rc≠0 停步分诊）**：

```bash
python3 project/traceability/mounts/scripts/collect_check.py --invocations-root project/traceability/invocations/sqt-case-worker \
  --tc-dir project/specs/sqt-tc --inventory project/inputs/extracted/sqt-case-design/context-inventory.json \
  --hard-selfchecks "L,X,K2,Q1,Q5,Z3,K3" --if-selfchecks "Z,Z2" \
  --title-prefix "#### TC-" --archive-exclude project/.fresh-archive \
  --out project/inputs/extracted/sqt-case-design/collect-summary.json --json
```

- 抽查硬门自检码 `L,X,K2,Q1,Q5,Z3,K3`（[L] Step Capability / [X] 受控写法 lint / [K2] 标签互斥 / [Q1] oracle 强度 / [Q5] ASR 日志非 PASS 证据 / [Z3] 测试角度锚定被测件 / [K3] 前置可满足性标签）——**任一 fail → 该 worker 返回 invalid，强制回退重生成**（非仅报 warning）。
- **invalid 回退路由**：删该 worker 的 output_path 产物 → 设计内跳转 `dispatch-worker` 重派同参（fresh 透传保持，`retry_fix_context` 携带失败自检码 + 违规 TC-ID + 修正要求，`attempt` +1 记 invocations 留痕）；重派后重跑本步复检。回退轮次与失败编号如实记 invocations 留痕与 fault 台账。
- **瘦回报消费（LD-027，对齐 dispatch 派发协议）**：worker 终局只回报状态词 + 统计计数（`self_check` / `output_tc_count`）+ 产物路径清单 + 失败原因（`capability_gap[]` / `issues[]`），**产物正文一律落盘、禁回传**——本步按路径**定点 Read 片段**取证（禁整文件回灌上下文）；回报形态不符（缺 `self_check` 判定词 / 明细正文回传）按该 worker invalid 处置。
- 自检码含义对齐（run.py 只判 pass/fail 与码集，语义细则在 worker role prompt 自检表）：[K2] 标签互斥/无孤儿（§11.5.2）；[Q1] oracle 强度——模拟量/GPS 字段值/范围校验、范围非单点 range、意图有激励支撑（15-B/5-C）；[Q5] ASR/DUT 内部调试日志未当 PASS 证据（15-B/约束 19）；[Z3] 测试角度锚定被测件（要件①，约束 20）；[K3] 前置可满足性（要件③，约束 21）。

**② IF 子包硬校**：`Z,Z2`（Z_oracle_anchored_on_dut / Z2_stim_obs_map_consistency）——IF 子包（尤其 SIF/BLE 穿透型）任一 fail 即该子包不合格，回退 worker 修正（oracle 错位 / 未查映射表）。

**③ 缺口三清单汇总**（`project/inputs/extracted/sqt-case-design/collect-summary.json` 的 `capability_gap[] / known_failures[] / manual_excluded[]`）：从各 worker 返回摘要聚合去重，逐条带 TC-ID / 缺口说明 / 建议归属 step 域——**这是下游 sqt-script-gen 阶段决策的直接输入**（对齐 SQT-TP §11.5.6 标签生命周期契约）。

**④ worktree 隔离产物收集与注销（治孤儿/残料）**：

- 若任何 worker 在隔离 git worktree 执行：其产物必须**收集回主库**对应路径 `project/specs/sqt-tc/`。
- **收集前契约校验**（run.py 机械判）：Meta 字段集 = `14` 字段、frontmatter date 为本轮、规范 `#### TC-` 标题非空——任一不符即判**废弃残料，不收集**（防旧契约/选题错误产物如把工装层误当 DUT 协议回灌污染）。
- **扫描边界（强制）**：只认主库 `project/specs/sqt-tc/`，**严禁递归扫宿主隔离 worktree 目录**；`project/.fresh-archive` 归档区一并排除。
- **注销 worktree**（`git worktree remove`）是破坏性操作：run.py 汇总待清理清单进 summary 的 `worktree_cleanup[]`，**交人工确认后执行，不静默删除**。

**⑤ 复述结论**：worker 总数 / invalid 数 / 回退轮次 / IF 硬校结论 / 三清单条数 / 废弃残料清单 / 待清理 worktree 清单。rc=1（存在 invalid 未回退）按 ① 路由处理后重跑本步。

> 完成判据：全部 worker 抽查 pass（invalid 已回退复检过）+ IF Z/Z2 pass + 三清单落盘 + 无待处理残料。

**post（后置门控）** —— 本步完成后确认**产出物**落盘；缺任 → 停步重做，不得自报完成：

```bash
for p in project/inputs/extracted/sqt-case-design/collect-summary.json; do
  [ -e "$p" ] || { echo "post: 产物缺失 $p"; exit 1; }
done
echo "post: 产物就绪（1 项）"
```

**step 快照（全局回溯点）** —— post 通过后把**本步产物**单独提交并打快照 tag（幂等/非仓不停步；回溯用法见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/snapshot-git-checkpoint.py --trace-root project/traceability --stage sqt-case-design \
  --node collect-selfcheck --outputs "project/inputs/extracted/sqt-case-design/collect-summary.json" --repo "" \
  --tag True --tag-prefix "yxspec"
```

**失败埋点（on-failure 协议）** —— 本步**任何失败先记 fault 再停步**（不记就停 = 丢现场；severity/字段纪律与可选参数见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/fault-capture.py record --trace-root project/traceability --stage sqt-case-design \
  --node collect-selfcheck --phase <gate|execute|post|dispatch|other> \
  --category <gate_missing_input|exec_error|post_missing_output|contract_mismatch|env_dep|prose_ambiguity|other> \
  --rc <失败命令退出码，机械抄> --repro "<可重放的失败命令行，机械抄>" \
  --evidence "<错误输出头几行/缺失路径，机械抄>"
```

> 本步收尾（台账/快照/埋点）按总纲「## 步协议」执行，收尾命令在同一轮响应中一并提交；未按协议收尾 = 本步未完成。
