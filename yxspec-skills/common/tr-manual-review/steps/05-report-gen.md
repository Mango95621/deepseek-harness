
> **本步原则**：模板结构唯一权威——严格按模板生成、不增删节（无内容章节写「无」）；签名不可伪造——签名栏初始为空、AI 禁填签名、放行条件不代勾；多文件/全量只出 1 份集中报告（不逐文件各生成独立报告）；≥ 大规模阈值时逐条记录归档到工作文件、报告以问题优先组织；幂等重跑覆盖前 .bak 备份；单次 Write ≤ 50 行、超出用 Edit 追加；报告写入目录不存在时先询问是否创建（用户否 → 仅对话输出报告）。

## 会话台账（Step级）

**step 指标台账** —— post 通过后**必须**追加一行（append-only；停步也照记；字段纪律与可选参数见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/ledger-step.py --trace-root project/traceability --stage tr-manual-review --node report-gen \
  --action "<策略标识，<capability>/<impl>>" \
  --in <输入规模> --out <产出规模> --skipped <跳过数> --retry <重试数> --error <失败数> \
  --summary "<一句话 + 关键计数>"
```

**gate（前置门控）** —— 本步开始前确认**所需输入**就绪；缺任 → 停步，不得自报完成：

```bash
for p in project/inputs/tr-review/scope.json project/inputs/tr-review/items.json project/inputs/tr-review/verdict.json project/inputs/tr-review/scorecard.md; do
  [ -e "$p" ] || { echo "gate: 输入缺失 $p"; exit 1; }
done
echo "gate: 输入就绪（4 项）"
```

**策略：template（集中审查报告，旧 Step 5）** —— Read `project/traceability/mounts/templates/tr-review-report.md.tpl`，**严格按模板结构**生成审查报告；数据全部取自上游四件产物（`project/inputs/tr-review/scope.json` 范围与总数 / `project/inputs/tr-review/items.json` 逐条判定与证据 / `project/inputs/tr-review/verdict.json` 计数·verdict·放行条件 / `project/inputs/tr-review/scorecard.md` 八维评分卡），**不重算**任何计数。

1. **落点与命名（源 Step 5.3）**：报告写入**审查对象所在目录**（取 scope.json 的 targets 首个文件所在目录）。
   - **前置检查（必做，首条）**：逐个核对 `project/inputs/tr-review/scope.json` 的 `targets[].path` 必须位于 io.outputs 声明的落点根 **`project/specs/`** 之下（默认候选集 `project/specs/sqt-tr/sqt-tr-*.md` 的上级约定域）。**任一 target 在此域之外** → 停步并告知用户「本命令报告落点根 = `project/specs/`（io 契约），target 在域外：{路径}——请确认是否改放该域内的 TR 文件，或由用户决定后手工落报告」。**禁止对域外 target 静默生成报告**（域外时本步的 `**gate（前置门控）** —— 本步开始前确认**所需输入**就绪；缺任 → 停步，不得自报完成：

```bash
for p in project/inputs/tr-review/scope.json project/inputs/tr-review/items.json project/inputs/tr-review/verdict.json project/inputs/tr-review/scorecard.md; do
  [ -e "$p" ] || { echo "gate: 输入缺失 $p"; exit 1; }
done
echo "gate: 输入就绪（4 项）"
```
`/`**post（后置门控）** —— 本步完成后确认**产出物**落盘；缺任 → 停步重做，不得自报完成：

