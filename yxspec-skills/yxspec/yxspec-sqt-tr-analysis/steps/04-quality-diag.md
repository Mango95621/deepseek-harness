
> **本步原则**：量化判定由 run.py 正则计数机械裁决、语义判定由主 agent 按 §0.19 D 门控阈值逐条识别回填，严格分层——AI 禁改 run.py 计数、禁在 run.py rc≠0 时自报通过。D 门控阈值权威 §0.19（D1 量化覆盖率 ≥90% + 五要素语义完整率 ≥95% WARN 级 / D2 健壮性 BVA·异常 ≥10% / D3 鲁棒性超时 ≥5%·无效值 ≥10%·状态转换 ≥10% / D6 通信可靠性 / D8 生命周期）；D1/语义率分母 = testable（non-testable/pending 单独列示）；D2/D3 结构性不适用子项标 N/A 不计判并写理由，禁止硬判 0% 造成假 FAIL/假 PASS。D6/D8 本步只登记各文件贡献值，项目级 rollup 判定唯一执行点是 rollup-d6-d8 步——禁止各文件本文件级自判 blocked。诊断结果填充到对应文档 §7（不生成独立文件）。

## 会话台账（Step级）

**step 指标台账** —— post 通过后**必须**追加一行（append-only；停步也照记；字段纪律与可选参数见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/ledger-step.py --trace-root project/traceability --stage sqt-tr-analysis --node quality-diag \
  --action "<策略标识，<capability>/<impl>>" \
  --in <输入规模> --out <产出规模> --skipped <跳过数> --retry <重试数> --error <失败数> \
  --summary "<一句话 + 关键计数>"
```

**gate（前置门控）** —— 本步开始前确认**所需输入**就绪；缺任 → 停步，不得自报完成：

```bash
for p in project/specs/sqt-tr; do
  [ -e "$p" ] || { echo "gate: 输入缺失 $p"; exit 1; }
done
echo "gate: 输入就绪（1 项）"
```

**策略：tr-metrics（TR 量化计数，确定性脚本）** —— 对本轮路由类别的 TR 文件做机械正则计数并落留痕（阈值判定不在此步——本 cell 只产计数，门控阈值对照在 diag 语义半与 coverage-gate 完成）。`--review` 模式（对已有 TR 只诊断不重生成，旧 Gate R）从此步开始生效：按 `--category`/`--domain` 路由扫描已有文件直接计数，文件缺失 → rc=1（「目标类别 TR 文档不存在，请先执行生成模式」），本步不再触发重生成。

```bash
python3 project/traceability/mounts/scripts/quantify-tr-metrics.py --tr-dir project/specs/sqt-tr \
  --category <FUNC|NFR|IF|ALL> [--domain <fd>] \
  --func-glob "project/specs/sqt-tr/sqt-tr-func-*.md" --nfr-glob "project/specs/sqt-tr/sqt-tr-nfr-*.md" --if-glob "project/specs/sqt-tr/sqt-tr-if-*.md" \
  --tr-id-patterns "TR-FUNC-[A-Z0-9]+-\d{3},TR-NFR-[A-Z0-9]+-[A-Z0-9]+-\d{3},TR-IF-[A-Z0-9]+-\d{3}" \
  --numeric-pattern-struct "(?:≤|≥|=|<|>|±)\s*\d+(\.\d+)?|0x[0-9A-Fa-f]+|\d+~\d+" --numeric-pattern-units "\d+(\.\d+)?\s*(ms|s|条|次|%|℃|V|A|km/h|Hz|MB|GB|KB|dBm?|kPa|kg|mA|分钟|小时|h|byte|B|W|km|m|mm|cm|g|帧|bit|位|s²)" \
  --d2-bva-kw "BVA,边界值,边界点" --d2-invalid-kw "异常,无效值,非法,非法帧" \
  --d3-timeout-kw "超时,重试" --d3-invalid-kw "无效值,非法值,超范围,越界" --d3-state-kw "状态转换,状态迁移,无效转换" \
  --d6-offline-kw "周期报文,刷新,去重" --d8-lifecycle-kw "首次上电,冷启动,OTA,重启,复位,看门狗,USB 插拔" \
  --nfr-subsections "4.1,4.2,4.3,4.4,4.5,4.6,4.7,4.8" \
  --out project/inputs/extracted/sqt-tr-analysis/tr-metrics.json --json
