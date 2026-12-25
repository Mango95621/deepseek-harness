
> **本步原则**：铁律：① 逐条不跳步——每条 TR 必须逐维核验并落到证据，不得跳条、不得以脚本默认 8/8 或机械预扫代替逐条 8 维核验（过滤模式只改呈现节奏）；② 证据必指原始文档——「来源原文」引用 PRD/协议/法规逐字原文（含行号锚点），依据来源用可跳转相对链接，禁止引用 TR 文档里「> PRD 验收准则」整理行；③ 追溯必点开、量化必对账、观测必外部可观测；④ 问题项 Claude 不代决——问题行固定「待裁决」，用户看报告时统一裁决；模式 A 的逐条裁决由用户拍板，Claude 不得代判；⑤ 被审 TR 文件只读（本步零源文件写入）。

## 会话台账（Step级）

**step 指标台账** —— post 通过后**必须**追加一行（append-only；停步也照记；字段纪律与可选参数见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/ledger-step.py --trace-root project/traceability --stage tr-manual-review --node item-review \
  --action "<策略标识，<capability>/<impl>>" \
  --in <输入规模> --out <产出规模> --skipped <跳过数> --retry <重试数> --error <失败数> \
  --summary "<一句话 + 关键计数>"
```

**gate（前置门控）** —— 本步开始前确认**所需输入**就绪；缺任 → 停步，不得自报完成：

```bash
for p in project/inputs/tr-review/scope.json; do
  [ -e "$p" ] || { echo "gate: 输入缺失 $p"; exit 1; }
