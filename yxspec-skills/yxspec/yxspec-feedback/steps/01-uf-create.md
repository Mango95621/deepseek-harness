
> **本步原则**：问题不成立不登记；tooling 层只登记与计划修工具，被坏工具污染的下游产物重生不在登记范围内；编号由脚本生成禁手编重号；索引只由脚本重建禁手编；UF frontmatter schema yxspec.upstream-feedback/v1 逐字保持——任何字段增删都是跨命令破坏性变更。

## 会话台账（Step级）

**step 指标台账** —— post 通过后**必须**追加一行（append-only；停步也照记；字段纪律与可选参数见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/ledger-step.py --trace-root project/traceability --stage feedback --node uf-create \
  --action "<策略标识，<capability>/<impl>>" \
  --in <输入规模> --out <产出规模> --skipped <跳过数> --retry <重试数> --error <失败数> \
  --summary "<一句话 + 关键计数>"
```

**策略：uf-register（UF 正式登记）** —— ① 判据机械校验 → ② 编号 → ③ 模板渲染落盘 → ④ 自校验 → ⑤ 索引重建。任一步非零 rc 即停步上报，不落半成品。

**前置说明**：feedback 候选（含 `feedback_candidate` payload）由上游问题归属能力产出后，把字段展开为本步参数再登记（payload 不落盘、不作产物）；字段量大时用 `--payload <payload.json>` 交本策略机械展开（**payload 只补缺，显式 CLI 参数优先**；未识别字段如实回报不静默吞），冲突或缺失项由下面的 rc=2 issues 列出。

```bash
python3 project/traceability/mounts/scripts/create-uf-register.py --feedback-dir project/feedback --repo-root <workspace 根> \
  --template project/traceability/mounts/templates/upstream-feedback.md.tpl --tooling-target-prefixes .claude/commands .claude/skills .claude/agents \
  --from <发现问题的下游阶段> --to <负责修复的上游阶段> \
  --severity <blocking|major|minor|advisory> --issue-type <missing|ambiguous|conflict|trace_gap|contract_gap|stale_input|wrong_level|protocol_gap|other> \
  --root-cause-layer <artifact|tooling> --title "<标题>" \
  --origin-command <发现命令> --origin-artifact <发现产物路径> [--origin-anchor <锚点> ...] \
  [--upstream-command <上游命令>] [--upstream-artifact <路径> ...] [--upstream-id <id> ...] \
  [--tooling-target <路径> ...] [--blocked-stage <stage> ...] [--blocked-artifact <path> ...] \
  --evidence "<证据>" [...] --why-not-local-fix "<为何不能下游私自兜底>" \
  [--validation-command <下游验收命令>] [--payload <feedback_candidate.json>] [--date YYYYMMDD] --json
```

**模板定点自查**（模板契约改动后自查用，不改任何产物；旧 `validate-template` 子命令）：

```bash
python3 project/traceability/mounts/scripts/create-uf-register.py --feedback-dir project/feedback --repo-root <workspace 根> \
  --template project/traceability/mounts/templates/upstream-feedback.md.tpl --check-template
