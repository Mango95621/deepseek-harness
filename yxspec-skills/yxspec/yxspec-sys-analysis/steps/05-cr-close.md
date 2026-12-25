
> **本步原则**：设计内分支：pending stub 存在 → 回填三件套；不存在 → 本步自跳（无产物不空跑）。回填只写 sys 维度行，frontmatter status 保持 pending（sys-arch 链尾转 done）；每行 delta 必须带证据列（源码行号/commit/review 编号），无证据不通过 self-check。

## 会话台账（Step级）

**step 指标台账** —— post 通过后**必须**追加一行（append-only；停步也照记；字段纪律与可选参数见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/ledger-step.py --trace-root project/traceability --stage sys-analysis --node cr-close \
  --action "<策略标识，<capability>/<impl>>" \
  --in <输入规模> --out <产出规模> --skipped <跳过数> --retry <重试数> --error <失败数> \
  --summary "<一句话 + 关键计数>"
```

**gate（前置门控）** —— 本步开始前确认**所需输入**就绪；缺任 → 停步，不得自报完成：

```bash
for p in project/specs/sys; do
  [ -e "$p" ] || { echo "gate: 输入缺失 $p"; exit 1; }
done
echo "gate: 输入就绪（1 项）"
```

**策略：stub-refill（CR 变更档案收尾，探测 + 回填）** —— 常规（非 CR）重跑自跳；仅当存在 pending stub（本次为某 CR 的 SYS.2 增量重跑）时执行回填三件套。

**① 探测**（确定性脚本，零产物场景自跳）：

```bash
python3 project/traceability/mounts/scripts/impact-stub-refill.py --specs-dir project/specs/sys --out project/inputs/extracted/sys/cr-close-status.json --json
```

`pending_count=0` → 本步自跳完成（判定留痕已落 `project/inputs/extracted/sys/cr-close-status.json`，post 可检）。`pending_count>0` → 逐 stub 执行 ②③④。

**② 回填 impact（SYS.2 部分）**——对每个 pending stub（`project/specs/sys/cr-{id}/cr-{id}-impact.md`），按模板 `project/traceability/mounts/templates/cr-stage-impact.md.tpl` 结构回填：

- **§1 变更范围与上游落点**：一句话 + 上游条目区间（源自本次重跑的 briefing/quality-summary 摘要）
- **§2 详细变更内容（delta）**：追加 `sys-req 维度（SR 增删改/属性扩展）` 维度行（维度列填：SR 增删改/属性扩展），**每行带证据列**（源码行号/commit/review 编号）；无证据不通过 self-check
- **§3 受影响文件索引**：sys 产物行（`sys-req-{spec_id}.md`，变更类型 modify/add）
- **§4 审查指针**：`review-sys_analysis-{yyyy}-{nnn} {verdict}（{偏离数} 偏离）；commit {hash}`（未审查时填 `待审查` 占位）
- **frontmatter `status` 保持 `pending`**（sys-arch 链尾转 done——系统架构设计阶段，入口以 command-flow 编排图为准）；`filled_at` 填实时时间戳

**③ 主文档变更历史追加版本行**——在 `project/specs/sys/sys-req-*.md`（`project/specs/sys/sys-req-{spec_id}.md`）的「## 变更历史」表追加一行：版本号递增、变更描述列含 CR-ID + 摘要 + 指向 `cr-{id}/cr-{id}-impact.md` 的相对链接。

**④ 刷新 CR 索引**（原型副本 `project/traceability/mounts/scripts/scan_changes.py`，主会话统一归位 core/scripts/ops 后改指规范本）：

```bash
python3 project/traceability/mounts/scripts/scan_changes.py index \
  --changes-dir project/changes --specs-dir project/specs/sys
```

**⑤ 台账**：pending_count / 回填 stub 数 / 变更历史追加行数抄进步指标台账；回填摘要（CR-ID 清单）记 `--summary`。

> 幂等：`status != pending` 的 stub 不再回填；④ 的索引刷新可重复执行（全量重建）。

**post（后置门控）** —— 本步完成后确认**产出物**落盘；缺任 → 停步重做，不得自报完成：

```bash
for p in project/inputs/extracted/sys/cr-close-status.json; do
  [ -e "$p" ] || { echo "post: 产物缺失 $p"; exit 1; }
done
echo "post: 产物就绪（1 项）"
```

**step 快照（全局回溯点）** —— post 通过后把**本步产物**单独提交并打快照 tag（幂等/非仓不停步；回溯用法见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/snapshot-git-checkpoint.py --trace-root project/traceability --stage sys-analysis \
  --node cr-close --outputs "project/inputs/extracted/sys/cr-close-status.json" --repo "" \
  --tag True --tag-prefix "yxspec"
```

**失败埋点（on-failure 协议）** —— 本步**任何失败先记 fault 再停步**（不记就停 = 丢现场；severity/字段纪律与可选参数见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/fault-capture.py record --trace-root project/traceability --stage sys-analysis \
  --node cr-close --phase <gate|execute|post|dispatch|other> \
  --category <gate_missing_input|exec_error|post_missing_output|contract_mismatch|env_dep|prose_ambiguity|other> \
  --rc <失败命令退出码，机械抄> --repro "<可重放的失败命令行，机械抄>" \
  --evidence "<错误输出头几行/缺失路径，机械抄>"
```

> 本步收尾（台账/快照/埋点）按总纲「## 步协议」执行，收尾命令在同一轮响应中一并提交；未按协议收尾 = 本步未完成。
