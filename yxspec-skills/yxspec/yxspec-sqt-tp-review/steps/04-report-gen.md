
> **本步原则**：模板结构唯一权威——严格按 .tpl 生成不增删节；签名不可伪造——签名栏初始为空、AI 禁填、放行条件不代勾；结论自动判定——verdict 只由偏离计数机械推导，AI 禁改；先策略后落地——回环修复只产策略不自动实施，批准动作唯一入口在 SIGNOFF §3；不改上游——修复建议不指向 PRD/SYS-ARCH/常量/检查单本身的自动改写。单次 Write ≤50 行超出用 Edit 追加；幂等重跑覆盖前 .bak 备份。本步落盘即本轮 run 半停止——等待人工填写 SIGNOFF 后按头部注释以 --goto signoff-verify 重入。

## 会话台账（Step级）

**step 指标台账** —— post 通过后**必须**追加一行（append-only；停步也照记；字段纪律与可选参数见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/ledger-step.py --trace-root project/traceability --stage sqt-tp-review --node report-gen \
  --action "<策略标识，<capability>/<impl>>" \
  --in <输入规模> --out <产出规模> --skipped <跳过数> --retry <重试数> --error <失败数> \
  --summary "<一句话 + 关键计数>"
```

**gate（前置门控）** —— 本步开始前确认**所需输入**就绪；缺任 → 停步，不得自报完成：

```bash
for p in project/specs/sqt-tp project/specs/sqt-tp project/specs/sqt-tp; do
  [ -e "$p" ] || { echo "gate: 输入缺失 $p"; exit 1; }
