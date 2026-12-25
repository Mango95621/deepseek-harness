
> **本步原则**：覆盖率门控由 run.py 确定性裁决（对照 tr-metrics 计数与 PRD 准则计数），AI 禁改计数、禁在门控不过时自报通过；阈值权威 §0.19（D1 量化覆盖率 ≥90% / IF cmd_id 完备性 =100%（完备性基线 = 协议合法 cmd_id 总数而非 PRD 接口需求条数，计数口径 §0.26））；任一不达标（FUNC/NFR 覆盖率<90% 或有准则未拆解；IF cmd_id 完备性<100% 或缺协议引用）→ 对应类别阶段状态强制 blocked，列出缺口清单。阶段状态词汇域 §0.24：completed / completed_with_warnings（D8 WARN）/ blocked。

## 会话台账（Step级）

**step 指标台账** —— post 通过后**必须**追加一行（append-only；停步也照记；字段纪律与可选参数见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/ledger-step.py --trace-root project/traceability --stage sqt-tr-analysis --node coverage-gate \
  --action "<策略标识，<capability>/<impl>>" \
  --in <输入规模> --out <产出规模> --skipped <跳过数> --retry <重试数> --error <失败数> \
  --summary "<一句话 + 关键计数>"
```

**gate（前置门控）** —— 本步开始前确认**所需输入**就绪；缺任 → 停步，不得自报完成：

```bash
for p in project/inputs/extracted/sqt-tr-analysis/tr-metrics.json project/inputs/extracted/sqt-tr-analysis/gate-status.json project/specs/sqt-tr; do
  [ -e "$p" ] || { echo "gate: 输入缺失 $p"; exit 1; }
done
echo "gate: 输入就绪（3 项）"
```

**策略：gate-rc（覆盖率量化门控，确定性脚本）** —— 读 `project/inputs/extracted/sqt-tr-analysis/tr-metrics.json`（quality-diag 同源计数）与 `project/inputs/extracted/sqt-tr-analysis/gate-status.json`（PRD 准则计数）对账阈值，rc 语义即门控结论；AI 禁改计数、禁在门控不过时自报通过。

```bash
python3 project/traceability/mounts/scripts/gate.py --metrics project/inputs/extracted/sqt-tr-analysis/tr-metrics.json --gate-status project/inputs/extracted/sqt-tr-analysis/gate-status.json \
  --category <FUNC|NFR|IF|ALL> --tr-dir project/specs/sqt-tr \
  --func-glob "project/specs/sqt-tr/sqt-tr-func-*.md" --nfr-glob "project/specs/sqt-tr/sqt-tr-nfr-*.md" --if-glob "project/specs/sqt-tr/sqt-tr-if-*.md" \
  --coverage-min 0.9 --completeness-min 1.0 \
  --sem-rate-min 0.95 --nfr-subsections-required 8 \
  --out project/inputs/extracted/sqt-tr-analysis/coverage-gate.json --json
```

门控项（阈值判定语义权威 `project/traceability/mounts/rules/sqt-constants.md` §0.19；阶段状态词汇域 §0.24）：

| # | 类别 | 门控项 | 阈值（config） | 不过 → |
|---|---|---|---|---|
| 1 | FUNC/NFR | 量化覆盖率 = 含具体数值的 testable TR / testable 总数 | ≥ `0.9` | rc=1：该类别阶段状态强制 `blocked`，缺口清单列出量化不足 TR 域/文件 |
| 2 | FUNC/NFR | PRD 验收准则覆盖对账（G4 无跳过）：上游 `req_id_total` 准则均有对应 TR 的 prd_id | 全覆盖 | rc=1：缺口清单列出未拆解准则 ID |
| 3 | FUNC/NFR | 五要素语义完整率（D1 子项 / CHK-SQTR-021） | ≥ `0.95` | **WARN 不阻塞**：阶段状态最高 `completed_with_warnings`，问题清单已在 §7 |
| 4 | NFR | 8 子类章节齐全度（§0.2 子类清单，OTHER 兜底保留） | = `8` | rc=1：缺口清单列出缺失子类节 |
| 5 | IF | cmd_id 完备性 = 已覆盖 / 协议合法 cmd_id 总数（基线 = 协议合法 cmd_id 总数而非 PRD 接口需求条数，计数口径 §0.26） | = `1.0` | rc=1：IF 类别 `blocked`，缺口清单列出未覆盖 cmd_id |
| 6 | IF | 协议文档引用完整率（按 §4 TR 表**第 4 列**逐 TR-IF 行判非空且为 markdown 链接——列定位，不用行尾空单元形态） | = `1.0` | rc=1：缺口清单列出缺引用/非链接 TR-ID |

**WARN 项（不阻塞，源未列为门控）**：③ 五要素语义完整率（逐文件扫取最小值；未登记即提示回填）与 ⑥ D2/D3 指标线（BVA·异常·无效值·状态转换 ≥10% / 超时·重试 ≥5%，阈值与源质量诊断表及模板 §7.1 门控阈值列逐字同源，口径一致故内联为脚本常量）——均只入 `warnings`，阶段状态最高 `completed_with_warnings`。

**复述结论**：向用户复述 `--json` 门控表——各门控项实测值 vs 阈值 + PASS/WARN/FAIL + 缺口清单；rc=1 停步按上表处置（不得 `--next`），全部达标（或仅 WARN）→ `--next` 进 cr-finalize。D6/D8 项目级结论已在 rollup-d6-d8 步回写 §7，本步只读不判。

> 幂等：门控是纯读判定，重跑安全；`--review` 模式（只诊断不重生成）同样走本步收口——`project/inputs/extracted/sqt-tr-analysis/tr-metrics.json` 即既有 TR 的计数。

**post（后置门控）** —— 本步完成后确认**产出物**落盘；缺任 → 停步重做，不得自报完成：

```bash
for p in project/inputs/extracted/sqt-tr-analysis/coverage-gate.json; do
  [ -e "$p" ] || { echo "post: 产物缺失 $p"; exit 1; }
done
echo "post: 产物就绪（1 项）"
```

**step 快照（全局回溯点）** —— post 通过后把**本步产物**单独提交并打快照 tag（幂等/非仓不停步；回溯用法见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/snapshot-git-checkpoint.py --trace-root project/traceability --stage sqt-tr-analysis \
  --node coverage-gate --outputs "project/inputs/extracted/sqt-tr-analysis/coverage-gate.json" --repo "" \
  --tag True --tag-prefix "yxspec"
```

**失败埋点（on-failure 协议）** —— 本步**任何失败先记 fault 再停步**（不记就停 = 丢现场；severity/字段纪律与可选参数见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/fault-capture.py record --trace-root project/traceability --stage sqt-tr-analysis \
  --node coverage-gate --phase <gate|execute|post|dispatch|other> \
  --category <gate_missing_input|exec_error|post_missing_output|contract_mismatch|env_dep|prose_ambiguity|other> \
  --rc <失败命令退出码，机械抄> --repro "<可重放的失败命令行，机械抄>" \
  --evidence "<错误输出头几行/缺失路径，机械抄>"
```

> 本步收尾（台账/快照/埋点）按总纲「## 步协议」执行，收尾命令在同一轮响应中一并提交；未按协议收尾 = 本步未完成。
