
> **本步原则**：覆盖率是量化硬门不是自评：每条 SQT-TR 可测试需求均有对应详细 TC、任一 FUNC TR 未归入对应功能域子章节 → 阶段状态强制 blocked 并列出未覆盖需求清单，禁止以『基本覆盖/大致齐全』话术放行。防悬挂是追溯红线：TC verifies 出现 SR- 前缀或引用不存在的 TR-ID → 报不合规并 blocked（防退化用 SYS-REQ 生成简版 TC）。防孤儿对账只报不删：孤儿/过期产物列 warnings 交人工确认（completed_with_warnings），严禁自动删除（可能是其他 scope 的现行产物）。non-testable 条目不计入覆盖率分母但必须在主索引 §11 有登记，缺登记视为 completed_with_warnings。自动化率分子/分母口径以 SQT-TP §11.5.4 为唯一定义（分子 = @automated 含 @known-fail；分母 = 全部 TC − @closed − @untested-by-design），禁止本命令另算口径。

## 会话台账（Step级）

**step 指标台账** —— post 通过后**必须**追加一行（append-only；停步也照记；字段纪律与可选参数见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/ledger-step.py --trace-root project/traceability --stage sqt-case-design --node coverage-gate \
  --action "<策略标识，<capability>/<impl>>" \
  --in <输入规模> --out <产出规模> --skipped <跳过数> --retry <重试数> --error <失败数> \
  --summary "<一句话 + 关键计数>"
```

**gate（前置门控）** —— 本步开始前确认**所需输入**就绪；缺任 → 停步，不得自报完成：

```bash
for p in project/specs/sqt-tc project/specs/sqt-tr project/inputs/extracted/sqt-case-design/context-inventory.json project/inputs/extracted/sqt-case-design/index-audit.json; do
  [ -e "$p" ] || { echo "gate: 输入缺失 $p"; exit 1; }
done
echo "gate: 输入就绪（4 项）"
```

**策略：quant-gate（覆盖率量化门控）** —— 纯机械裁决（覆盖率是量化硬门不是自评）；幂等：补用例后重跑本步复检。

```bash
python3 project/traceability/mounts/scripts/coverage_gate.py --tc-dir project/specs/sqt-tc --tr-dir project/specs/sqt-tr \
  --inventory project/inputs/extracted/sqt-case-design/context-inventory.json --index-report project/inputs/extracted/sqt-case-design/index-audit.json \
  --tr-func-glob "sqt-tr-func-*.md" --tr-nfr-glob "sqt-tr-nfr-*.md" \
  --tr-if-glob "sqt-tr-if-*.md" \
  --tr-id-pattern "TR-(FUNC|NFR|IF)-[A-Z0-9]+(?:-[A-Z0-9]+)*-[0-9]{3}" --tc-id-pattern "TC-(FUNC|NFR|IF)-[A-Z0-9]+(?:-[A-Z0-9]+)*-[0-9]{3}" \
  --verifies-field "需求追溯" --sr-prefix SR- \
  --archive-exclude project/.fresh-archive --out project/inputs/extracted/sqt-case-design/coverage-report.json --json
