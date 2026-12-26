
> **本步原则**：capability-api 的上游真相源是部署机服务代码 + 部署 wiki（由用户提供定位），不是项目 inputs；定位缺失的能力登记 [待确认]，禁止臆造端点；TP_DIR 下三类资产是跨阶段权威输入，严禁 move / 改写归档；raw/ 只读。

## 会话台账（Step级）

**step 指标台账** —— post 通过后**必须**追加一行（append-only；停步也照记；字段纪律与可选参数见总纲 §步协议）：

```
yxspec_ledger_step { traceRoot: 'project/traceability', stage: 'sqt-scaffold', node: 'inventory-capability', action: '<策略标识，<capability>/<impl>>', inputCount: <输入规模>, outputCount: <产出规模>, skipped: <跳过数>, retry: <重试数>, error: <失败数>, summary: '<一句话 + 关键计数>' }
```

**gate（前置门控）** —— 本步开始前确认**所需输入**就绪；缺任 → 停步，不得自报完成：

```bash
for p in project/traceability/sqt-scaffold/scope.json project/inputs/sqt-scaffold/readiness-report.md project/inputs/raw project/inputs/parsed; do
  [ -e "$p" ] || { echo "gate: 输入缺失 $p"; exit 1; }
done
echo "gate: 输入就绪（4 项）"
```

**策略：scan（三类资产就绪盘点，只盘点不生成）** —— 旧子流程 A 的机械半：一次扫描产出人读报告 + 机读摘要，后续生成步只读其一。

```
yxspec_sqt_readiness_scan { workspaceRoot: '.', scope: 'project/traceability/sqt-scaffold/scope.json', tpDir: 'project/specs/sqt-tp', rawDir: 'project/inputs/raw', protocolsDir: 'project/specs/protocols', parsedDir: 'project/inputs/parsed', autoTestRoot: 'project/tests/auto_test', clarifyDir: 'project/inputs/clarify', report: 'project/inputs/sqt-scaffold/readiness-report.md', summary: 'project/inputs/sqt-scaffold/readiness-summary.json' }
```

覆盖四项（旧子流程 A 逐项）：① 三类资产存在性 + 规模 + 头部生成依据登记情况（已存在者进「再生成档位建议」）；② auto_test 工具链就位性；③ SOR 可达性（`raw/` 协议文档清单、`protocols/` 元数据、澄清目录；索引缺失则回退直接检索）；④ 报告落 `project/inputs/sqt-scaffold/readiness-report.md`。**本步不生成任何资产、不设停步**。

- **幂等**：重跑只是重扫覆盖，无副作用；上游 SOR / 资产变更后重跑即刷新。
- **复述结论（必做）**：把工具返回 JSON 的 `asset_present_count`、`toolchain_ready` 与 `toolchain_pending`、`sor_source_count`、`warning_count` 逐条向用户复述——pending 与 warnings 不得静默。
- **作用域**：`scope.asset == "inventory"` 时，盘点报告即本轮结论；**不要**进入后续生成步（由用户裁决）。
- **补写档位建议（本步唯一人工判断动作）**：在报告 `## 5. 再生成档位建议` 节逐资产补写「①直接复用 / ②增量复核 / ③差分重生成 / ④全量重生成」的证据与推荐档位，供用户选档；档位裁决本身属下游生成步（DP-2），此处只给证据与推荐。

---

**策略：manual（外设能力 API 手册，旧子流程 B）** —— 结构唯一权威 = `project/traceability/mounts/templates/peripheral-skill-capability-api.md.tpl`；内容真相源 = **部署机（测试基础设施服务）的服务代码 + 部署 wiki**，由用户在会话中提供定位。

> **SOR 说明（重要）**：本资产上游真相源**不是项目 inputs**，而是部署机的服务代码 + 部署 wiki。定位缺失的能力登记待确认清单，**不得臆造端点**。