```

`--json` 计数（逐文件 + 汇总）抄进步指标台账，并作为 diag 语义半与 coverage-gate 的判定输入：

| 计数 | 口径 |
|---|---|
| `tr_total` / `testable` / `non_testable` / `pending` | TR-ID 正则命中总数与 TR-STATUS 字面量分布（§0.16；分母口径 = testable，§0.19 D 度量口径注） |
| `quantified` / `quantify_rate` | 量化覆盖率分子（验证点含数字+单位模式）与比率 |
| `d2_bva` / `d2_invalid` / `d3_timeout` / `d3_invalid` / `d3_state` | D2/D3 各子项命中 TR 数（词表计数；结构性不适用子项由 diag 语义半标 N/A，脚本只报计数） |
| `nfr_subsections_present` | NFR 8 子类章节齐全度（8 子类清单权威 §0.2，锚 `4.1,4.2,4.3,4.4,4.5,4.6,4.7,4.8`） |
| `cmd_id_total` / `cmd_id_covered` / `completeness` | IF 完备性分母（§3.4 清单行）·分子（§4 表已覆盖 cmd_id）·比率（计数口径 §0.26） |
| `ref_total` / `ref_missing` | IF 协议引用完整率（「协议文档引用」列空值计数） |
| `d6_offline` / `d8_lifecycle` | D6/D8 各文件贡献值（词表计数，**只登记不判定**——项目级 rollup 判定唯一执行点是 rollup-d6-d8 步，禁止本文件级自判） |

rc 语义：`0` = 计数落盘（数值本身不判 PASS/FAIL）；`1` = 路由类别无任何 TR 文件可计数（--review 模式 Gate R 未过 / 生成模式产物缺失）→ 停步按模式处置。留痕落 `project/inputs/extracted/sqt-tr-analysis/tr-metrics.json`，post 门控可检。

**策略：section-fill（§7 质量诊断填充，语义半）** —— 量化计数已由 quantify 槽机械产出（`project/inputs/extracted/sqt-tr-analysis/tr-metrics.json`），本策略做语义级判定并把诊断结果**填充到对应文档 §7 章节（不生成独立文件）**；`--review` 模式（对已有 TR 只诊断不重生成，旧 Gate R）与本通道同源——文件已在则直接诊断回填 §7，不触发重生成。

**备料**：`project/traceability/mounts/templates`（§7 子节结构对齐权威——FUNC §7.1~§7.7，NFR/IF 按其模板 §7 子节）；`project/traceability/mounts/rules/sqt-constants.md` §0.19（D 门控阈值权威，执行口径 `§0.19（D1 量化覆盖率≥90% + 五要素语义完整率≥95% WARN；D2 BVA/异常≥10%；D3 超时≥5%/无效值≥10%/状态转换≥10%；IF cmd_id 完备性=100% + 协议引用=100%；D6 周期报文≥1（项目级 rollup）；D8 首次上电+OTA≥2（项目级 rollup，恒 WARN 级））`）；`project/inputs/extracted/sqt-tr-analysis/tr-metrics.json`（机械计数）。

**① 五要素语义完整率逐条识别（D1 子项，WARN 级）**：对本轮路由类别每条 testable TR，按五要素自检 checklist 逐要素在描述中找对应语义——①能否识别具体被测对象（禁「功能正常/系统正确/上报及时」无对象模糊话；伪结构同样不合格）、②有无前置态+输入值、③有无量化预期（禁模糊词）、④「语义维度」列是否标了 V 维度（V1~V6 / 已内建-PCT）、⑤有无可抓的外设协议层证据/可观测量。五项全 √ 才算语义完整；缺任一标 WARN 并记入 §7 问题清单（标明缺哪个要素）。完整率 = 语义完整 testable TR 数 / testable 总数，门控 ≥95%（§0.19）。分类别口径：NFR ④侧重 V2/V6、③量化值复用阈值列；IF ④恒已内建-PCT、⑤必须为外设协议层证据（§0.18.1）。

**② D2/D3 结构性不适用豁免判定**：各子项按**本文件功能域适用性**判定——结构性不适用子项（如纯本地指示域无外部输入值/无超时重试语义；纯协议域无可靠投递/周期刷新语义）标 `N/A(结构性不适用)`、不计入判定与分母、理由写入对应 §7 小节；其余适用子项全过则维度 PASS；全部子项均 N/A 时按 PASS 并写明理由。**禁止**把不适用子项硬判 0% 造成假 FAIL/假 PASS，禁止不说明理由静默跳过；D2「异常/无效值」与 D3「无效值输入」若为同一批 TR 只在一个维度计入、另一维度互引（§0.19 D 度量口径注）。

**③ §7 填充（Edit 现有文件，非重新生成）**——把机械计数与语义判定整合进各文件 §7：

- **§7.1 门控指标汇总表**：各维度实测值 vs 门控阈值 + PASS/WARN/FAIL（维度级词汇域 §0.24 块1：`PASS/WARN/FAIL`；`BLOCKED` 仅整体级）；D6/D8 两行「门控结果」列本步填 `待项目级 rollup` 占位（**禁止本文件级自判**——项目级判定唯一执行点是 rollup-d6-d8 步）。
- **§7.2~§7.6 各维度/专项分析**：D1 量化完整性（模糊词 TR 清单 + 改进建议 + 五要素语义完整率）、D2 健壮性（BVA/异常 TR 清单 + 缺口分析）、D3 鲁棒性缺口（超时/重试/无效值/状态转换清单）、D6 通信可靠性（可靠投递四场景覆盖表：投递保证/去重机制/顺序性保证/中断恢复）、D8 生命周期（关键节点覆盖表：首次上电/USB 插拔/OTA 升级/重启复位/看门狗）；IF 文件 §7.2 = cmd_id 完备性分析（未覆盖 cmd_id 清单：协议/未覆盖 cmd_id/命令名称/原因计划）。
- **§7.7（或 IF/NFR 末节）综合结论**：整体门控结果（PASS/WARN/BLOCKED，取值域 §0.24 块1；D6/D8 待 rollup 时不阻塞本文件当前状态）+ 关键风险 + 优先改进路径 + 下一步行动。

**④ 语义判定留痕收口**（rc≠0 停步——§7 未填充完整或与机械计数矛盾）：

```bash
python3 project/traceability/mounts/scripts/check.py --metrics project/inputs/extracted/sqt-tr-analysis/tr-metrics.json --tr-dir project/specs/sqt-tr \
  --category <FUNC|NFR|IF|ALL> --func-glob "project/specs/sqt-tr/sqt-tr-func-*.md" \
  --nfr-glob "project/specs/sqt-tr/sqt-tr-nfr-*.md" --if-glob "project/specs/sqt-tr/sqt-tr-if-*.md" \
  --sem-rate <五要素语义完整率 0~1> --tolerance 0.02 \
  --out project/inputs/extracted/sqt-tr-analysis/quality-diag.json --json
