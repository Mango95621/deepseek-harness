
> **本步原则**：主索引是汇总索引文档不是详情搬运：Worker 已将详细用例直写 project/specs/sqt-tc/{func,nfr,if}/ 最终位置，本步只聚合统计、汇总表与文件引用链接，不复制 Meta/Logic 详情、严禁 LLM 重渲染退化——合并/引用一律字节级指向 worker 已生成的完整帧（历史污染头号来源）。§3.4 功能域汇总表由 worker 返回 tc_func_by_domain 统计生成；§10 基于 collect 三清单按类别（FUNC/NFR/IF）分节（缺口 ID/所属 TC-ID/缺口说明/建议归属 step 域），是 sqt-script-gen 决策的直接输入；§11 non-testable 登记表（TRC-02 根治）字段 TR-ID/替代验证方式/责任人/证据位置/状态，无条目保留空表头 + 『本轮无 non-testable 需求』说明（不省略本节）；已知缺陷与能力缺口不在分类文件重复承载，统一聚合 §10。文件存在性 + 时效校验不过 → 阶段 blocked 回退对应 worker 重生成，不静默跳过。

## 会话台账（Step级）

**step 指标台账** —— post 通过后**必须**追加一行（append-only；停步也照记；字段纪律与可选参数见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/ledger-step.py --trace-root project/traceability --stage sqt-case-design --node master-index \
  --action "<策略标识，<capability>/<impl>>" \
  --in <输入规模> --out <产出规模> --skipped <跳过数> --retry <重试数> --error <失败数> \
  --summary "<一句话 + 关键计数>"
```

**gate（前置门控）** —— 本步开始前确认**所需输入**就绪；缺任 → 停步，不得自报完成：

```bash
for p in project/specs/sqt-tc project/inputs/extracted/sqt-case-design/context-inventory.json project/inputs/extracted/sqt-case-design/collect-summary.json; do
  [ -e "$p" ] || { echo "gate: 输入缺失 $p"; exit 1; }
done
echo "gate: 输入就绪（3 项）"
```

**策略：summarize（主索引聚合 + 分文件时效校验）** —— ① 时效校验（run.py 前置，rc≠0 停步回退）→ ② 主索引聚合生成 → ③ 复述结论。幂等：主文件已存在且本轮校验 rc=0 → ② 可重入覆盖（确定性再生成）。

**① 分文件存在性 + 时效校验（旧 Step 8 强制校验逐字）**：

```bash
python3 project/traceability/mounts/scripts/index_check.py --tc-dir project/specs/sqt-tc --inventory project/inputs/extracted/sqt-case-design/context-inventory.json \
  --subdirs "func,nfr,if" --date-prefix "date:" \
  --archive-exclude project/.fresh-archive --out project/inputs/extracted/sqt-case-design/index-audit.json --json
```

- 预期分文件集 = `project/inputs/extracted/sqt-case-design/context-inventory.json` 拆包清单的 output_path 全集（FUNC 按域 / NFR 按子类 / IF 按协议）；盘点摘要 `if_blocked=true` 时校验跳过 IF 预期（Gate 6 软门下无 IF 产物为合法态）；
- 任一缺失 / frontmatter date 非本轮 / `#### TC-` 标题空壳 → rc=1：**阶段 blocked，回退对应 worker 重生成**（`--goto dispatch-worker`），不得静默跳过、不得带病聚合；
- `--json` stats（expected_files / present_files / stale_files / empty_titles）抄进步指标台账。

**② 主索引聚合生成**——`project/specs/sqt-tc/sqt-tc-<spec_id>.md`（spec_id 取自 `project/config/yxspec.json`，禁止硬编码；单次 Write ≤ 50 行超出 Edit 追加）：

