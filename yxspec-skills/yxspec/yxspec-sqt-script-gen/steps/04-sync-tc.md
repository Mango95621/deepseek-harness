
> **本步原则**：4 Tier 分流处置：Tier A 可录制 → gen-steps 步录制；Tier B 缺 MCP 能力 → 先 sync-api 补能力文档再 sync-tc；Tier C 仅手工 → 保留 @needs-translation + @manual，CI exclude；Tier D DSL 不规范 → 回流 sqt-case-design 按受控词汇重写（本命令只分流不回写）。FD_TO_FEATURE 映射以业务 sync_tc.py 为单一真相源（按 FD 短码定向到 features/{func,if,nfr} 下对应 fc*-*.feature，未登记短码大声失败、禁臆造路径；单一域可经 --domain 专用通道定向）； Behave-native 优先、抽象 DSL 不再翻译兜底；--no-strict 是逃生舱不推荐（未命中 step 仍写入的旧行为）；翻译率 <95% 或 Tier 不一致 = 不视为完成，停步回流处置。同步/翻译全部走业务脚本，禁止替代实现。

## 会话台账（Step级）

**step 指标台账** —— post 通过后**必须**追加一行（append-only；停步也照记；字段纪律与可选参数见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/ledger-step.py --trace-root project/traceability --stage sqt-script-gen --node sync-tc \
  --action "<策略标识，<capability>/<impl>>" \
  --in <输入规模> --out <产出规模> --skipped <跳过数> --retry <重试数> --error <失败数> \
  --summary "<一句话 + 关键计数>"
```

**gate（前置门控）** —— 本步开始前确认**所需输入**就绪；缺任 → 停步，不得自报完成：

```bash
for p in project/specs/sqt-tc project/tests/auto_test/features; do
  [ -e "$p" ] || { echo "gate: 输入缺失 $p"; exit 1; }
done
echo "gate: 输入就绪（2 项）"
```

**策略：feature-sync（SQT-TC → feature 同步）** —— 同步引擎是业务脚本 `gen_code.sync_tc`（内部完成：递归扫 `sqt-tc-*.md` 按 FD 抽 ```gherkin``` 块、TC-ID + Scenario 标题双键去重、Behave-native 优先搬运、sync-hash 指纹 diff 仅重写漂移项、hand-fixed 段保护），本 cell 只做透传调用 + 自检留痕。幂等：无漂移（报告 0 rewritten）时本步自跳。

**⇨ scope 自跳**：读 `project/inputs/extracted/sqt-script-gen/gate-status.json` 的 `modes_active`；未含 `sync-tc` → 本步自跳（零产物零写入，直接 `--next`）。

**① 透传面组装**：从 `project/inputs/extracted/sqt-script-gen/gate-status.json` 的 `run_parameters` 取模式专属参数，组装成业务脚本 CLI（**原样透传不翻译**）：`--fd=<FD,...>`（增量）/ `--dry` / `--wipe`（擦净重建）/ `--check-drift`（只审计漂移）/ `--domain=if-can`（专用域 → fc_if_can）/ `--no-strict`（逃生舱，默认严格模式——未命中 step_catalogue 阻止写入）。

**② 调业务引擎**（rc≠0 停步，沿 stdout/stderr 显式报告不合成成功）：

```bash
python3 project/traceability/mounts/scripts/tc_run.py --mode sync \
  --auto-test-root project/tests/auto_test --module gen_code.sync_tc \
  --pass-through="<组装好的透传参数串，如 --fd=MEDIA,SND --dry；取值以 -- 开头，必须用 = 形式传入>" --timeout 600 \
  --tc-dir project/specs/sqt-tc --report project/tests/auto_test/_temp/sync_report.md \
  --queues-dir project/tests/auto_test/sync_queues --tier-files "tier_a.txt,tier_b.txt,tier_c.txt,tier_d.txt" \
  --pass-rate-min 95 \
  --out project/inputs/extracted/sqt-script-gen/sync_tc_status.json --json