done
echo "gate: 输入就绪（3 项）"
```

**策略：template（REVIEW 报告 + 强化 SIGNOFF 稿，旧阶段 A4）** —— 模板结构唯一权威（严格按 `.tpl` 生成，**不增删节**）：REVIEW 用 `project/traceability/mounts/templates/review.md.tpl`（通用结构 + sqt 专属偏离项）；SIGNOFF 用 `project/traceability/mounts/templates/review-signoff-sqt_strategy.md.tpl`（强化专用）。检查项数量/判据原文/收敛记录条数一律从检查单 `project/traceability/mounts/references/tp-review.yaml` 取，**禁凭记忆背清单**。

**① 生成 REVIEW 报告** `project/specs/sqt-tp/tp-review-{YYYY}-{NNN}.md`（编号：`{YYYY}` 取审查年份、`{NNN}` 同目录同名前缀递增三位；**注意**：同前缀的 `-decision-args.md` / `-signoff.md` 不是报告，不得占用编号）：

1. **§1 审查摘要**：verdict 建议 + 偏离数（Major/Minor）+ 评分卡总分/分档（从 `scorecard-{spec_id}.md` 抄，禁自算）+ GATE 对账结论（引用 `gate-*.md` 路径与 fail/na 计数）+ **运行模式标注**（`mode=light` 时显著标注「轻量模式（快速回归，正式放行须全量重跑）」）。
2. **§2 检查明细**：18 项**逐条**列出（含 pass 与 na），每条含证据锚点（`文件:行号` + 逐字原文摘录）+ **判定理由**（pass = 证据→判据逐字桥接；deviation → 注明「见 §3 DEV-NNN」）+ B 类 CHK 的 `[STBL]` 稳定性自检记录。判定值一律从 `facts-{spec_id}.json` 抄（**禁改判**）。
3. **§3 偏离项明细**：偏离统一编号 **DEV-NNN**（按发现顺序，三位），标注关联 CHK/GATE + 严重度（Major/Minor）+ 证据锚点。因**不收敛**产生的偏离，描述须含 2 次提取差异详情（各次摘录/打标 + 证据行号 + 多数结论与少数差异）；因**铁证预筛单点定格**产生的偏离，描述须含铁证词表命中详情（铁证类型 + `文件:行` + 逐字原文）；**根因归属去重**：同一证据锚点命中的缺陷只登记一次偏离（归属优先级见检查单 `meta.judgement_stability.root_cause_attribution`），其余 CHK 偏离编号引用同一根因。偏离描述**禁 ⚠️/🔀/✅ 符号**（语言表述）。
4. **§3.1 流程根因追溯 / §4 回环修复策略**：本槽先留标题占位，**由本步第二能力槽（回环修复策略，见本步正文后段）续写**（同一对产物，不另建文件）。
5. **verdict 推导（机械，AI 禁改）**：存在未关闭 Major 偏离 → `rejected`；Major=0 且存在 Minor → `conditional`；全部 pass/na → `approved`。
6. **§6 备注**：记录上游缺件降级（对应 GATE 标 na）、骨架模式声明、GATE fail 后用户书面裁定接受的事实（若有）。
7. **幂等**：重复执行覆盖前先把旧报告与 SIGNOFF 备份为 `.bak`；单次 Write ≤ `50` 行，超出用 Edit 追加。

**② 生成强化 SIGNOFF 稿** `project/specs/sqt-tp/tp-review-{YYYY}-{NNN}-signoff.md`：

- **§1 AI 审查摘要** + **§1.1 检查项明细（必填）**：检查单**全部**检查项逐条列出（含 pass 与 deviation，数量以检查单实际条目为准），每条含证据锚点（`文件:行号` + 逐字原文摘录）+ AI 判定理由（pass：证据→判据逐字桥接；deviation：注明「见 §2 三侧对比」）+ AI 判定建议 + **人工确认列初始为 `☐ 通过 / ☐ 偏离 / ☐ 不适用`**。
- **§1.2 判定收敛记录**：按模板逐条填每条 B 类 CHK 的 `提取×2 / 收敛|不收敛 / 铁证命中 / 不收敛(差异率)与铁证详情 / 人工重点核验`（`mode=light` 时本表不生成，报告头标轻量模式）。
- **§2 偏离项人工判定**：每条偏离一个区块，含 **三侧逐字原文对比**（raw SOR / raw 协议 / TP 落点，均锚 `文件:行号` + 逐字摘录，禁改写；不涉及协议则注明）+ **N/C 轴全维评判**（N1~N5 × C1~C6 + L1 共 12 维**逐维**列出，不适用须给理由，**禁跳维**——维度语义见 chk-judge 步 `chk/protocol` 的 `references/judgement-criteria.md`）+ 偏离判定理由 + AI 建议修正 + 人工判定三选一（`接受 / 豁免 / 需修正`）+ 豁免理由（豁免必填）。`mode=light` 时跳过三侧对比区块，仅给偏离描述 + 修正建议（报告头须标注轻量模式）。
- **§3 回环修复策略批准表**：由本步第二能力槽（回环修复策略）按审查报告 §3.1/§4 的 F-NNN 逐条填入（类型 / 对象 / 修复内容 / 人工批准三选一 / 修改意见）——**批准动作唯一入口在本表**，结论回写审查报告 §4.2。
- **§4 审查签名 / §5 放行条件**：**初始为空，AI 不得预填签名、不得代勾放行条件**（红线）。

**③ 落盘即半停止** —— 两文件落盘后**本轮 run 到此为止**：向用户复述两份产物路径 + verdict 建议 + 偏离数，提示人工填写 SIGNOFF（§2 偏离判定 / §3 F-NNN 批准 / §4 签名 / §5 放行条件），填写完毕后按命令执行流程段以 `--goto signoff-verify` 重入签收（**禁** AI 代填签名或跳过人工签收继续）。

**④ 复述指引** —— 复述按 `project/traceability/mounts/references/reading-guide.md`（审查结果速读 3 处入口：报告 §1 摘要 + 评分卡总分/分档 → §2 检查明细 → §3 偏离明细 + SIGNOFF §2 三侧对比），并**原样带出**降级与存疑事实（GATE fail 及用户裁定 / 骨架模式 / 轻量模式 / 不收敛项 / 铁证定格项）；**不得**替人工下最终判定。

**策略：root-cause（回环修复策略，旧阶段 A5）** —— 目的：不仅定位文档错误，还追溯**是什么流程问题导致本次错误、需要修复什么**，避免同类偏离反复出现；机制**与具体偏离解耦**，可复用于任何审查轮次。**触发条件**：本步任一 CHK 判定为 deviation（即存在偏离项）时——**无论人工最终判定接受/豁免/需修正都必须执行**（偏离已存在即说明流程有缺陷，不因本次豁免而跳过）；无偏离项 → §3.1 记「无流程层根因」，SIGNOFF §3 标 na（两路同归，不另立步）。

1. **根因追溯（逐条偏离 + 论证表「缺口与待确认」）** —— 对每条偏离向上追溯流程根因，两层都要写：**产物层现象**（`文件:行` + 逐字原文摘录）＋ **流程层根因分类**（闭集 `['判据缺失', '权威未纳入校验', '生成序违规', '同步遗漏', '其他']`）：`判据缺失`（检查单/GATE 未覆盖该类判据，LLM 目测漏检）/ `权威未纳入校验`（上游权威已变但生成或审查未纳入比对）/ `生成序违规`（产物生成时消费下游产物或越权读取）/ `同步遗漏`（多份权威口径不一致，只同步其中一份）/ `其他`。每条根因给证据（上游权威 `文件:行` / 当前判据未覆盖点）。**决策点层根因输入**来自 `project/specs/sqt-tp/tp-review-{spec_id}-decision-args.md` §4。
2. **流程修复建议（F-NNN）** —— 对每条流程根因给可落地修复方案，类型取闭集 `['判据补齐', 'GATE 扩展', '模板修正', '权威同步', '流程规范']`：`判据补齐`（补检查单 CHK）/ `GATE 扩展`（扩展机械门禁）/ `模板修正` / `权威同步`（更新/同步权威文件）/ `流程规范`（修订生成流程规则）。每条含：类型 / 对象 / 修复内容 / 人工批准三选一 / 修改意见。
3. **分层修复方案** —— 产物层修复（本次偏离，前缀 `Fixed:`）+ 流程层修复（防复发根治，前缀 `Enhanced:`，**独立提交**，修 skill / 检查单 / GATE / 模板）。
4. **回归验证方案** —— 新判据能抓住旧偏离：对**修复前**产物应 fail、对**修复后**产物应 pass；完整重跑关闭。
5. **输出落点** —— 写入审查报告 `project/specs/sqt-tp/tp-review-{YYYY}-{NNN}.md` 的 **§3.1 流程根因追溯 + §4 回环修复策略**，并把 F-NNN 逐条填入 **SIGNOFF §3 回环修复策略批准表**（`project/specs/sqt-tp/tp-review-{YYYY}-{NNN}-signoff.md`）。单次 Write ≤ `50` 行，超出用 Edit 追加；续写前对既有两件产物按 `.bak` 幂等纪律处理（与 report 槽同批）。

**硬边界（源纪律，逐条保留）**：

- **先策略后落地** —— 本槽仅产出策略（报告 §3.1 + §4）；**不得自动实施**，§4 每条 F 项与实施步骤须人工批准后执行（批准唯一入口 = SIGNOFF §3，结论回写报告 §4.2）。
- **分开提交** —— 产物修复 `Fixed:` 独立提交、流程修复 `Enhanced:` 独立提交，**不夹带**。
- **不碰签名栏** —— 人工签名/放行区 AI **不得预填**。
- **不改上游权威** —— 需改 PRD / SYS-ARCH / 映射表 / 常量本身时走各自变更流程，本槽仅登记建议（**不自动改写**）。
- **机制通用** —— 根因分类、F-NNN、分层方案、回归验证均为通用结构，后续任何偏离复用同一结构（不绑定本次案例）。

**post（后置门控：REVIEW + SIGNOFF 成对落盘 = 预审段半停止闸）** —— 按本步正文生成的编号 `{YYYY}-{NNN}` 核验同编号两件**成对**存在（编号取本次新生成的那一对；`['-decision-args.md']` 所列同前缀异种产物不算报告）：

```bash
RD="project/specs/sqt-tp"; NNN="<本次编号>"; YYYY="<本次年份>"
for p in "$RD/tp-review-$YYYY-$NNN.md" "$RD/tp-review-$YYYY-$NNN-signoff.md"; do
  [ -e "$p" ] || { echo "post: 产物缺失 $p"; exit 1; }