```bash
for p in project/specs; do
  [ -e "$p" ] || { echo "post: 产物缺失 $p"; exit 1; }
done
echo "post: 产物就绪（1 项）"
```
` 与快照 `--outputs` 均按 `project/specs` 判定，会误报产物缺失或提交越界）。
   - 单文件审查 → `tr-review-{target}-{yyyy-mm-dd}.md`；
   - 多文件/全量审查 → **1 份**集中报告 `tr-review-{target}-all-{yyyy-mm-dd}.md`（按文件/域分节：每文件一个 §2 子节 + 各自汇总行；§1 给全量合计；§3/§4/§8 为全量口径），**不在每个文件目录各生成独立报告**；
   - 目标目录不存在 → 先询问「目录不存在，是否创建？」；用户否 → 仅对话输出报告（不落盘）。

2. **章节装配（模板唯一权威，逐节不留空）**：
   - §0 判定证据规范 + 符号体系（模板自带）；
   - §1 执行摘要：计数与符号统计抄 `project/inputs/tr-review/verdict.json` 的 `counts`，**八维总分与分档抄 `project/inputs/tr-review/scorecard.md`**，结论抄 `verdict`；其后插入评分卡（整段），并标注「评分管画像、门控管放行」；
   - §2 逐条审查记录：§2.1 汇总表（每条 TR 一行：X/8、综合判定、裁决、依据来源:位置、问题编号）+ §2.2 证据明细（每条 TR 一小节：8 维串 + 维度依据表 + 问题表）——**逐字取自 `project/inputs/tr-review/items.json`**，不得改写证据；
   - §3 问题清单**按性质分节**（🔀 冲突 / ❌ 无源存疑 / ⚠️ 部分合理 + 观察清单），每行带严重度/维度/TR-ID/问题/证据三元组/建议修正；**「人工判定」列一律填「待裁决」**（问题项默认不裁决，源反模式第 14 条）；
   - §4 维度健康度、§5 统计、§6 放行条件（按 `project/inputs/tr-review/verdict.json` 的 `release_conditions` 勾选状态渲染，`pending` 不代勾）、§7 签名（**AI 行填 [AUTO]，审查人行签名栏留空、不得预填**）、§8 计数校验（按 `project/inputs/tr-review/verdict.json` 的 `counts_check` 逐行给期望/实测/结果；任一项 ✗ → 报告降级「未收敛」）。
   - 无内容的章节写「无」，**不省章节**。

3. **链接基准统一（源 Step 3.5 第 3 点 + V2.3）**：证据链接的相对基准 = **报告所在目录**（与被审文件同目录时报告与被审文件、`project/inputs/raw` 的相对深度一致）；报告与逐条工作文件不同目录时，装配后统一修正 `../` 深度（或改绝对路径），避免悬空链接；原始文档文件名可能为 mojibake，用 Glob/Grep 定位真实路径。

4. **规模形态（源「大规模报告形态」）**：TR 数 ≥ `500` 时，§2 逐条证据**归档到工作文件** `project/traceability/tr-review/items-detail-{date}.md`（从中转出，**不得落 project/ 外**），报告中 §2 只保留文件级汇总行 + 工作文件路径引用，**以问题优先组织**（§1 + §3 前置可读）——避免报告本身不可读。

5. **写入纪律**：单次 Write ≤ `50` 行，超出用 Edit 追加；重跑（设计内重入）覆盖同名报告前先备份为 `.bak`（幂等）；**写入前展示执行摘要并确认「写入 {路径}？」**，目标已存在同名文件时询问是否覆盖（源 CHECKPOINT「写入确认」）。

6. **收尾话术（源 Step 5.5）**：写入后向用户总结关键结论（verdict / 问题分布 / 维度健康度最弱项），并提示后续动作（问题 TR 修正 / 复审 / 移交开发）——**本命令正文只陈述动作，不做命令间路由**（路由由编排图与建议渲染承担）。

**本步无 run.py**（语义渲染步）：ledger 计数从 `project/inputs/tr-review/verdict.json` 的 `counts` 与报告落盘路径机械抄（不凭记忆编）；报告已存在时的覆盖决策一并记录。

**策略：rootcause（回环修复策略，旧 Step 7【V2.4】）** —— 不仅定位 TR 文档错误，还追溯**是什么流程问题导致本次错误、需要修复什么**，防止同类偏离反复出现；机制与具体偏离解耦，可复用于任何审查轮次。分类表、F-NNN 类型与硬边界见 `project/traceability/mounts/references/root-cause-taxonomy.md`。

**触发**：`project/inputs/tr-review/verdict.json` 的 `counts.issues_total` > 0 时执行（**无论人工最终判定接受/豁免/修正都须执行**——偏离已存在即说明流程有缺陷，不因本次判定接受/豁免而跳过）；无问题项时在 §9 如实写「无」并结束本槽。

1. **根因追溯** —— 对 §3 每条问题项向上追溯：产物层现象（`文件:行` + 逐字原文摘录）+ 流程层根因分类（取 `project/traceability/mounts/references/root-cause-taxonomy.md` 的分类表：判据缺失 / 权威未纳入校验 / 生成序违规 / 同步遗漏 / 其他），每条根因给出证据（上游权威 文件:行 / 当前判据未覆盖点）。
2. **流程修复建议（F-NNN）** —— 对每条流程根因给出可落地方案，类型取分类表：`判据补齐`（补检查单 CHK）/ `GATE 扩展`（补评分引擎机械门禁 / 机械预扫）/ `模板修正`（补 TR 模板）/ `权威同步`（更新 PRD/协议/常量）/ `流程规范`（修订生成流程规则）。
3. **分层修复方案** —— 产物层（本次 TR 修正，前缀 `Fixed:`）+ 流程层（防复发根治，前缀 `Enhanced:`，修 skill/检查单/引擎/模板）。
4. **回归验证方案** —— 新判据能抓住旧偏离（修复前产物应 fail、修复后应 pass），完整重跑关闭。
5. **输出** —— 写入报告 **§9 回环修复策略**（§9.1 流程根因追溯 / §9.2 F-NNN 流程修复建议 / §9.3 分层修复方案 / §9.4 回归验证方案）。**节号说明**：源把本节写作「报告 §3.1 / §4」，与报告模板既有的 §3 问题清单 / §4 维度健康度撞号——迁移统一归末节 §9，**内容与四段结构不变**。

**硬边界（分类表同源，逐条遵守）**：**先策略后落地**——本槽仅产出策略，**不得自动实施**，每条 F 项与实施步骤须人工批准后执行；**分开提交**——产物修复 `Fixed:` 与流程修复 `Enhanced:` 独立提交、不夹带；**不碰签名栏**——人工签名/放行区 AI 不得预填；**不改上游权威**——需改 PRD/协议/常量本身时走各自变更流程，本槽仅登记建议。

**post（后置门控）** —— 本步完成后确认**产出物**落盘；缺任 → 停步重做，不得自报完成：

```bash
for p in project/specs; do
  [ -e "$p" ] || { echo "post: 产物缺失 $p"; exit 1; }
done
echo "post: 产物就绪（1 项）"
```

**step 快照（全局回溯点）** —— post 通过后把**本步产物**单独提交并打快照 tag（幂等/非仓不停步；回溯用法见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/snapshot-git-checkpoint.py --trace-root project/traceability --stage tr-manual-review \
  --node report-gen --outputs "project/specs" --repo "" \
  --tag True --tag-prefix "yxspec"
```

**失败埋点（on-failure 协议）** —— 本步**任何失败先记 fault 再停步**（不记就停 = 丢现场；severity/字段纪律与可选参数见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/fault-capture.py record --trace-root project/traceability --stage tr-manual-review \
  --node report-gen --phase <gate|execute|post|dispatch|other> \
  --category <gate_missing_input|exec_error|post_missing_output|contract_mismatch|env_dep|prose_ambiguity|other> \
  --rc <失败命令退出码，机械抄> --repro "<可重放的失败命令行，机械抄>" \
  --evidence "<错误输出头几行/缺失路径，机械抄>"
```

> 本步收尾（台账/快照/埋点）按总纲「## 步协议」执行，收尾命令在同一轮响应中一并提交；未按协议收尾 = 本步未完成。
