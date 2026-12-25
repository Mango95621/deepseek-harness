
> **本步原则**：判定协议强制——B 类一律摘录→打标→规则推导，禁止跳过步骤 3 规则推导、禁止以「印象」补判定；摘录不足即判协议不满足，不得凭印象补。铁证单点定格——命中铁证词表即定格 fail，不被多数一致稀释；pending 值不判铁证。证据锚 raw——证据一律 `文件:行号` + 逐字原文摘录，禁止改写/压缩与无锚点概括。派发落到工具调用粒度——同一批次发出全部窗口内独立上下文提取调用（或 run_in_background 后统一等待），禁止逐个阻塞等待。评分卡是健康画像，放行仍以 GATE fail / Major 偏离关闭为准（门控优先，总分不得覆盖门控）。

## 会话台账（Step级）

**step 指标台账** —— post 通过后**必须**追加一行（append-only；停步也照记；字段纪律与可选参数见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/ledger-step.py --trace-root project/traceability --stage sqt-tp-review --node chk-judge \
  --action "<策略标识，<capability>/<impl>>" \
  --in <输入规模> --out <产出规模> --skipped <跳过数> --retry <重试数> --error <失败数> \
  --summary "<一句话 + 关键计数>"
```

**gate（前置门控）** —— 本步开始前确认**所需输入**就绪；缺任 → 停步，不得自报完成：

```bash
for p in project/specs/sqt-tp project/specs/sqt-tp; do
  [ -e "$p" ] || { echo "gate: 输入缺失 $p"; exit 1; }
