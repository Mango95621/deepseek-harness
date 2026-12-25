
> **本步原则**：零编造：参数不足（或 tooling 层未给 tooling_targets / why_not_local_fix 未说明为何是系统性缺陷）时只落 feedback_command_ready=false + missing_required_fields + blocking_question，**禁止编造**上游 artifact、条目 ID、证据锚点，**禁止**输出看似可执行的 /yxspec:feedback create 命令——机械层由 run.py rc=2 保证（该 rc 下命令段与 payload 段一律不产出）。禁越界落盘：不创建 UF-*.md、不更新 feedback-index.json、不写任务台账文件——正式落盘与状态机流转归反馈闭环命令。禁把范围变化误导为上游反馈：owner=scope_change 时只给 change 改道建议，不给反馈候选命令。候选契约为跨命令接口：feedback_candidate 的字段名/层级与 root_cause_layer 两档必填规则逐键保持，任何增删都是跨命令破坏性变更。完成后自检（旧输出检查清单逐项，机械项沉 run.py）：已说明 root_cause_owner；已研判 root_cause_layer；若判 tooling，已给出上游生成器目标（tooling_targets）且证据支撑「系统性/复发」，并**提示 fix 时将触发强制人工审核门**（批准前零触碰工具文件，AI 无自批路径）；ready=true 时命令/参数表/payload 三件齐；ready=false 时缺字段已列且无可执行命令；未写 UF 文件；未把上游反馈误导为范围变更。

## 会话台账（Step级）

**step 指标台账** —— post 通过后**必须**追加一行（append-only；停步也照记；字段纪律与可选参数见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/ledger-step.py --trace-root project/traceability --stage upstream-feedback --node build-candidate \
  --action "<策略标识，<capability>/<impl>>" \
  --in <输入规模> --out <产出规模> --skipped <跳过数> --retry <重试数> --error <失败数> \
  --summary "<一句话 + 关键计数>"
```

**gate（前置门控）** —— 本步开始前确认**所需输入**就绪；缺任 → 停步，不得自报完成：

```bash
for p in project/inputs/upstream-feedback/root-cause.json; do
  [ -e "$p" ] || { echo "gate: 输入缺失 $p"; exit 1; }
done
echo "gate: 输入就绪（1 项）"
```

**策略：build（反馈候选合成）** —— ① 读根因归属判定件 ② 收齐上游证据参数 ③ 必填/条件必填校验 → ④ 合成精确命令 + 参数表 + `feedback_candidate` → ⑤ 落盘候选件（可直传正式落盘命令）。任一步非零 rc 即停步上报，不落半成品。

```bash
python3 project/traceability/mounts/scripts/candidate-build.py --assessment project/inputs/upstream-feedback/root-cause.json --out project/inputs/upstream-feedback/candidate.json \
  --template project/traceability/mounts/templates/candidate.md.tpl --repo-root . \
  --tooling-target-prefixes .claude/commands .claude/skills .claude/agents \
  [--title "<UF 标题，含上游 ID 或问题对象>"] \
  [--severity <blocking|major|minor|advisory>] \
  [--issue-type <missing|ambiguous|conflict|trace_gap|contract_gap|stale_input|wrong_level|protocol_gap|other>] \
  [--root-cause-layer <artifact|tooling>] \
  [--origin-command <发现命令>] [--origin-artifact <发现产物路径>] [--origin-anchor "<章节/行号/Step>" ...] \
  [--evidence "<证据摘要>" ...] [--upstream-command <上游命令>] [--upstream-artifact <路径> ...] \
  [--upstream-id <上游条目 ID> ...] [--tooling-target <生成器文件路径> ...] \
  [--blocked-stage <被阻塞阶段> ...] [--blocked-artifact <被阻塞产物> ...] \
  [--validation-command <下游验收命令>] [--why-not-local-fix "<为何不能在本阶段局部修补>"] \
  [--draft-payload <feedback_candidate 草稿.json>] [--json]