done
echo "gate: 输入就绪（1 项）"
```

**策略：dim8（逐条 8 维审查，旧 Step 3 + Step 3.5）** —— 本步是审查的**核心**：对 scope.json 内**每一条 TR** 完成完整 8 维核验并落到证据，产出逐条判定与语义事实。

**0. 权威件（执行前 Read 一次，全程复用）** —— 判定细则不在本文重复，一律以权威件为准：

- `project/traceability/mounts/references/review-tr-common.yaml` —— 8 维 33 条检查项 + 4 条 Blocking（001 全覆盖 / 009 判据明确 / 012 量化覆盖达标 / 019 来源真实）；
- `project/traceability/mounts/references/review-tr-common-guide.md` —— 5 步审查流程（覆盖矩阵 → 三连问 → 模糊词/量化 → 冲突/粒度/分布 → 风险/治理）；
- `project/traceability/mounts/references/anti-patterns.md` —— 14 条审查者反模式黑名单（**执行前必读**）；
- `project/traceability/mounts/references/severity-rubric.md` —— 高频问题严重度统一裁决口径（降跨审查员判定漂移）。

**1. 逐条判定（每条 TR 一轮，不得跳条、不得合并「批量通过」）** —— 按 `project/traceability/mounts/templates/tr-item-verdict.md.tpl` 逐格判定：

1. **8 维核验**：A 完整性（删条缺口检验）/ B 可测性（激励·观测·判据三问，观测须外部可观测）/ C 精确性（量化值+单位+判定边界，模糊词零容忍）/ D 原子性（单断言检验）/ E 追溯性（prd_id/协议引用**点开**核验真实且语义对应）/ F 一致性（与其它 TR 冲突·重复）/ G 风险（优先级与频率×影响一致、安全/法规标注）/ H 治理（章节·编号·诊断自证·待澄清闭环）——每维给出 `✓/✗` 并写清该维判定依据。
2. **综合判定符号**：`合理✅ / 基本合理⚠️ / 存疑❌ / 冲突🔀` + `X/8`（✓ 的个数）；同 TR 同维多问题时取**最严重等级**（🔀 > ❌ > ⚠️ > ✅）。
3. **证据三元组（强制）**：每条裁决附「依据来源 / 来源原文 / 位置」——依据来源用可跳转相对链接（基准 `project/inputs/raw`，基准深度按报告所在目录统一）；**来源原文引用原始文档（PRD/协议/法规）逐字原文含行号锚点**，禁止引用 TR 文档里的验收准则整理行（源反模式第 12 条）；PASS 给 ≥1 条支撑依据，FAIL/WARN 每个问题给 ≥1 条缺陷证据。
4. **裁决**：PASS（8 维全 ✓）/ WARN（Minor 问题，可带条件放行）/ FAIL（Major/Blocking 问题）——严重度严格按检查单预定义分级与 `project/traceability/mounts/references/severity-rubric.md`，不得降级；问题编号 `ISSUE-{域}-{n}`。
5. **问题项固定「待裁决」**：问题只记录、不代决（源反模式第 14 条：Claude 不代替用户裁决问题项）。

**2. 按模式裁决节奏（源 Step 1.0 模式确认结果，写在 scope.json 的 `mode`）** —— 三种模式**都逐条判定 + 附证据**，差别只在呈现与裁决节奏：

| 模式 | 节奏 |
|---|---|
| A 逐条裁决 | 单轮展示 ≤`10` 条（默认 `5` 条/轮）TR 骨架字段 + 8 维判定 + 建议裁决，**裁决由用户拍板**；每轮展示累计进度（已审 X/Y，问题 N）并确认继续；可随时「只审 WARN/FAIL 重点」 |
| B 过滤 | 逐条核验后，合理✅ 汇总带过（按域/按节列 TR-ID，不打断用户）；存疑❌/冲突🔀/基本合理⚠️ 入问题记录、**观察⚠️（待澄清已登记 / 措辞级 / 能力缺口）入 `observations` 观察清单**，全部待用户统一裁决；不做逐条交互 |
| C 自主终审 | 全量逐条核验并**自裁决**（PASS/WARN/FAIL + 符号画像），问题项全部入报告待用户终审；≥`1000` 条或 `True` 判定的多文件全量 → 走第 3 节并行编排 |

**3. 模式 C 并行编排（按文件派发只读 subagent）** —— 逐条核验与证据义务不变，仅并行化执行：

- **派发条件**：TR 总数 ≥ `1000` 或多文件全量；命中即派发，否则主 agent 单分片直判。
- **校准先行**：主编排器先**人工初审 ≥`3` 条**代表性 TR 作为判定风格基准，随 prompt 喂给全部 subagent（保证跨文件一致性）。
- **盲派发**：每个被审文件一个 subagent（宿主通用 subagent，无固定 model/tools）；prompt 内嵌：权威三件路径（`project/traceability/mounts/references/review-tr-common.yaml` / `project/traceability/mounts/references/review-tr-common-guide.md` / `project/traceability/mounts/references/anti-patterns.md`）、目标文件绝对路径、上游原文路径（PRD/协议）、**铁律复述**（不跳条 / 不默认 8/8 / 来源原文必指原始文档 / 观测必外部可观测 / 问题项「待裁决」不代决）、校准示例、结构化输出格式（`### TR-ID — 符号（X/8），裁决` + 8 维串 + 证据三元组 + 问题编号）、只读约束（不得改被审文件）。
- **并发纪律（工具调用粒度，硬要求）**：**必须在同一批次里一次性发出全部文件的派发调用**（或 `run_in_background` 后统一等待），**禁止逐个阻塞等待**——逐个等即退化为串行，总耗时等于各文件之和。
- **拼装落盘**：subagent 判定明细写各自工作文件 `project/traceability/tr-review/dispatch/items-<file-stem>.json`（**不得落 project/ 之外**；旧 `project/traceability/spawn/` 类位置作废）；返回值**只给摘要**（符号计数 / 问题计数 / 最值得关注 3 条），禁止回传逐条全文（防上下文溢出）。
- **收口不一**：逐条合成与 items.json 落盘由主 agent 收口，subagent 不写 items.json；各工作文件的证据链接基准随中央报告统一修正深度。

**4. 落盘契约（两个产物，源「输出」第 2/7 项 + score-tr-schema §5）**：

