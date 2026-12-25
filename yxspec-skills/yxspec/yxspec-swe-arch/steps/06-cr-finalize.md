
> **本步原则**：设计内分支：pending stub 存在（本次为某 CR 的 SWE.2 增量重跑）→ 回填三件套；不存在 → 本步自跳（无产物不空跑）。delta 表只写 swe-arch 维度行（维度列：模块action变更 / SWR归属纠正 / 新增SWR映射 / 契约·冻结点），每行必须带证据列（源码行号 / commit / review 编号），无证据不通过自检；impact frontmatter `status` **保持 pending**（swe-arch-if 尚未完成，本阶段不转 done）；CR stub 处理或索引脚本失败须修复后重试，不得静默通过。

## 会话台账（Step级）

**step 指标台账** —— post 通过后**必须**追加一行（append-only；停步也照记；字段纪律与可选参数见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/ledger-step.py --trace-root project/traceability --stage swe-arch --node cr-finalize \
  --action "<策略标识，<capability>/<impl>>" \
  --in <输入规模> --out <产出规模> --skipped <跳过数> --retry <重试数> --error <失败数> \
  --summary "<一句话 + 关键计数>"
```

**gate（前置门控）** —— 本步开始前确认**所需输入**就绪；缺任 → 停步，不得自报完成：

```bash
for p in project/specs/sw-arch; do
  [ -e "$p" ] || { echo "gate: 输入缺失 $p"; exit 1; }
done
echo "gate: 输入就绪（1 项）"
```

**策略：stub-refill（CR 变更档案收尾，探测 + 回填）** —— 常规（非 CR）重跑自跳；仅当存在 pending stub（本次为某 CR 的 SWE.2 增量重跑）时执行回填三件套。

**① 探测**（确定性脚本，零产物场景自跳）：

```bash
TRACK="$(cat project/runtime/swe-arch/track_current 2>/dev/null || true)"
EX="project/inputs/extracted/swe-arch${TRACK:+/$TRACK}"
ARCH="project/specs/sw-arch${TRACK:+/$TRACK}/sw-arch-<spec_id>${TRACK:+-$TRACK}.md"
python3 .agents/skills/yxspec-swe-arch/scripts/cr-stub-refill.py --specs-dir project/specs/sw-arch --out $EX/cr-finalize-status.json --json
```

`pending_count=0` → 本步自跳完成（判定留痕已落 `project/inputs/extracted/swe-arch/cr-finalize-status.json`，post 可检）。`pending_count>0` → 逐 stub 执行 ②③④。

**② 回填 impact（SWE.2 部分）**——对每个 pending stub（`project/specs/sw-arch/cr-{id}/cr-{id}-impact.md`），按模板 `project/traceability/mounts/templates/cr-stage-impact.md.tpl` 结构回填：

- **§1 变更范围与上游落点**：一句话说明本次 CR 触发本阶段的原因 + 上游条目落点（不复述 CR 全局背景，全局背景见 `changes/cr-{id}/cr-{id}.md`）
- **§2 详细变更内容（delta）**：追加 `模块action变更 / SWR归属纠正 / 新增SWR映射 / 契约·冻结点（swe-arch 维度）` 维度行（维度列填：模块action变更 / SWR归属纠正 / 新增SWR映射 / 契约·冻结点），**每行带证据列**（源码行号 / commit / review 编号）；无证据不通过自检
- **§3 受影响文件索引**：SWE.2 产物行（`sw-arch-{spec_id}.md` / `sw-arch-if-contract.json` / `sw-arch-modules.json` / `mod-swr-mapping.json` / `sw-arch-framework-preview.md`，变更类型 modify/add）
- **§4 审查指针**：`review-swe_arch-{yyyy}-{nnn} {verdict}（{偏离数} 偏离）；commit {hash}`（未审查时填 `待审查` 占位）
- frontmatter `filled_at` 填实时时间戳；**`status` 保持 `pending`**（swe-arch-if 尚未完成，本阶段不转 done——旧命令 CR 段逐字口径）

**③ 主文档变更历史追加版本行**——在 `project/specs/sw-arch` 下 `sw-arch-*.md` 命中的 SW-ARCH 主文档「## 变更历史」表追加一行（版本号递增），变更描述列含 CR-ID + 摘要 + 指向 `cr-{id}/cr-{id}-impact.md` 的相对链接。

**④ 刷新 CR 索引**（副本 `.agents/skills/yxspec-swe-arch/scripts/scan_changes.py`，与 10 命令共用件同源）：

```bash
python3 .agents/skills/yxspec-swe-arch/scripts/scan_changes.py index \
  --changes-dir project/changes --specs-dir project/specs
```

**⑤ 台账**：pending_count / 回填 stub 数 / 变更历史追加行数抄进步指标台账；回填摘要（CR-ID 清单）记 `--summary`。

> 幂等：`status != pending` 的 stub 不再回填；④ 的索引刷新可重复执行（全量重建）。CR stub 处理或索引脚本失败 → 修复后重试，不得静默通过。

**post（后置门控）** —— 本步完成后确认**产出物**落盘；缺任 → 停步重做，不得自报完成：

```bash
TRACK="$(cat project/runtime/swe-arch/track_current 2>/dev/null || true)"
EX="project/inputs/extracted/swe-arch${TRACK:+/$TRACK}"
ARCH="project/specs/sw-arch${TRACK:+/$TRACK}/sw-arch-<spec_id>${TRACK:+-$TRACK}.md"
for p in $EX/cr-finalize-status.json; do
  [ -e "$p" ] || { echo "post: 产物缺失 $p"; exit 1; }
done
echo "post: 产物就绪（1 项）"
```

**step 快照（全局回溯点）** —— post 通过后把**本步产物**单独提交并打快照 tag（幂等/非仓不停步；回溯用法见总纲 §步协议）：

```bash
TRACK="$(cat project/runtime/swe-arch/track_current 2>/dev/null || true)"
EX="project/inputs/extracted/swe-arch${TRACK:+/$TRACK}"
ARCH="project/specs/sw-arch${TRACK:+/$TRACK}/sw-arch-<spec_id>${TRACK:+-$TRACK}.md"
python3 project/traceability/mounts/scripts/snapshot-git-checkpoint.py --trace-root project/traceability --stage swe-arch \
  --node cr-finalize --outputs "$EX/cr-finalize-status.json" --repo "" \
  --tag true --tag-prefix "yxspec"
```

**失败埋点（on-failure 协议）** —— 本步**任何失败先记 fault 再停步**（不记就停 = 丢现场；severity/字段纪律与可选参数见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/fault-capture.py record --trace-root project/traceability --stage swe-arch \
  --node cr-finalize --phase <gate|execute|post|dispatch|other> \
  --category <gate_missing_input|exec_error|post_missing_output|contract_mismatch|env_dep|prose_ambiguity|other> \
  --rc <失败命令退出码，机械抄> --repro "<可重放的失败命令行，机械抄>" \
  --evidence "<错误输出头几行/缺失路径，机械抄>"
```

> 本步收尾（台账/快照/埋点）按总纲「## 步协议」执行，收尾命令在同一轮响应中一并提交；未按协议收尾 = 本步未完成。