```

rc 语义（停步判据）：

| rc | 语义 | 处置 |
|---|---|---|
| 0 | 覆盖率 = 100% 且无悬挂/孤儿 | 通过，`--next` 进 cr-finalize |
| 2 | 带警告达标（孤儿产物待人工确认 / non-testable 缺 §11 登记） | `completed_with_warnings`：孤儿清单/登记缺口显式复述交人工确认，**不自动删除** |
| 1 | blocked（覆盖率 < 100% / FUNC TR 未归域 / verifies 防悬挂违规） | 停步：列出未覆盖需求清单逐条补用例（`--goto dispatch-worker` 重派对应子包），修复后重跑本步复检 |

五项量化判定：

| # | 判定 | 判据 | 失败处置 |
|---|---|---|---|
| 1 | **覆盖率 = 100%** | 每条 SQT-TR 可测试需求均有对应详细 TC（verifies 命中；non-testable 不计入分母但必须在 §11 有登记） | rc=1：blocked，列出未覆盖需求 |
| 2 | **FUNC 归域核查** | 每条 TR-FUNC 归入所属功能域子章节，且所属 §5.x 子章节至少含 1 条 TC-FUNC | rc=1：blocked，列出未归域 TR |
| 3 | **防孤儿对账（功能域闭环）** | 分文件集 == 本轮 SQT-TR 功能域/子类/协议集（fd/子类/协议超出集合的文件 → 孤儿清单）；反向每条 TC verifies 必须回指现存 TR | rc=2：孤儿清单交人工确认，不自动删除 |
| 4 | **防悬挂 verifies** | 每条 TC 的 verifies(TR-ID) 必须在 SQT-TR 中存在；命中 `SR-` 前缀或引用不存在的 TR → 不合规 | rc=1：blocked（禁退化用 SYS-REQ 生成简版 TC） |
| 5 | **自动化率口径登记** | 分子 = @automated TC 数（含 @known-fail）；分母 = 全部 TC − @closed − @untested-by-design——口径权威 SQT-TP `11.5.4` 唯一公式 | 只登记不在此设阈：不达标时阶段状态 blocked（完成条件 14），禁止另算口径（如简单 ÷ 总数） |

`--json` 计数（tr_total_testable / tr_covered / coverage_pct / func_tr_unmapped / orphans / dangling_verifies / auto_rate_numerator / auto_rate_denominator）抄进步指标台账；留痕落 `project/inputs/extracted/sqt-case-design/coverage-report.json`。

**阶段状态取值（源完成条件 #17 落位）**：本步 rc 是阶段状态的唯一裁决口——rc=0 → `completed`；rc=2 → `completed_with_warnings`；rc=1 → `blocked`（自动化率 < 70% 或报文完整性门控未过或覆盖率缺口或防悬挂违规时必为 blocked）。阶段状态与任务级状态分属两套枚举，引用时注明层级；本命令不再写 task 文件（任务台账由 core ledger 三层遥测承载）。

> 完成判据：coverage_pct = 100 且 dangling_verifies = 0（或 rc=2 的显式人工确认项已登记）。禁止在覆盖率缺口未清零时自报完成（不制造假成功）。

**post（后置门控）** —— 本步完成后确认**产出物**落盘；缺任 → 停步重做，不得自报完成：

```bash
for p in project/inputs/extracted/sqt-case-design/coverage-report.json; do
  [ -e "$p" ] || { echo "post: 产物缺失 $p"; exit 1; }
done
echo "post: 产物就绪（1 项）"
```

**step 快照（全局回溯点）** —— post 通过后把**本步产物**单独提交并打快照 tag（幂等/非仓不停步；回溯用法见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/snapshot-git-checkpoint.py --trace-root project/traceability --stage sqt-case-design \
  --node coverage-gate --outputs "project/inputs/extracted/sqt-case-design/coverage-report.json" --repo "" \
  --tag True --tag-prefix "yxspec"
```

**失败埋点（on-failure 协议）** —— 本步**任何失败先记 fault 再停步**（不记就停 = 丢现场；severity/字段纪律与可选参数见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/fault-capture.py record --trace-root project/traceability --stage sqt-case-design \
  --node coverage-gate --phase <gate|execute|post|dispatch|other> \
  --category <gate_missing_input|exec_error|post_missing_output|contract_mismatch|env_dep|prose_ambiguity|other> \
  --rc <失败命令退出码，机械抄> --repro "<可重放的失败命令行，机械抄>" \
  --evidence "<错误输出头几行/缺失路径，机械抄>"
```

> 本步收尾（台账/快照/埋点）按总纲「## 步协议」执行，收尾命令在同一轮响应中一并提交；未按协议收尾 = 本步未完成。