| 章节 | 内容来源 | 纪律 |
|---|---|---|
| §1~§4 元信息层 | 文档信息 + 变更履历 + 范围目标 + 判定标准；§3.4 功能域汇总表 | §3.4 由 worker 返回 `tc_func_by_domain` 统计生成（名称/关联需求数/TC 总数/优先级分布/自动化率） |
| §5.1~§5.N FUNC 汇总 | 各 `func/sqt-tc-func-{fd}-{spec_id}.md` | 每域：概述 + 汇总表（TC-ID/标题/verifies/优先级/自动化覆盖等级）+ 分文件链接；**只聚合不搬运详情** |
| §6.1~§6.8 NFR 汇总 | 各 `nfr/sqt-tc-nfr-{subtype}-{spec_id}.md` | 同上（子类概述 + 汇总表 + 链接） |
| §7 IF 汇总 | 各 `if/sqt-tc-if-{protocol}-{spec_id}.md` | 按协议子章节（协议概述 + cmd_id 总数 + TC 总数 + 汇总表 + 链接）；`if_blocked=true` 时本节写 blocked 登记段（原因引用 gate-status 警告原文 + 补源三方案），不落空协议章节 |
| §8~§9 追溯 + 覆盖率 | 全量 TC 汇总 | 追溯矩阵 + 覆盖率统计（终值由 coverage-gate 步裁决，此处登记预统计） |
| §10 缺口聚合 | `project/inputs/extracted/sqt-case-design/collect-summary.json` 三清单 | 按 FUNC/NFR/IF 分节（缺口 ID / 所属 TC-ID / 缺口说明 / 建议归属 step 域）；**sq t-script-gen 决策直接输入**；不在分类文件重复承载 |
| §11 non-testable 登记表 | `project/inputs/extracted/sqt-case-design/context-inventory.json` non_testable 预收集 | 字段：TR-ID / 替代验证方式（取自 SQT-TR G5）/ 责任人（默认 `TBD — 待项目经理指派`）/ 证据位置（默认 `TBD — 待补充`）/ 状态（默认 pending）；无条目保留空表头 + 「本轮无 non-testable 需求」说明（**不省略本节**） |

分文件存储规则（worker 已遵守，本步仅校验）：子目录 `func,nfr,if` 已由 worker 创建；每个分类文件必须套对应模板骨架（frontmatter + `#### TC-` 标题 + 尾部追溯矩阵/覆盖率统计/待澄清项章节）。**严禁 LLM 重渲染退化**——合并/引用一律字节级指向 worker 已生成的完整帧（历史污染头号来源）。

**③ 复述结论**：主文件路径 + §5/§6/§7 子章节数 + §10 三清单条数 + §11 登记数；`--json` stats 抄台账。

> 完成判据：主文件落盘且 §1~§11 全章节就位 + ① 校验留痕 `project/inputs/extracted/sqt-case-design/index-audit.json` rc=0。禁止在分文件缺失时自报完成。

**post（后置门控）** —— 本步完成后确认**产出物**落盘；缺任 → 停步重做，不得自报完成：

```bash
for p in project/inputs/extracted/sqt-case-design/index-audit.json; do
  [ -e "$p" ] || { echo "post: 产物缺失 $p"; exit 1; }
done
echo "post: 产物就绪（1 项）"
```

**step 快照（全局回溯点）** —— post 通过后把**本步产物**单独提交并打快照 tag（幂等/非仓不停步；回溯用法见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/snapshot-git-checkpoint.py --trace-root project/traceability --stage sqt-case-design \
  --node master-index --outputs "project/inputs/extracted/sqt-case-design/index-audit.json" --repo "" \
  --tag True --tag-prefix "yxspec"
```

**失败埋点（on-failure 协议）** —— 本步**任何失败先记 fault 再停步**（不记就停 = 丢现场；severity/字段纪律与可选参数见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/fault-capture.py record --trace-root project/traceability --stage sqt-case-design \
  --node master-index --phase <gate|execute|post|dispatch|other> \
  --category <gate_missing_input|exec_error|post_missing_output|contract_mismatch|env_dep|prose_ambiguity|other> \
  --rc <失败命令退出码，机械抄> --repro "<可重放的失败命令行，机械抄>" \
  --evidence "<错误输出头几行/缺失路径，机械抄>"
```

> 本步收尾（台账/快照/埋点）按总纲「## 步协议」执行，收尾命令在同一轮响应中一并提交；未按协议收尾 = 本步未完成。