```

**① 取值优先级**：显式 CLI 参数 > 根因归属判定件（`project/inputs/upstream-feedback/root-cause.json`）> 空。判定件键名同名同义（`root_cause_layer`/`recommended_upstream_stage`/`origin.*`/`upstream.artifacts`/`upstream.item_ids`）；`owner=scope_change` 时判定件只给 change 改道建议（`routing`），**不应**再跑本步产候选命令——参数不足时本策略按缺参处理。

**② 必填字段**（旧 §3 表逐行；缺任一 → rc=2，**不产出命令段与 payload 段**）：`title` / `severity` / `issue_type` / `root_cause_layer` / `origin.stage` / `origin.command` / `origin.artifact` / `origin.anchors[]` / `origin.evidence_summary` / `upstream.stage` / `why_not_local_fix`。

**③ 条件必填**（按根因层级分档，旧 §3 逐字保持）：`artifact` 层 → `upstream.artifacts[]` ≥1 且 `upstream.item_ids[]` ≥1；`tooling` 层 → `upstream.tooling_targets[]` ≥1（每条须在 `.claude/commands .claude/skills .claude/agents` 白名单前缀下）且 `why_not_local_fix` 须说明「为何是生成器系统性/复发缺陷」（末句含「系统性|复发|再现|复现|重生成」等判据词）；`severity ∈ {blocking, major}` → `downstream.blocked_stages[]` ≥1。

**④ 两形命令**（旧 §4.2 两例 + payload 式）：显式参数式 `--from/--to/--severity/--issue-type/--title/--origin-*`（tooling 层加 `--root-cause-layer tooling --tooling-target`，省略 artifacts/item_ids）；字段较多用 payload 式（`--payload feedback_candidate`，候选件本体即该 payload，消费方读 `feedback_candidate` 键）。候选件里的 `recommended_command` 由策略合成，命令前缀取命令身份（`skill.name` 第一段），不在此手写。

**rc 语义**：0=已产出候选件（`--json` 吐 `feedback_command_ready`/缺字段数/命令数/参数表行数/被阻塞阶段数）；2=必填或条件必填不满足（`missing_required_fields` 逐项列出，`candidate.json` 仍落盘且只含结论段 + 缺参提示）；4=判定件缺失/损坏或模板缺失。

**候选件契约**：`yxspec.upstream-feedback-candidate/v1`；`feedback_candidate` 键与正式落盘命令的 payload 输入逐键同义——字段名或层级变更即跨命令破坏性变更（消费方按此读）。呈现骨架 `project/traceability/mounts/templates/candidate.md.tpl` 的运行时占位记号（`@@HEADLINE@@`/`@@MISSING@@`/`@@CANDIDATE_YAML@@` 等，见该模板头部清单）由本策略运行期替换；结构键名以 `headline·missing·sections` 为唯一来源。

**post（后置门控）** —— 本步完成后确认**产出物**落盘；缺任 → 停步重做，不得自报完成：

```bash
for p in project/inputs/upstream-feedback/candidate.json; do
  [ -e "$p" ] || { echo "post: 产物缺失 $p"; exit 1; }
done
echo "post: 产物就绪（1 项）"
```

**step 快照（全局回溯点）** —— post 通过后把**本步产物**单独提交并打快照 tag（幂等/非仓不停步；回溯用法见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/snapshot-git-checkpoint.py --trace-root project/traceability --stage upstream-feedback \
  --node build-candidate --outputs "project/inputs/upstream-feedback/candidate.json" --repo "" \
  --tag True --tag-prefix "yxspec"
```

**失败埋点（on-failure 协议）** —— 本步**任何失败先记 fault 再停步**（不记就停 = 丢现场；severity/字段纪律与可选参数见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/fault-capture.py record --trace-root project/traceability --stage upstream-feedback \
  --node build-candidate --phase <gate|execute|post|dispatch|other> \
  --category <gate_missing_input|exec_error|post_missing_output|contract_mismatch|env_dep|prose_ambiguity|other> \
  --rc <失败命令退出码，机械抄> --repro "<可重放的失败命令行，机械抄>" \
  --evidence "<错误输出头几行/缺失路径，机械抄>"
```

> 本步收尾（台账/快照/埋点）按总纲「## 步协议」执行，收尾命令在同一轮响应中一并提交；未按协议收尾 = 本步未完成。