1. Read `project/traceability/mounts/templates/peripheral-skill-capability-api.md.tpl`（结构唯一权威）。**逐能力按本轮部署重写**，禁止照抄旧能力清单与端口；本步只覆盖 `project/specs/sqt-tp/peripheral_skill_capability_api.md` 一个文件。
2. 若存在旧项目手册，Read 作骨架参考（保留 §1/§2/§3 三段结构），内容仍须逐能力按新部署重写。
3. 按部署实际启用的能力逐个生成：§1.2 服务总览 → §2 逐能力（端点总表 + 逐端点 curl / 请求字段表 / 响应示例）→ §3 附录。模板字段在上游信息缺失时填 `TBD — 待确认` 并列入待确认清单；禁止省略、合并模板定义字段，禁止臆造填充。
4. 待确认项集中登记：文档内 `[待确认]` 标记 + 向用户复述清单（旧「任务文件清单」的载体已归台账，见下）。
5. 头部登记上游真相源（部署代码定位 + commit + wiki 文档名/版本）。
6. 用户提供不了任何部署定位 → **停步上报**（`blocked`），不得凭记忆编造能力清单。

**校验收口（auto_test 就位时）**：经 `sqt-script-gen` 宿主工具 `yxspec_sqt_diff_run` 委托 `gen_code.sync_api` 做三表比对：

```
yxspec_sqt_diff_run { mode: 'diff', autoTestRoot: 'project/tests/auto_test', module: 'gen_code.sync_api', capApiDoc: 'project/specs/sqt-tp/peripheral_skill_capability_api.md', mcpClient: 'project/tests/auto_test/features/steps/mcp_client.py', genCodeEngine: 'project/tests/auto_test/gen_code/gen_code_engine.py', out: '<sync_api 差异留痕 JSON 路径>', json: true }
```

报告三表差异 → 按差异补写五处登记（`MCP_PORT` / `SERVICE_MAP`+`API_PATH_MAP` / `SVC_PREFIX` / `mcp_ports`）→ 复跑至 0 不一致。工具链**未就位**时记 **pending 校验项**（在台账与产物内标注），不阻塞本步。三表/五处登记的代码改动发生在 auto_test 子模块内——按子模块提交纪律在子模块内独立提交（前缀 Added/Fixed），**不 bump 主仓子模块指针**。

**验收**：逐项过 `project/traceability/mounts/rules/acceptance.md` 后向用户复述结论；`[待确认]` 与 pending 项逐条列出。

**post（后置门控）** —— 本步完成后确认**产出物**落盘；缺任 → 停步重做，不得自报完成：

```bash
for p in project/specs/sqt-tp/peripheral_skill_capability_api.md project/inputs/sqt-scaffold/readiness-report.md project/inputs/sqt-scaffold/readiness-summary.json; do
  [ -e "$p" ] || { echo "post: 产物缺失 $p"; exit 1; }
done
echo "post: 产物就绪（3 项）"
```

**step 快照（全局回溯点）** —— post 通过后把**本步产物**单独提交并打快照 tag（幂等/非仓不停步；回溯用法见总纲 §步协议）：

```
yxspec_snapshot_checkpoint { traceRoot: 'project/traceability', stage: 'sqt-scaffold', node: 'inventory-capability', outputs: ['project/specs/sqt-tp/peripheral_skill_capability_api.md', 'project/inputs/sqt-scaffold/readiness-report.md', 'project/inputs/sqt-scaffold/readiness-summary.json'], repo: '', tag: true, tagPrefix: 'yxspec' }
```

**失败埋点（on-failure 协议）** —— 本步**任何失败先记 fault 再停步**（不记就停 = 丢现场；severity/字段纪律与可选参数见总纲 §步协议）：

```
yxspec_fault_record { traceRoot: 'project/traceability', stage: 'sqt-scaffold', node: 'inventory-capability', phase: '<gate|execute|post|dispatch|other>', category: '<gate_missing_input|exec_error|post_missing_output|contract_mismatch|env_dep|prose_ambiguity|other>', rc: <失败命令退出码，机械抄>, repro: '<可重放的失败命令行，机械抄>', evidence: '<错误输出头几行/缺失路径，机械抄>' }
```

> 本步收尾（台账/快照/埋点）按总纲「## 步协议」执行，收尾命令在同一轮响应中一并提交；未按协议收尾 = 本步未完成。