done
echo "gate: 输入就绪（2 项）"
```

**策略：protocol（18 项 CHK 判定 + 判定协议，旧阶段 A3）** —— 判据、判定协议、词表、阈值、归属优先级**单源在检查单** `project/traceability/mounts/references/tp-review.yaml`（`meta.judgement_stability` / `meta.gate_params` / 每条 CHK 的 `criteria`·`evidence`·`automated`·`automation_gate`·`stability`）；本槽只写「怎么执行」，不复制判据原文。判据框架（满分画像四层 / 判据二分 / N-C 双轴逐维 / 使用边界）见 `project/traceability/mounts/references/judgement-criteria.md`；运行模式降级表见 `project/traceability/mounts/references/light-mode.md`。

**① A 类（机械判据，`automated: true`）** —— 从 gate-scan 的 gate JSON（`mechanical_gates[]` 的 `automation_gate` 对应项）**抄判定**：pass → CHK pass、fail → CHK deviation（Major）、na → CHK na；证据 = 该 GATE 的 `fail_reasons` + 命中行号。**禁 LLM 复判机械项**（源阶段专属约束 1「机械先行」）。

**② B 类（语义判据）· 三步判定协议（强制，`meta.judgement_stability.protocol`）**：

1. **摘录事实**——按该 CHK `stability.protocol` 摘录逐字原文（`文件:行号` + 原文），摘录对象与数量由协议确定；数量不足 = 判定协议不满足（要求补证据，**禁凭印象补判定**）。
2. **固定词表打标**——按**闭集词表**（强制动词命中 / 悬空词命中 / 数值一致 / 数值不一致 / 条文可定位 / 条文不可定位）逐条打标，**禁自造标签**。
3. **规则推导结论**——由打标结果**确定性推导** pass/fail/na（任一悬空/不可定位/数值不一致命中即 fail），对照 `criteria` 逐点对应；此步零采样随机性。

**③ 独立上下文事实提取 ×2（`stability.facts_cross_check: true` 的 CHK）** —— 步骤 1-2 在**不共享本 run 结论的独立上下文**执行 2 次（第 2 次不读第 1 次结论，从产物/权威原文独立摘录打标）：

- **派发纪律（落到工具调用粒度）**：**同一批次（一条 assistant 消息）发出窗口内全部提取调用**，或 `run_in_background` **一次性发出后统一等待**，**禁止逐 CHK / 逐次阻塞等待**（阻塞式逐个等待会退化为串行，总耗时 = 各次之和）。窗口上限 = `4`（显式默认；**0 无意义，禁止 0**）：先把窗口内全部 `facts_cross_check` CHK（当前 7 条 ×2 = 14 次）备齐再发，回收后再进下一窗口。
- **收敛判据**（阈值/规则单源 = 检查单 `meta.judgement_stability.facts_cross_check`）：2 次不一致率 < 阈值 → **收敛**（多数结论为准，判定稳定）；≥ 阈值 → **不收敛**：以多数为准，同时**登记分歧偏离（DEV-NNN）**——偏离描述含 2 次提取差异详情（各次摘录/打标 + 证据行号 + 多数结论与少数差异），并在 SIGNOFF §1.2 标「不收敛」提请人工重点核验。
- **规则已完全确定的 CHK**（`facts_cross_check: false`，如 CHK-COMMON-TBD-001 / CHK-COMMON-LOOP-001）**不重复提取**。
- **`mode=full`**：`light` = 单次事实提取（不重复采样）——**仅限例行回归**，报告头必须显著标注「轻量模式（快速回归，正式放行须全量重跑）」；**正式放行/首次审查必须全量**（`full`）。

**④ 铁证预筛（收敛比较之前，强制）** —— 步骤 1-2 完成后，任一次提取打标命中**铁证词表**（闭集，单源 `meta.judgement_stability.evidence_precheck.evidence_tags`：数值/枚举/极性/ID 明确矛盾、核心判据完全无源、命令式判据命中悬空词）→ **单点定格 fail**：跳过收敛比较与二次提取，登记偏离（DEV-NNN）并附铁证证据（`文件:行号` + 逐字原文）。**豁免**：值 pending（CLQ 未裁决 / 工程结论 / 协议未定义）**不判铁证**，按常规语义面判定。CHK 专属 `verdict_override`「一锤定音表」命中即按表定格（同样跳过收敛比较）。

**⑤ 根因归属去重** —— 同一证据锚点（`文件:行`）命中的缺陷只登记**一次**偏离，归属优先级按 `meta.judgement_stability.root_cause_attribution.priority`（CHK-SQTP-016 > 014 > 001 > 015）；其余 CHK 判定各自记录（证据完整），偏离编号引用同一根因，**不重复计数**（防偏离数/分数虚高）。

**⑥ 判定理由与 `[STBL]` 自检记录** —— 每条 B 类 CHK 必须输出：`文件:行号` 证据 + **逐字原文摘录** + **判定理由**（pass = 证据→判据**逐字桥接**，说明该证据如何逐点满足 `criteria`，**禁**「内容完整/符合要求」式空话；deviation 的判定理由见报告 §3 偏离项展开）+ `[STBL]` 自检记录（格式：`提取×2 / 铁证命中? / 收敛 / 不收敛(差异率) / 结论`）。`[STBL]` **仅用于自检记录区**（论证表 §4 / 报告 §3.1 / SIGNOFF §1.2），不进偏离描述；论证表与偏离描述仍**禁 ⚠️/🔀/✅ 符号**。

**⑦ 判定 dump（本步产物，评分与报告生成的输入契约）** —— 把 18 项判定写成 `project/specs/sqt-tp/facts-{spec_id}.json`（`{spec_id}` 取自 `project/config/yxspec.json`）：

```json
{"spec_id": "<spec_id>", "chks": {"CHK-SQTP-001": {"verdict": "pass", "severity": "Major", "evidence": "sqt-tp-<spec_id>.md 行N", "stbl": "提取×2 无铁证 收敛 pass"}}}
```

- `verdict` ∈ `pass` / `deviation` / `na`；`severity` ∈ `Major` / `Minor`（缺省 Major）——**键名与取值是评分卡 run.py 的读取契约，不得改名**（改名即评分静默失真）。
- 18 项**逐项**写入（含 pass 与 na），禁只写偏离项。
- 本步只写 `facts-{spec_id}.json` 与评分卡两件产物；被审产物与上游权威**全程只读**。

**策略：weighted（100 分制评分卡，P1-1）** —— 确定性、无 LLM，**同输入必同输出**（gate JSON + facts JSON 存档即可复现）；评分口径常量在 `project/traceability/mounts/scripts/score-weighted.py` 头部（GATE 扣 40 / CHK Major 40 / Minor 10 / 板块权重 0.5 / 分档 90·80）。GATE 报告取本次 gate-scan 步回显的那条（多份历史报告时取最新 mtime）：

```bash
python3 project/traceability/mounts/scripts/score-weighted.py \
  --gate <gate-scan 回显的 gate_report_json；或 project/specs/sqt-tp/gate-sqt_strategy-{spec_id}-*.json 中最新一条> \
  --facts project/specs/sqt-tp/facts-{spec_id}.json \
  --out project/specs/sqt-tp/scorecard-{spec_id}.md --json
