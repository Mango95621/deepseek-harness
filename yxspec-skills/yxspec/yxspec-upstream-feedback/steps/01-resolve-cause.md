
> **本步原则**：只判归属不改产物：本步零写盘副作用（除自身判定件），不碰上游产物、不建 UF、不改任何台账。owner=local（当前阶段内容缺陷）或 owner=unknown（证据不足）→ 本步即终点，交付判定件与缺字段清单后停，不产候选（立步分支的判据）；owner=scope_change → 交付判定件并改道变更管理（change）。根因层级研判两问（把眼光放深点）：① 把坏产物删掉用现有生成器原样重跑，缺陷会再现吗？会 → tooling；② 缺陷只在一条产物上（artifact）还是同生成器多条产物同型出现（tooling）？证据不足以证明「系统性/复发」时保守判 artifact——tooling 爆炸半径大且有强制人工门。判定件可复核：每条结论须带证据锚点与来源，不得凭印象填。

## 会话台账（Step级）

**step 指标台账** —— post 通过后**必须**追加一行（append-only；停步也照记；字段纪律与可选参数见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/ledger-step.py --trace-root project/traceability --stage upstream-feedback --node resolve-cause \
  --action "<策略标识，<capability>/<impl>>" \
  --in <输入规模> --out <产出规模> --skipped <跳过数> --retry <重试数> --error <失败数> \
  --summary "<一句话 + 关键计数>"
```

**策略：classify（根因归属判定）** —— ① 读现象 ② 判根因归属 ③ 推荐上游阶段 ④ 研判根因层级 ⑤ 机械校验 → 落盘判定件。判定为 `local` 即本轮终点（不产候选）；判定为 `unknown` 且无推定上游阶段 → 停步列缺字段。

```bash
python3 project/traceability/mounts/scripts/cause-classify.py --problem "<当前问题描述|失败门禁|审查偏离|unresolved 条目>" \
  --out project/inputs/upstream-feedback/root-cause.json --repo-root . \
  [--problem-source <现象来源：命令/stage/产物路径>] \
  --owner <local|upstream|scope_change|unknown> --layer <artifact|tooling> \
  [--upstream-stage <推荐上游阶段>] --origin-stage <发现阶段> --origin-command <发现命令> \
  [--evidence "<一句话证据摘要>"] [--origin-anchor "<章节/行号/Step>" ...] \
  [--upstream-artifact <典型上游产物路径> ...] [--upstream-id <上游条目 ID> ...] \
  [--blocking-question "<请用户补齐的最小必要信息>"] [--force] --json
```

**① 根因归属四值**（`--owner`）：`upstream`=上游权威产物缺陷，进入候选合成；`local`=当前阶段内容缺陷，直接修本阶段、不产候选（本命令完成即止）；`scope_change`=客户/SOR/需求范围变化，改道变更管理（命令前缀 `yxspec` 下的 change 命令；判定件 `routing.command` 给出该引用），UF 侧只留 `fix.related_cr_id` 关联位；`unknown`=证据不足——有推定上游阶段则出候选（`feedback_command_ready=false`），无推定阶段则停步。

**② 上游阶段映射**（旧 §2 表，唯一实现见 `project/traceability/mounts/scripts/cause-classify.py` 的 `STAGE_TABLE`）：PRD/SOR 条目缺失或范围变化 → `sys_elicitation`／`change`；SYS 需求矛盾不可追溯 → `sys_analysis`；SW-SRS/SWR 漏写歧义错误 → `swe_analysis`；SW-ARCH/SW-IF/Registry/mapping 错 → `swe_arch`；测试策略/用例/脚本上游错误 → `sqt_strategy`／`sqt_case_design`。`--issue-type` 未给推荐阶段时按词表提示（提示不落盘为结论——结论以本步 `recommended_upstream_stage` 为准）。

**③ 根因层级两问**（AI 判定；机械兜底在下一策略的 `tooling` 必填项）：把坏产物删掉用现有生成器原样重跑，缺陷**再现**吗？同生成器**多条**产物同型出错吗？两者成立 → `tooling`（修生成器 command/skill/agent）；只在一条产物上 → `artifact`。证据不足以证明「系统性/复发」时**保守判 artifact**。

**④ 本步零副作用**：不创建 UF 文件、不更新索引、不改上游产物；`--force` 只用于「删掉前次判定件后重判」的显式覆盖（默认已存在即幂等跳过，重判请先删产物——不设隐式覆盖魔法值）。

**rc 语义**：0=已产出判定件（`--json` 吐 owner/layer/recommended_upstream_stage/feedback_command_ready 与锚点计数）；2=`--problem` 空、`--owner` 不在四值内、`--layer` 不在两值内，或 `upstream`/`scope_change` 缺推荐上游阶段；3=按设计停步（`local` 不产候选 / 无推定阶段的 `unknown`）——停步也记一行台账，不落半成品。

**post（后置门控）** —— 本步完成后确认**产出物**落盘；缺任 → 停步重做，不得自报完成：

```bash
for p in project/inputs/upstream-feedback/root-cause.json; do
  [ -e "$p" ] || { echo "post: 产物缺失 $p"; exit 1; }
done
echo "post: 产物就绪（1 项）"
```

**step 快照（全局回溯点）** —— post 通过后把**本步产物**单独提交并打快照 tag（幂等/非仓不停步；回溯用法见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/snapshot-git-checkpoint.py --trace-root project/traceability --stage upstream-feedback \
  --node resolve-cause --outputs "project/inputs/upstream-feedback/root-cause.json" --repo "" \
  --tag True --tag-prefix "yxspec"
```

**失败埋点（on-failure 协议）** —— 本步**任何失败先记 fault 再停步**（不记就停 = 丢现场；severity/字段纪律与可选参数见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/fault-capture.py record --trace-root project/traceability --stage upstream-feedback \
  --node resolve-cause --phase <gate|execute|post|dispatch|other> \
  --category <gate_missing_input|exec_error|post_missing_output|contract_mismatch|env_dep|prose_ambiguity|other> \
  --rc <失败命令退出码，机械抄> --repro "<可重放的失败命令行，机械抄>" \
  --evidence "<错误输出头几行/缺失路径，机械抄>"
```

> 本步收尾（台账/快照/埋点）按总纲「## 步协议」执行，收尾命令在同一轮响应中一并提交；未按协议收尾 = 本步未完成。