- `project/inputs/tr-review/items.json` —— 逐条判定汇总。schema：
  `{items_version, produced_by, mode, per_tr:[{tr_id, file, dims{A..H}, dims_passed, symbol, verdict, evidence:[{dim,source,quote,location}], issues:[{issue_id,severity,dim,desc,evidence{source,quote,location},suggest,decision:"待裁决"}], observations:[{desc,kind}], decision:"待裁决"}], blocking_gates:{"CHK-TRC-001":bool,"CHK-TRC-009":bool,"CHK-TRC-012":bool,"CHK-TRC-019":bool}, facts_files:[…], counts:{total,pass,warn,fail,blocking,major,minor,symbols{…}}}`
  —— `observations` 收观察清单（待澄清已登记 / 措辞级 / 能力缺口），供报告 §3 观察节；`counts` 是自报值，机械复核由 verdict-derive 步重算（不一致即「未收敛」）。
- `project/inputs/tr-review/facts/<file-stem>.facts.json` —— 每被审文件一份**语义事实**（per-TR 二元事实，判据见评分框架 §5 与一锤定音表 §5.1），评分 card 的可复现性来源；与 items.json 一并存档。

**本步无 run.py**（纯语义步）：ledger 的计数从 `project/inputs/tr-review/scope.json` 的 `totals.tr_total`（应审条数）与本步落盘条数机械抄，不凭记忆编；判断字段（mode / 准停原因）一并记录，停步也记一行。

**5. 停步、降级与 Fallback（源「异常与 Fallback」）**：

| 触发 | 一线处理 | 仍失败时兜底 |
|---|---|---|
| 上游（PRD/协议）不可达 | 追溯维度降级为「⚠️ 上游不可达，仅字段非空校验」，报告中注明 | 记为待澄清项，不阻断其余维度 |
| 单轮展示量过大 | 默认 `5` 条/轮，提示可调至 ≤`10` | 用户要求全量 → 分段展示，「逐条裁决」不变 |
| 用户对某条不确定 | 记 WARN + 待澄清，不强制判定 | 移交待澄清清单，下轮复审 |
| 框架不适用（对象非 TR） | 「审查框架面向测试需求，确认对象是否 TR」 | 用户确认继续 → 按 8 维近似套用并在 items.json / 报告中注明 |
| 单消息 tool_calls 超 `100` | 拆多轮或经派发 subagent 分片 | 单次 Write 超 `50` 行 → 改用 Edit 追加 |

**6. 高效审查要点（源「高效审查要点」六条，逐条自检）**：逐条不跳步（批量上限 `10` 条/轮）· 追溯必点开（防假追溯）· 三问必答（激励/观测/判据）· 量化必对账（与上游原文逐字比对）· 分布必统计（防「覆盖广而浅」）· 每判必有据（PASS/FAIL 均附证据）。

**post（后置门控）** —— 本步完成后确认**产出物**落盘；缺任 → 停步重做，不得自报完成：

```bash
for p in project/inputs/tr-review/items.json project/inputs/tr-review/facts; do
  [ -e "$p" ] || { echo "post: 产物缺失 $p"; exit 1; }
done
echo "post: 产物就绪（2 项）"
```

**step 快照（全局回溯点）** —— post 通过后把**本步产物**单独提交并打快照 tag（幂等/非仓不停步；回溯用法见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/snapshot-git-checkpoint.py --trace-root project/traceability --stage tr-manual-review \
  --node item-review --outputs "project/inputs/tr-review/items.json project/inputs/tr-review/facts" --repo "" \
  --tag True --tag-prefix "yxspec"
```

**失败埋点（on-failure 协议）** —— 本步**任何失败先记 fault 再停步**（不记就停 = 丢现场；severity/字段纪律与可选参数见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/fault-capture.py record --trace-root project/traceability --stage tr-manual-review \
  --node item-review --phase <gate|execute|post|dispatch|other> \
  --category <gate_missing_input|exec_error|post_missing_output|contract_mismatch|env_dep|prose_ambiguity|other> \
  --rc <失败命令退出码，机械抄> --repro "<可重放的失败命令行，机械抄>" \
  --evidence "<错误输出头几行/缺失路径，机械抄>"
```

> 本步收尾（台账/快照/埋点）按总纲「## 步协议」执行，收尾命令在同一轮响应中一并提交；未按协议收尾 = 本步未完成。
