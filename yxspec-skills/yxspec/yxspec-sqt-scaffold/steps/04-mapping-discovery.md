
> **本步原则**：映射对由三类信号（结构/内容/文档）举证，零语义交集的异侧对标低置信度、同为 A 或同为 B 不构成对；DP-1 是阻塞式人工决策——呈现证据后停止等待，**不得依据置信度自动放行任何对**；协议是否「实质变更」误判的代价是整个 IF 域测试基线漂移，必须人签字。

## 会话台账（Step级）

**step 指标台账** —— post 通过后**必须**追加一行（append-only；停步也照记；字段纪律与可选参数见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/ledger-step.py --trace-root project/traceability --stage sqt-scaffold --node mapping-discovery \
  --action "<策略标识，<capability>/<impl>>" \
  --in <输入规模> --out <产出规模> --skipped <跳过数> --retry <重试数> --error <失败数> \
  --summary "<一句话 + 关键计数>"
```

**gate（前置门控）** —— 本步开始前确认**所需输入**就绪；缺任 → 停步，不得自报完成：

```bash
for p in project/traceability/sqt-scaffold/scope.json project/inputs/raw project/inputs/parsed; do
  [ -e "$p" ] || { echo "gate: 输入缺失 $p"; exit 1; }
done
echo "gate: 输入就绪（3 项）"
```

**策略：scaffold（映射对发现报告 + DP-1 裁决）** —— 盘点是机械半、侧别与配对信号判定是语义半，两者合为「产出发现报告」一件事；报告即 DP-1 的决策载体。

**① 扫描 + 报告骨架（D1/D3 机械半；幂等：SOR 未变且报告在 → 复用，含已填裁决区，不覆盖）**：

```bash
python3 project/traceability/mounts/scripts/pairing-scaffold.py --workspace-root . \
  --scope project/traceability/sqt-scaffold/scope.json \
  --protocols-dir project/specs/protocols --raw-dir project/inputs/raw \
  --parsed-dir project/inputs/parsed --clarify-dir project/inputs/clarify \
  --knowledge-index project/knowledge/index.md \
  --ledger project/specs/sqt-tp/field-mapping-pairs.md --out project/inputs/extracted/field-mapping/field-mapping-pairs.md \
  [--rescan]
```

- `--rescan` 仅在用户明确要求强制重扫时加（默认复用；旧 `--rescan` 语义逐字保留）。
- **rc 语义**：`0` 报告就绪；`2` D1 零候选（Gate 3）→ 报告仍落盘作为判定依据，**停步上报「扫描范围 + 侧别判定依据」**。

**② 侧别与配对信号判定（D2 语义半，agent 补写报告 §1/§2/§3）** —— 扫描范围按优先序：`protocols/*.json` 结构化元数据 → `raw/` 协议文档（先读 `project/knowledge/index.md` 定位候选源行，索引缺失回退直接检索）→ `parsed/` 解析结果（降级源）→ `clarify/` 澄清记录（裁决源）。判据权威 = `project/traceability/mounts/rules/pairing-signals.md`：

| 信号类 | 判定内容 |
|---|---|
| 结构信号 | 协议范围声明中的设备角色：**A 型**（设备 ↔ 平台/服务器/云端，连接类）/ **B 型**（设备 ↔ 从机/外设，总线制式）；同一被测设备名出现在两份协议的范围声明中 |
| 内容信号 | 字段语义交集：B 侧采集物理量 ↔ A 侧上报字段同名/同物理量；A 下行控制指令 ↔ B 控制命令语义对应；透传/查询通道对应 |
| 文档信号 | 协议间交叉引用；PRD / SYS-ARCH 数据流描述（采集→上报链路）；澄清记录中的链路裁决 |

按 `project/traceability/mounts/templates/mapping-pair-discovery-report.md.tpl` 的结构逐份协议判定侧别与配对证据，产出候选映射对表（对 ID `MP-NN` / A 协议 / B 协议 / 三类信号证据 / 置信度 / 推荐）与排除记录。**低置信度对默认建议否决**。

**③ DP-1 配对裁决（阻塞式人工决策点）** —— 呈现发现报告（证据 + 置信度 + 推荐）后**停止等待**用户逐对批准/否决/修改；**不得依据置信度自动放行任何对**。裁决结果（逐对 approved/rejected + 裁决人 + 时间）回写报告 §4 确认区，并把对 ID / 结论 / 依据 / 裁决人 / 时间登记进本步台账 `decision` 字段。

**④ 首轮裁决完成后升格台账** —— 用 `git mv project/inputs/extracted/field-mapping/field-mapping-pairs.md project/specs/sqt-tp/field-mapping-pairs.md` 升格为**长期台账**（项目内映射对集合 + 生命周期的登记载体；后续 `--mapping=<pair-id>` 与 `--rescan` 均以台账为基准）。

**⑤ 裁决留痕（本步 post 判据）** —— 报告被 `git mv` 搬走后初稿路径即不存在，故本步完成以**裁决留痕**为准：把 DP-1 结论写入 `project/traceability/sqt-scaffold/mapping-discovery.json`：

```json
{"dp": "DP-1", "at": "<YYYY-MM-DD HH:MM:SS>", "decider": "<裁决人>",
 "approved": [{"pair_id": "MP-01", "a": "<A 协议短名>", "b": "<B 协议短名>"}],
 "rejected": ["MP-02"], "ledger": "project/specs/sqt-tp/field-mapping-pairs.md",
 "note": "<修正意见 / 待用户补充证据的对>"}
```

- **未获任何批准对也算完成**（留痕里 `approved` 为空 + 向用户复述「无对进入生成」）；禁止为凑产物伪造批准。
- 报告与留痕都不得出现「依据置信度自动放行」的痕迹。

**post（后置门控）** —— 本步完成后确认**产出物**落盘；缺任 → 停步重做，不得自报完成：

```bash
for p in project/traceability/sqt-scaffold/mapping-discovery.json; do
  [ -e "$p" ] || { echo "post: 产物缺失 $p"; exit 1; }
done
echo "post: 产物就绪（1 项）"
```

**step 快照（全局回溯点）** —— post 通过后把**本步产物**单独提交并打快照 tag（幂等/非仓不停步；回溯用法见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/snapshot-git-checkpoint.py --trace-root project/traceability --stage sqt-scaffold \
  --node mapping-discovery --outputs "project/traceability/sqt-scaffold/mapping-discovery.json" --repo "" \
  --tag True --tag-prefix "yxspec"
```

**失败埋点（on-failure 协议）** —— 本步**任何失败先记 fault 再停步**（不记就停 = 丢现场；severity/字段纪律与可选参数见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/fault-capture.py record --trace-root project/traceability --stage sqt-scaffold \
  --node mapping-discovery --phase <gate|execute|post|dispatch|other> \
  --category <gate_missing_input|exec_error|post_missing_output|contract_mismatch|env_dep|prose_ambiguity|other> \
  --rc <失败命令退出码，机械抄> --repro "<可重放的失败命令行，机械抄>" \
  --evidence "<错误输出头几行/缺失路径，机械抄>"
```

> 本步收尾（台账/快照/埋点）按总纲「## 步协议」执行，收尾命令在同一轮响应中一并提交；未按协议收尾 = 本步未完成。