```

check 校验三件事：路由类别各文件 §7 标题存在且非空壳（无 `AI_FILL` 残留于 §7 门控表实测值/结果列）；`--sem-rate`（① 的识别结果）与 §7.2 登记值一致；`project/inputs/extracted/sqt-tr-analysis/tr-metrics.json` 计数与 §7 实测值同源（AI 禁改 run.py 计数）。留痕落 `project/inputs/extracted/sqt-tr-analysis/quality-diag.json`，post 门控可检。

> rc 语义：`0` = §7 填充完整（FAIL 项如实登记不阻塞本步——门控裁决归 coverage-gate）；`1` = §7 结构缺失/计数矛盾 → 修正 §7 后重跑 ④。D6/D8 项目级 rollup 与覆盖率门控在后续 rollup-d6-d8 / coverage-gate 步执行；本步不重复判定。

**post（后置门控）** —— 本步完成后确认**产出物**落盘；缺任 → 停步重做，不得自报完成：

```bash
for p in project/inputs/extracted/sqt-tr-analysis/tr-metrics.json project/inputs/extracted/sqt-tr-analysis/quality-diag.json; do
  [ -e "$p" ] || { echo "post: 产物缺失 $p"; exit 1; }
done
echo "post: 产物就绪（2 项）"
```

**step 快照（全局回溯点）** —— post 通过后把**本步产物**单独提交并打快照 tag（幂等/非仓不停步；回溯用法见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/snapshot-git-checkpoint.py --trace-root project/traceability --stage sqt-tr-analysis \
  --node quality-diag --outputs "project/inputs/extracted/sqt-tr-analysis/tr-metrics.json project/inputs/extracted/sqt-tr-analysis/quality-diag.json" --repo "" \
  --tag True --tag-prefix "yxspec"
```

**失败埋点（on-failure 协议）** —— 本步**任何失败先记 fault 再停步**（不记就停 = 丢现场；severity/字段纪律与可选参数见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/fault-capture.py record --trace-root project/traceability --stage sqt-tr-analysis \
  --node quality-diag --phase <gate|execute|post|dispatch|other> \
  --category <gate_missing_input|exec_error|post_missing_output|contract_mismatch|env_dep|prose_ambiguity|other> \
  --rc <失败命令退出码，机械抄> --repro "<可重放的失败命令行，机械抄>" \
  --evidence "<错误输出头几行/缺失路径，机械抄>"
```

> 本步收尾（台账/快照/埋点）按总纲「## 步协议」执行，收尾命令在同一轮响应中一并提交；未按协议收尾 = 本步未完成。
