
> **本步原则**：档位裁决与升格批准都是阻塞式人工决策——给出证据与推荐、不代裁；field-mapping 必须走「extracted 初稿 → 质量自检 → 人工协议审查（DP-3）→ git mv 升格」路径，禁止直写 TP_DIR 定版；升格后旧版永不覆盖（旧版作差分基线保留引用，ASPICE 可追溯）；初版只做纯 SOR 协议分析，不含应用源码交叉核对。

## 会话台账（Step级）

**step 指标台账** —— post 通过后**必须**追加一行（append-only；停步也照记；字段纪律与可选参数见总纲 §步协议）：

```
yxspec_ledger_step { traceRoot: 'project/traceability', stage: 'sqt-scaffold', node: 'mapping-derive', action: '<策略标识，<capability>/<impl>>', inputCount: <输入规模>, outputCount: <产出规模>, skipped: <跳过数>, retry: <重试数>, error: <失败数>, summary: '<一句话 + 关键计数>' }
```

**gate（前置门控）** —— 本步开始前确认**所需输入**就绪；缺任 → 停步，不得自报完成：

```bash
for p in project/traceability/sqt-scaffold/scope.json project/specs/sqt-tp/field-mapping-pairs.md project/inputs/clarify; do
  [ -e "$p" ] || { echo "gate: 输入缺失 $p"; exit 1; }
done
echo "gate: 输入就绪（3 项）"
```

**策略：apply（逐对档位裁决 + 生成 + 升格留痕）** —— D4 档位裁决（DP-2）与 D5 生成升格（DP-3）由同一条 DP 链串起，判据同源、产物同目录，故合为一步；**每次重入只推进一相**，完成判据 = 留痕件 `project/traceability/sqt-scaffold/mapping-derive.json` 落盘。

**相 ① 汇总四档判定证据 + 产出裁决件骨架（DP-2 前）** —— 对每个**已获批对**汇总档位证据（两侧协议版本比对、既有映射文档存在性、协议 changelog / 定制差异摘要），把证据与推荐档位写入报告 §5，并生成裁决件：

```
yxspec_sqt_promote_apply { workspaceRoot: '.', scope: 'project/traceability/sqt-scaffold/scope.json', mapping: '', tpDir: 'project/specs/sqt-tp', extractedDir: 'project/inputs/extracted', runtimeDir: 'project/traceability/sqt-scaffold', pairLedger: 'project/specs/sqt-tp/field-mapping-pairs.md', pairReport: 'project/inputs/extracted/field-mapping/field-mapping-pairs.md', writePending: true, lane: 'project/traceability/sqt-scaffold/mapping-derive.json' }
```

呈现四档矩阵后**停止等待用户选档**：

| 档 | 判定条件（人工裁决） | 动作 |
|---|---|---|
| ① 直接复用 | 两侧协议版本均未变 + 无实质定制差异 | **不生成**；登记复用结论与依据 |
| ② 增量复核 | 协议未变，但既有映射文档含代码锚点且实现侧已大改 | 只复核既有文档的代码锚点 / 「实现对照」块，修正失配锚点；映射主体不动 |
| ③ 差分重生成 | 单侧协议升版 | 按 prompt 生成新版，旧版作差分基线输入，重点核对升版 changelog 涉及字段/指令 |
| ④ 全量重生成 | 更换平台协议/总线协议，或无既有文档 | 按 prompt 从零生成（旧版仅作结构参考） |

`project/traceability/sqt-scaffold/mapping-derive-decisions.json` 的 `tier` 由用户逐对填写（**不得替用户选档**）；填完重入本步。

**相 ② 读回裁决 + 逐对生成（档②③④）**：

```
yxspec_sqt_promote_apply { workspaceRoot: '.', scope: 'project/traceability/sqt-scaffold/scope.json', mapping: '', tpDir: 'project/specs/sqt-tp', extractedDir: 'project/inputs/extracted', runtimeDir: 'project/traceability/sqt-scaffold', pairLedger: 'project/specs/sqt-tp/field-mapping-pairs.md', pairReport: 'project/inputs/extracted/field-mapping/field-mapping-pairs.md', recordDecisions: true, lane: 'project/traceability/sqt-scaffold/mapping-derive.json' }
```