```

- **stdout = 单个 JSON**：`ok` / `band`（分档）/ `gate_locked`（门控锁）/ `counts.{gate_score,gate_fail,gate_na,chk_score,chk_deviation,chk_major,total}` / `scorecard`（落盘路径）→ 计数抄进本步台账，落盘路径供 report-gen 消费（**禁手拼路径**）。
- **rc=0** → 评分卡已出；**rc=2** → gate JSON 或 facts JSON 不可读：报 `detail` 后停步（先补齐前序产物，不猜分数）。
- **门控锁（`gate_locked=true`）**：任一 GATE fail 或任一 Major CHK 偏离 → **分档强制 rejected**，即使总分 ≥80——**评分卡是健康画像，放行管在门控**；`report/template` 写报告时须原样带出该结论。
- **轻量模式（`mode=light`）**：不传 `--facts` → 仅 GATE 板块机械分（CHK 板块标 N/A）；正式放行必须全量（两板块）。
- **边界**：本策略只读 gate/facts 两件并写评分卡一件；不改被审产物、不改 GATE 报告、不改 facts dump。评分**不覆盖** verdict 推导（verdict 由偏离计数机械推导，见 report-gen）。

**post（后置门控：判定 dump + 评分卡成对落盘，判定齐备）** —— 完成判据三条**全过**才算本步完成：

1. **成对落盘**：`project/specs/sqt-tp/facts-{spec_id}.json` 与 `project/specs/sqt-tp/scorecard-{spec_id}.md`（`{spec_id}` 已替换）**两条都存在**——只查目录不算通过。
2. **判定齐备**：facts JSON 的 `chks` 节含检查单全部 18 项（CHK-SQTP-001~016 + CHK-COMMON-TBD-001 + CHK-COMMON-LOOP-001），每项 `verdict` ∈ ['pass', 'deviation', 'na']（缺项 = 未完成，禁"漏判当 pass"）。
3. **评分卡可读**：scorecard 含「总分」与「分档」两行，且 `gate_locked=true` 时保留门控锁结论（禁抹掉 rejected 结论）。

```bash
F="project/specs/sqt-tp/facts-{spec_id}.json"; S="project/specs/sqt-tp/scorecard-{spec_id}.md"
[ -e "$F" ] || { echo "post: facts 缺失 $F"; exit 1; }
[ -e "$S" ] || { echo "post: 评分卡缺失 $S"; exit 1; }
```

任一不过 → 本步未完成，**重做本步**（不得凭 stdout 摘要自报完成——判定 dump 与评分卡才是交付物）。

**step 快照（全局回溯点）** —— post 通过后把**本步产物**单独提交并打快照 tag（幂等/非仓不停步；回溯用法见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/snapshot-git-checkpoint.py --trace-root project/traceability --stage sqt-tp-review \
  --node chk-judge --outputs "project/specs/sqt-tp project/specs/sqt-tp" --repo "" \
  --tag True --tag-prefix "yxspec"
```

**失败埋点（on-failure 协议）** —— 本步**任何失败先记 fault 再停步**（不记就停 = 丢现场；severity/字段纪律与可选参数见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/fault-capture.py record --trace-root project/traceability --stage sqt-tp-review \
  --node chk-judge --phase <gate|execute|post|dispatch|other> \
  --category <gate_missing_input|exec_error|post_missing_output|contract_mismatch|env_dep|prose_ambiguity|other> \
  --rc <失败命令退出码，机械抄> --repro "<可重放的失败命令行，机械抄>" \
  --evidence "<错误输出头几行/缺失路径，机械抄>"
```

> 本步收尾（台账/快照/埋点）按总纲「## 步协议」执行，收尾命令在同一轮响应中一并提交；未按协议收尾 = 本步未完成。
