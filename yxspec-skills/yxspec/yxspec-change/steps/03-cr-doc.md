
> **本步原则**：CR 模板字段结构唯一权威——差异无可推导信息时如实填占位，禁止臆造、禁止自行删模板定义字段；frontmatter date 取命令实时时钟（策略 run.py），不用会话记忆里的日期；§2/§4 行数据必须与 diff-report/impact 同源，不自拼表格；每 CR 独立建档避免多 CR 串味。

## 会话台账（Step级）

**step 指标台账** —— post 通过后**必须**追加一行（append-only；停步也照记；字段纪律与可选参数见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/ledger-step.py --trace-root project/traceability --stage change --node cr-doc \
  --action "<策略标识，<capability>/<impl>>" \
  --in <输入规模> --out <产出规模> --skipped <跳过数> --retry <重试数> --error <失败数> \
  --summary "<一句话 + 关键计数>"
```

**gate（前置门控）** —— 本步开始前确认**所需输入**就绪；缺任 → 停步，不得自报完成：

```bash
for p in project/inputs/extracted/change/diff-report.json project/inputs/extracted/change/impact.json; do
  [ -e "$p" ] || { echo "gate: 输入缺失 $p"; exit 1; }
done
echo "gate: 输入就绪（2 项）"
```

**策略：assemble（CR 文档装配）** —— ① 脚本数据装配骨架 → ② 主 agent 补写语义段 → ③ 一致性核验。

**① 数据装配**（frontmatter / §1 基本信息 / §2 变更源清单 / §4 受影响阶段表——全部行数据同源自 diff-report 与 impact，禁手拼）：

```bash
python3 project/traceability/mounts/scripts/crdoc-assemble.py --diff-report project/inputs/extracted/change/diff-report.json --impact project/inputs/extracted/change/impact.json \
  --change-root project/changes/<impact.json 的 cr_dir 目录名> \
  --template project/traceability/mounts/templates/change-request.md.tpl \
  --affected-key affected_stages --json
```

脚本产出 CR 文档（`cr-{id}.md` 落在 `project/changes/cr-{id}/`，目录名小写与编号大写一一对应；**CR 目录为动态名**，由 `project/inputs/extracted/change/impact.json` 的 `cr_dir` 解析——`--change-root` 传该值，不写死占位名）：frontmatter（`cr_id/title/date/status/change_type/affected_stages`，`date` 取命令实时时钟）、§1 表、§2 表（逐 input 文件一行：比对结果/raw 基线/差异摘要）、§4 表（逐受影响阶段一行：触发原因/入口或级联/specs stub 路径）。`change_type` 推导：全新增源 = `source_ingestion`、含修改源 = `source_modification`、两者混出 = `mixed`。rc≠0 按 issues 停步（模板缺失/产物目录无法定位）。

**② 主 agent 补写语义段**（模板字段唯一权威，不得删字段）：

- **§3 差异分析（逐文件）**：从 `project/inputs/extracted/change/diff-report.json` 逐文件把新增点/修改点/删除点归类入档；修改源附 line-level diff 引用，详细 delta 过长时落 `project/inputs/extracted/change/<cr-id>-delta-<n>.md` 后引用路径。
- **§5 备注/发现项**：diff 过程发现的协议未实现/上游产物缺陷/期望待澄清等非本 CR 范围项只留指针，建议走 feedback 通道，不展开。
- **§6 关联**：本 CR 由上游反馈修复引发时登记 `UF-...` 于 `related_feedback[]`，完成后回填该反馈的 `fix.related_cr_id`；审批记录按需。

**③ 一致性核验**（重跑 ① 的 `--verify` 模式，rc=0 才算本步完成）：

```bash
python3 project/traceability/mounts/scripts/crdoc-assemble.py --diff-report project/inputs/extracted/change/diff-report.json --impact project/inputs/extracted/change/impact.json \
  --change-root project/changes/<impact.json 的 cr_dir 目录名> \
  --template project/traceability/mounts/templates/change-request.md.tpl \
  --affected-key affected_stages --verify --json
```

核验口径：frontmatter `affected_stages` 与 impact.json 一致、§2 行数 = diff-report 文件数、§4 行数 = 受影响阶段数、§3 每个修改/新增文件有小节。不一致 → 修文档后重跑，不得改数据源迁就文档。

> 幂等：cr-{id}.md 已存在且 ③ rc=0 时本步自跳；重装配删文档后重跑（stub-scaffold 之前完成即可）。

**失败埋点（on-failure 协议）** —— 本步**任何失败先记 fault 再停步**（不记就停 = 丢现场；severity/字段纪律与可选参数见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/fault-capture.py record --trace-root project/traceability --stage change \
  --node cr-doc --phase <gate|execute|post|dispatch|other> \
  --category <gate_missing_input|exec_error|post_missing_output|contract_mismatch|env_dep|prose_ambiguity|other> \
  --rc <失败命令退出码，机械抄> --repro "<可重放的失败命令行，机械抄>" \
  --evidence "<错误输出头几行/缺失路径，机械抄>"
```

> 本步收尾（台账/快照/埋点）按总纲「## 步协议」执行，收尾命令在同一轮响应中一并提交；未按协议收尾 = 本步未完成。
