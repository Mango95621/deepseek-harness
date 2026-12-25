
> **本步原则**：设计内分支：pending stub 存在 → 回填三件套；不存在 → 本步自跳（无产物不空跑）。回填只写 sqt-tc 维度行（维度列填：用例增删改），frontmatter status 保持 pending（由链尾审查通过转 done）；每行 delta 必须带证据列（源码行号/commit/review 编号），无证据不通过 self-check；§4 审查指针填 review-sqt_case_design-{yyyy}-{nnn} {verdict}（未审查时『待审查』占位）。scan_changes.py 是 vendor 副本（原型，主会话统一归位 core/scripts/ops），索引刷新可重复执行（全量重建）。

## 会话台账（Step级）

**step 指标台账** —— post 通过后**必须**追加一行（append-only；停步也照记；字段纪律与可选参数见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/ledger-step.py --trace-root project/traceability --stage sqt-case-design --node cr-finalize \
  --action "<策略标识，<capability>/<impl>>" \
  --in <输入规模> --out <产出规模> --skipped <跳过数> --retry <重试数> --error <失败数> \
  --summary "<一句话 + 关键计数>"
```

**gate（前置门控）** —— 本步开始前确认**所需输入**就绪；缺任 → 停步，不得自报完成：

```bash
for p in project/specs/sqt-tc project/changes; do
  [ -e "$p" ] || { echo "gate: 输入缺失 $p"; exit 1; }
done
echo "gate: 输入就绪（2 项）"
```

**策略：stub-refill（CR 变更档案收尾，探测 + 回填）** —— 常规（非 CR）重跑自跳；仅当存在 pending stub（本次为某 CR 的 SYS.5 增量重跑）时执行回填三件套。

**① 探测**（确定性脚本，零产物场景自跳）：

```bash
python3 project/traceability/mounts/scripts/cr-stub-refill.py --specs-dir project/specs/sqt-tc --out project/inputs/extracted/sqt-case-design/cr-finalize-status.json --json
```

`pending_count=0` → 本步自跳完成（判定留痕已落 `project/inputs/extracted/sqt-case-design/cr-finalize-status.json`，post 可检）。`pending_count>0` → 逐 stub 执行 ②③④。

**② 回填 impact（sqt-tc 维度）**——对每个 pending stub（`project/specs/sqt-tc/cr-{id}/cr-{id}-impact.md`），按模板 `project/traceability/mounts/templates/cr-stage-impact.md.tpl` 结构回填：

- **§1 变更范围与上游落点**：一句话 + 上游条目区间（源自本次重跑触发的上游变更摘要）
- **§2 详细变更内容（delta）**：追加 `用例增删改（sqt-tc 维度）` 维度行（维度列填：用例增删改），**每行带证据列**（源码行号/commit/review 编号）；无证据不通过 self-check
- **§3 受影响文件索引**：sqt-tc 产物行（`sqt-tc-{spec_id}.md` 主索引 + func/nfr/if 分类分文件，变更类型按实际 add/modify/delete）
- **§4 审查指针**：`review-sqt_case_design-{yyyy}-{nnn} {verdict}（{偏离数} 偏离）；commit {hash}`（未审查时填 `待审查` 占位）
- **frontmatter `status` 保持 `pending`**（链尾审查通过转 done）；`filled_at` 填实时时间戳

**③ 主文档变更历史追加版本行**——在 `project/specs/sqt-tc/sqt-tc-*.md`（`project/specs/sqt-tc/sqt-tc-{spec_id}.md`）的「变更履历」表追加一行：版本号递增、变更描述列含 CR-ID + 摘要 + 指向 `cr-{id}/cr-{id}-impact.md` 的相对链接。

**④ 刷新 CR 索引**（原型副本 `project/traceability/mounts/scripts/scan_changes.py`，主会话统一归位 core/scripts/ops 后改指规范本）：

```bash
python3 project/traceability/mounts/scripts/scan_changes.py index \
  --changes-dir project/changes --specs-dir project/specs
```

**⑤ 台账**：pending_count / 回填 stub 数 / 变更历史追加行数抄进步指标台账；回填摘要（CR-ID 清单）记 `--summary`。

**失败路径（源 Failure 表对应行）**：stub 处理或 CR 索引脚本失败 → 看 rc/exit code 修复后重试，**不得静默通过**（不落 done、不省回填件）；证据 = 脚本 rc + 索引文件落盘核对。

> 幂等：`status != pending` 的 stub 不再回填；④ 的索引刷新可重复执行（全量重建）。

**post（后置门控）** —— 本步完成后确认**产出物**落盘；缺任 → 停步重做，不得自报完成：

```bash
for p in project/inputs/extracted/sqt-case-design/cr-finalize-status.json; do
  [ -e "$p" ] || { echo "post: 产物缺失 $p"; exit 1; }
done
echo "post: 产物就绪（1 项）"
```

**step 快照（全局回溯点）** —— post 通过后把**本步产物**单独提交并打快照 tag（幂等/非仓不停步；回溯用法见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/snapshot-git-checkpoint.py --trace-root project/traceability --stage sqt-case-design \
  --node cr-finalize --outputs "project/inputs/extracted/sqt-case-design/cr-finalize-status.json" --repo "" \
  --tag True --tag-prefix "yxspec"
```

**失败埋点（on-failure 协议）** —— 本步**任何失败先记 fault 再停步**（不记就停 = 丢现场；severity/字段纪律与可选参数见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/fault-capture.py record --trace-root project/traceability --stage sqt-case-design \
  --node cr-finalize --phase <gate|execute|post|dispatch|other> \
  --category <gate_missing_input|exec_error|post_missing_output|contract_mismatch|env_dep|prose_ambiguity|other> \
  --rc <失败命令退出码，机械抄> --repro "<可重放的失败命令行，机械抄>" \
  --evidence "<错误输出头几行/缺失路径，机械抄>"
```

> 本步收尾（台账/快照/埋点）按总纲「## 步协议」执行，收尾命令在同一轮响应中一并提交；未按协议收尾 = 本步未完成。