```

**① 根因分层研判（artifact vs tooling）** —— create 与 fix 都先定此维度（把眼光放深点：同型缺陷反复出现时，光改产物是打地鼠，真正的修法是修产生它的 command/skill/agent）：

| root_cause_layer | 判据 | 修复对象 | 落盘要求 |
|---|---|---|---|
| `artifact`（缺省） | 单条/局部产物写错、漏写、矛盾、追溯断裂；换一次重生成即可纠正 | `upstream.artifacts` 中 `item_ids` 指定条目 | `--upstream-artifact` ≥1 且 `--upstream-id` ≥1 |
| `tooling` | 系统性/复发缺陷：多产物同型错；或生成逻辑/模板/规则/agent 指令本身错，重生成只会复现；根因位于 command/skill/agent 的指令而非产物内容 | `upstream.tooling_targets` 指向的框架定义文件 | `--tooling-target` ≥1（每条须在白名单前缀下）且 `--why-not-local-fix` 须说明「为何是生成器系统性缺陷」 |

研判要点（语义动作，AI 判定；机械判据由 run.py rc=2 兜底）：**复发性测试**——坏产物删掉用现有生成器原样重跑缺陷再现 → tooling；**范围测试**——缺陷只在一条产物 → artifact，同一生成器多条同型 → tooling；**拿不准时走 artifact**（tooling 爆炸半径大、有强制人工门）。

**② 编号规范**：`UF-{YYYYMMDD}-{NNN}`，当日 {NNN} 从 001 连续递增——由 run.py（`next_id_text`）确定性生成，**禁止手编重号**；补录历史 UF 用 `--date YYYYMMDD` 指定前缀。

**③ 渲染契约**（模板 `project/traceability/mounts/templates/upstream-feedback.md.tpl`，占位符契约逐字保持）：占位符均为**双花括号包裹**——枚举式（如 SEVERITY/ISSUE_TYPE/ROOT_CAUSE_LAYER/DATETIME，形如「名:枚举径」）按枚举径替换为传入值；其余大写名（TITLE/ORIGIN_*/UPSTREAM_*/BLOCKED_*/EVIDENCE_SUMMARY/WHY_NOT_LOCAL_FIX）替换为对应入参（无值置空）；小写 `feedback_id` 同形替换；frontmatter 列表（anchors/artifacts/item_ids/tooling_targets/blocked_*）由入参填充。初始 `status` 固定 `open`；正文 §7 写入首条状态历史 `created: - -> open`；§9「下一步操作建议」连同 `NEXT-ACTION` 标记块一并落盘（feedback_id/UPSTREAM_*/VALIDATION_COMMAND 各占位为真实值，命令清单给出 fix（执行档/记账档）/verify/status/close 全套预填）。

**④ 自校验**：生成物 frontmatter 必须过 `validate_uf_data`（schema `yxspec.upstream-feedback/v1`、ID 格式、分层判据）——失败 rc=4，修正参数重跑（UF 未落盘或已落盘但非法时，删除坏文件再跑，不手编修补）。

**⑤ 索引**：`project/feedback/feedback-index.json` 由 run.py 确定性重建（含 next_action/recommended_command），**禁止手编**；缺失或损坏时本命令重建即修复。

**索引 next_action 规则**（旧单体表逐行；消费方按此扫阻塞项）：

| status | next_action | recommended_command |
|---|---|---|
| `open` | `fix` | fix 预填命令 |
| `fixed` | `verify` | verify 预填命令 |
| `verify_failed` | `fix` | fix 预填命令 |
| `closed` | `none` | 空 |

**阻塞判定**：`open`（severity ∈ {blocking, major} 时阻塞）/ `fixed`（阻塞，直到验证通过）/ `verify_failed`（阻塞）；`closed` 不阻塞。

**rc 语义**：0=已登记（`--json` 吐 feedback_id/file/next_action/uf_count；`--check-template` 时 0=模板契约通过）；2=参数缺失、`--payload` 不可读/非对象或分层判据不满足（issues 列出缺失项）；4=模板契约或生成物校验失败。

**查询（list/status）不立步**：本命令查询口径 = 直跑收编件子命令（只读，rc 0/2）：

```bash
python3 project/traceability/mounts/scripts/feedback_ops.py list --feedback-dir project/feedback --repo-root <workspace 根> [--open|--blocking|--stage <stage>|--json]
python3 project/traceability/mounts/scripts/feedback_ops.py status <UF-ID> --feedback-dir project/feedback --repo-root <workspace 根> [--json]
```

**post（后置门控）** —— 本步完成后确认**产出物**落盘；缺任 → 停步重做，不得自报完成：

```bash
for p in project/feedback project/feedback/feedback-index.json; do
  [ -e "$p" ] || { echo "post: 产物缺失 $p"; exit 1; }
done
echo "post: 产物就绪（2 项）"
```

**step 快照（全局回溯点）** —— post 通过后把**本步产物**单独提交并打快照 tag（幂等/非仓不停步；回溯用法见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/snapshot-git-checkpoint.py --trace-root project/traceability --stage feedback \
  --node uf-create --outputs "project/feedback project/feedback/feedback-index.json" --repo "" \
  --tag True --tag-prefix "yxspec"
```

**失败埋点（on-failure 协议）** —— 本步**任何失败先记 fault 再停步**（不记就停 = 丢现场；severity/字段纪律与可选参数见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/fault-capture.py record --trace-root project/traceability --stage feedback \
  --node uf-create --phase <gate|execute|post|dispatch|other> \
  --category <gate_missing_input|exec_error|post_missing_output|contract_mismatch|env_dep|prose_ambiguity|other> \
  --rc <失败命令退出码，机械抄> --repro "<可重放的失败命令行，机械抄>" \
  --evidence "<错误输出头几行/缺失路径，机械抄>"
```

> 本步收尾（台账/快照/埋点）按总纲「## 步协议」执行，收尾命令在同一轮响应中一并提交；未按协议收尾 = 本步未完成。