- 档②③④：Read `project/traceability/mounts/references/field-mapping-gen-prompt.md`（**执行体**），按占位符表绑定该对取值（A/B 协议路径与版本、设备名、从机清单、总线类型、澄清编号范围、旧映射路径（档③）、输出目录 `project/inputs/extracted/field-mapping/{a}-{b}/`）后执行纯 SOR 协议分析（**不含应用源码交叉核对**——本资产时序上先于软件编码；代码级核对作为独立人工审查轮补充，不阻塞初版定版）。初稿落 extracted 区，**禁止直写** `project/specs/sqt-tp`。
- 初稿过提示词文末 **9 项质量自检清单**，逐项登记结果（不得制造假成功；未过 → 修正后复检）。
- 命名按 `文件名 {a}-{b}-field-mapping.md；{a}/{b} 为协议短名小写 kebab-case`。

**相 ③ DP-3 批准后升格（`git mv` 留痕，旧版永不覆盖）**：

```
yxspec_sqt_promote_apply { workspaceRoot: '.', scope: 'project/traceability/sqt-scaffold/scope.json', mapping: '', tpDir: 'project/specs/sqt-tp', extractedDir: 'project/inputs/extracted', runtimeDir: 'project/traceability/sqt-scaffold', pairLedger: 'project/specs/sqt-tp/field-mapping-pairs.md', pairReport: 'project/inputs/extracted/field-mapping/field-mapping-pairs.md', markPromoted: true, pair: '<MP-NN>', file: '<extracted 区初稿>', promotedPath: 'project/specs/sqt-tp/<a>-<b>-field-mapping.md', selfcheckJson: '<自检结果 JSON>', lane: 'project/traceability/sqt-scaffold/mapping-derive.json' }
```

- 呈现初稿 + 自检结果，**用户人工协议审查通过（DP-3）后方可升格**；`git mv` 保留历史。
- 升格后**尾注登记生成依据**：两侧协议版本 + 澄清编号范围 + DP-1/DP-2/DP-3 决策记录（批准人 / 时间）。
- **升版 = 新版差分/全量重生成后经 DP-3 再升格，旧版作为差分基线保留引用**（ASPICE 可追溯），永不覆盖。

**rc 语义**：`0` 该相推进完成；`2` 待人工裁决（档位未填 / DP-3 未批）→ 停步等待，**不得 `--next`**；`3` 无获批对。

**收口复述**：逐对复述工具返回 JSON 的档位分布（①复用 / ②复核 / ③差分 / ④全量）、pending 清单、升格路径；把 DP-2/DP-3 结论（对 ID / 档位 / 依据 / 裁决人 / 时间）写入本步台账 `decision` 字段。逐项过 `project/traceability/mounts/rules/promote-apply-acceptance.md`。

**post（后置门控）** —— 本步完成后确认**产出物**落盘；缺任 → 停步重做，不得自报完成：

```bash
for p in project/traceability/sqt-scaffold/mapping-derive.json; do
  [ -e "$p" ] || { echo "post: 产物缺失 $p"; exit 1; }
done
echo "post: 产物就绪（1 项）"
```

**step 快照（全局回溯点）** —— post 通过后把**本步产物**单独提交并打快照 tag（幂等/非仓不停步；回溯用法见总纲 §步协议）：

```
yxspec_snapshot_checkpoint { traceRoot: 'project/traceability', stage: 'sqt-scaffold', node: 'mapping-derive', outputs: ['project/traceability/sqt-scaffold/mapping-derive.json'], repo: '', tag: true, tagPrefix: 'yxspec' }
```

**失败埋点（on-failure 协议）** —— 本步**任何失败先记 fault 再停步**（不记就停 = 丢现场；severity/字段纪律与可选参数见总纲 §步协议）：

```
yxspec_fault_record { traceRoot: 'project/traceability', stage: 'sqt-scaffold', node: 'mapping-derive', phase: '<gate|execute|post|dispatch|other>', category: '<gate_missing_input|exec_error|post_missing_output|contract_mismatch|env_dep|prose_ambiguity|other>', rc: <失败命令退出码，机械抄>, repro: '<可重放的失败命令行，机械抄>', evidence: '<错误输出头几行/缺失路径，机械抄>' }
```

> 本步收尾（台账/快照/埋点）按总纲「## 步协议」执行，收尾命令在同一轮响应中一并提交；未按协议收尾 = 本步未完成。
```
```