done
echo "post: REVIEW + SIGNOFF 已落盘（2 项）——预审段完成，本轮 run 到此为止"
```

两文件落盘 = **预审段半停止**：本轮 run 结束，不再 `--next`；向用户复述两份产物路径、verdict 建议与偏离数，提示填写 SIGNOFF（§2 偏离判定 / §3 F-NNN 批准 / §4 签名 / §5 放行条件）后按命令执行流程段以 `--goto signoff-verify` 重入签收。**签名栏由人工填写，AI 禁填**；`-signoff.md` 缺任一即本步未完成，**重做本步**。

**step 快照（全局回溯点）** —— post 通过后把**本步产物**单独提交并打快照 tag（幂等/非仓不停步；回溯用法见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/snapshot-git-checkpoint.py --trace-root project/traceability --stage sqt-tp-review \
  --node report-gen --outputs "project/specs/sqt-tp" --repo "" \
  --tag True --tag-prefix "yxspec"
```

**失败埋点（on-failure 协议）** —— 本步**任何失败先记 fault 再停步**（不记就停 = 丢现场；severity/字段纪律与可选参数见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/fault-capture.py record --trace-root project/traceability --stage sqt-tp-review \
  --node report-gen --phase <gate|execute|post|dispatch|other> \
  --category <gate_missing_input|exec_error|post_missing_output|contract_mismatch|env_dep|prose_ambiguity|other> \
  --rc <失败命令退出码，机械抄> --repro "<可重放的失败命令行，机械抄>" \
  --evidence "<错误输出头几行/缺失路径，机械抄>"
```

> 本步收尾（台账/快照/埋点）按总纲「## 步协议」执行，收尾命令在同一轮响应中一并提交；未按协议收尾 = 本步未完成。