```

产出登记：`project/tests/auto_test/features/{func,if,nfr}/*.feature`（受管重建区）+ `project/tests/auto_test/_temp/sync_report.md`（同步报告；子模块内 `_temp/`，gitignored——**auto_test 子模块不是本仓 project/ 三分区管辖区，路径按旧文落业务仓**）+ `project/tests/auto_test/sync_queues/tier_{a,b,c,d}.txt`。**SQT-TC 源文档只读**（`project/specs/sqt-tc` 下 sqt-tc-*.md 是唯一真相源，本命令只读不改；SQT-TP / 能力文档同理）。

**③ C1~C4 自检（机械半落留痕，run.py 内完成）**：

| 检查项 | 机械判据（run.py 抽取） | 语义半（主 agent 复述确认） |
|---|---|---|
| [C1] 覆盖完整性 | 报告 rewritten/created/unmatched 计数落留痕 | 源文档每条非 @closed TC 均落到对应 feature |
| [C2] 翻译率 | 报告翻译成功率 ≥ `95`% 才算过 | 低于下限不视为完成 |
| [C3] Tier 分流一致 | `tier_a.txt,tier_b.txt,tier_c.txt,tier_d.txt` 四文件存在且行数与报告失败列表一致 | 队列与报告逐项对得上 |
| [C4] hand-fixed 保护 | 报告 skipped/protected 计数落留痕 | 含 `# hand-fixed` 的 scenario 未被覆盖 |

C2/C3 不过 → 停步回流处置（不视为完成），**不得带病提交**。

**④ Tier 分流处置**（4 Tier，本步只分流不回写）：

| Tier | 描述 | 处置 |
|---|---|---|
| A | AutoGenesis 可录制（参数槽自然语言） | 继续链上 gen-steps 步录制 MCP 调用 |
| B | 缺 MCP 能力（INJECT_FAULT / SET_GPIO） | 回 `sync-api` 补能力文档 → 再 sync-tc（本轮先记 Tier B 队列） |
| C | 仅手工执行（环境/EMC/实车） | 保留 `@needs-translation` + `@manual`，CI exclude（终态） |
| D | DSL 表达不规范 | 回流 sqt-case-design 按受控词汇模板重写（本命令外） |

**⑤ 子模块内独立提交**（①②④全过且非 `--dry`/`--check-drift` 模式）：auto_test 子模块内 `git add` features 变更 + `git commit -m "Added: <同步摘要：FD 范围/重写数/翻译率，取自留痕 JSON>"`；`--dry`/`--check-drift` 只出报告不写 feature → 跳过提交；**不 bump 主仓指针**。

**⑥ 台账**：透传参数 / 重写 feature 数 / 翻译率 / Tier a~d 队列行数 / 提交哈希抄进 step 指标台账；`--summary` 一句话结论后 `--next`。

> 追溯语义：`fc{NN}_{name}`（如 fc02_ble）是 SQTG 任务追溯用的模块编号，**不是 FD 短码**——格式与两个独立概念的权威见 `project/traceability/mounts/references/cross/sqt-strategy/steps/tp-render/strategies/render/chapter-compose/references/rules/sqt-constants.md` §0.8 / §0.3（该件为 SQT 全链常量单源，存在 `_sqt-constants.md` 项目覆盖件时优先；本命令只引节号不内联重述）；SQT-TC 映射行的 MODULE 字段（如 `BLE`）才复用 §0.3 FD 短码。

**post（后置门控）** —— 本步完成后确认**产出物**落盘；缺任 → 停步重做，不得自报完成：

```bash
for p in project/inputs/extracted/sqt-script-gen/sync_tc_status.json; do
  [ -e "$p" ] || { echo "post: 产物缺失 $p"; exit 1; }
done
echo "post: 产物就绪（1 项）"
```

**step 快照（全局回溯点）** —— post 通过后把**本步产物**单独提交并打快照 tag（幂等/非仓不停步；回溯用法见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/snapshot-git-checkpoint.py --trace-root project/traceability --stage sqt-script-gen \
  --node sync-tc --outputs "project/inputs/extracted/sqt-script-gen/sync_tc_status.json" --repo "" \
  --tag True --tag-prefix "yxspec"
```

**失败埋点（on-failure 协议）** —— 本步**任何失败先记 fault 再停步**（不记就停 = 丢现场；severity/字段纪律与可选参数见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/fault-capture.py record --trace-root project/traceability --stage sqt-script-gen \
  --node sync-tc --phase <gate|execute|post|dispatch|other> \
  --category <gate_missing_input|exec_error|post_missing_output|contract_mismatch|env_dep|prose_ambiguity|other> \
  --rc <失败命令退出码，机械抄> --repro "<可重放的失败命令行，机械抄>" \
  --evidence "<错误输出头几行/缺失路径，机械抄>"
```

> 本步收尾（台账/快照/埋点）按总纲「## 步协议」执行，收尾命令在同一轮响应中一并提交；未按协议收尾 = 本步未完成。
