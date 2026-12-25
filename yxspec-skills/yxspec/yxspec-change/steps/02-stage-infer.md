
> **本步原则**：推导只由差异驱动：入口阶段看 raw 命中路径与文件名关键词，级联只走映射表声明的链（prd 全链 vs sw-srs 软件链不上溯 vs 无 specs 入口仅记档）；specs-owning 之外的受影响不建 stub 是决策 D5；结果必须落盘，不靠上下文接力。

## 会话台账（Step级）

**step 指标台账** —— post 通过后**必须**追加一行（append-only；停步也照记；字段纪律与可选参数见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/ledger-step.py --trace-root project/traceability --stage change --node stage-infer \
  --action "<策略标识，<capability>/<impl>>" \
  --in <输入规模> --out <产出规模> --skipped <跳过数> --retry <重试数> --error <失败数> \
  --summary "<一句话 + 关键计数>"
```

**gate（前置门控）** —— 本步开始前确认**所需输入**就绪；缺任 → 停步，不得自报完成：

```bash
for p in project/inputs/extracted/change/diff-report.json project/inputs/raw; do
  [ -e "$p" ] || { echo "gate: 输入缺失 $p"; exit 1; }
done
echo "gate: 输入就绪（2 项）"
```

**策略：cascade（受影响阶段推导）** —— §C 源类别判定 → §D 级联扩展 → impact.json 落盘。

**① 推导**（确定性脚本，规则全在 `project/traceability/mounts/rules/stage-map.json`，魔法值零内嵌）：

```bash
python3 project/traceability/mounts/scripts/infer-cascade.py --diff-report project/inputs/extracted/change/diff-report.json --raw-root project/inputs/raw \
  --stage-map project/traceability/mounts/rules/stage-map.json --out project/inputs/extracted/change/impact.json --json
```

判定口径：每个差异文件的**源类别**按 raw 基线命中路径与文件名关键词匹配（产品需求/法规/企业标准/开发协议/机制分析/仅编码），再由映射表取**入口阶段**与**级联链**。rc=0 通过；rc=1 = 有文件无法判源类别（issues 列名，人工归类后重跑）。

**② 分支语义**（不立判定步，脚本按规则自动走）：

| 分支 | 规则（§D 级联硬规则） |
|------|----------------------|
| prd 全链 | 入口 `prd` → 级联 sys/sw-srs/sw-arch/sqt-tr/sqt-tc，各 stub 标注 `触发原因=PRD变更级联` |
| sw-srs 软件链 | 入口 `sw-srs`（协议类）→ 只级联 sw-arch/sqt-tr/sqt-tc，**不上溯** PRD/SYS |
| 无 specs 入口 | 仅编码/缺陷（不含产品语义）→ 无 stub，仅记 CR §4 登记行（决策 D5：非 specs 阶段不建 stub） |
| 企业标准 | 入口 `prd`/`sys` 视内容，由主 agent 按差异语义在 ② 后修正 impact.json（脚本给默认入口） |

**③ 语义复核**——脚本产出后主 agent 过一遍 impact.json：specs-owning 集是否覆盖全部差异语义、级联触发原因是否如实；受影响阶段 ≥ 3 且跨产品/软件链时按链路分组并行复核（旧 Dispatch 条件）——**同一批次发出全部链路的复核派发调用（或全部 `run_in_background: true` 后统一等待），禁止逐链路阻塞等待**；分片只回报「链路 + 阶段集 + 覆盖结论」，不写 impact.json、不改阶段状态，最终入档由主 agent 收口。确认后 impact.json 即为 cr-doc 与 stub-scaffold 的唯一推导单源（`affected_stages` 与 CR frontmatter、stub 位置同源）。

> 幂等：impact.json 已存在且覆盖 diff-report 全部文件时本步自跳；重推导删 impact 后重跑。

**post（后置门控）** —— 本步完成后确认**产出物**落盘；缺任 → 停步重做，不得自报完成：

```bash
for p in project/inputs/extracted/change/impact.json; do
  [ -e "$p" ] || { echo "post: 产物缺失 $p"; exit 1; }
done
echo "post: 产物就绪（1 项）"
```

**step 快照（全局回溯点）** —— post 通过后把**本步产物**单独提交并打快照 tag（幂等/非仓不停步；回溯用法见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/snapshot-git-checkpoint.py --trace-root project/traceability --stage change \
  --node stage-infer --outputs "project/inputs/extracted/change/impact.json" --repo "" \
  --tag True --tag-prefix "yxspec"
```

**失败埋点（on-failure 协议）** —— 本步**任何失败先记 fault 再停步**（不记就停 = 丢现场；severity/字段纪律与可选参数见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/fault-capture.py record --trace-root project/traceability --stage change \
  --node stage-infer --phase <gate|execute|post|dispatch|other> \
  --category <gate_missing_input|exec_error|post_missing_output|contract_mismatch|env_dep|prose_ambiguity|other> \
  --rc <失败命令退出码，机械抄> --repro "<可重放的失败命令行，机械抄>" \
  --evidence "<错误输出头几行/缺失路径，机械抄>"
```

> 本步收尾（台账/快照/埋点）按总纲「## 步协议」执行，收尾命令在同一轮响应中一并提交；未按协议收尾 = 本步未完成。
