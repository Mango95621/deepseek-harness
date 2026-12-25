
> **本步原则**：报告只读产物汇总，不产新事实：每个数字从 INDEX / resolution_auto_result.json / auto_resolve_result.json 现读，不从记忆手编。不自动执行下一步；下一步建议由命令级 advise 动态渲染，本步正文零路由话语。

## 会话台账（Step级）

**step 指标台账** —— post 通过后**必须**追加一行（append-only；停步也照记；字段纪律与可选参数见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/ledger-step.py --trace-root project/traceability --stage swe-coding-plan --node report \
  --action "<策略标识，<capability>/<impl>>" \
  --in <输入规模> --out <产出规模> --skipped <跳过数> --retry <重试数> --error <失败数> \
  --summary "<一句话 + 关键计数>"
```

**完成报告**（编排器直接输出，不下沉 worker；旧命令步骤 14 迁移）——批次反查定位后读产物汇总两部分：

```bash
BATCH=$(python3 project/traceability/mounts/scripts/coding_batch.py current-batch --root . | tr -d '\r')
BDIR=project/tasks/coding-$BATCH
INDEX=$BDIR/coding-plan-index.md
SPAWN=$BDIR/plan/.spawn
```

**① 模块摘要**：读 `$INDEX` 模块表逐行核对，输出分类计数与清单——`{M} 个` planned（成功）/ failed（含 `category=`，UF 关涉与否分组）/ blocked（含 step4 切片失败原因）。

**② UF 候选汇总**：三类来源逐条列出——`$SPAWN/auto_resolve_result.json` 中 `followup_arch_update=true` 的自动放行项；`$SPAWN/resolution_auto_result.json` 的 no_default 保留 blocking；失败模块 notes 上游关涉项（unresolved-resolve 步 UF Hook 输出）。每条经宿主 `yxspec-upstream-feedback` skill 生成 `/yxspec:feedback create` 候选命令；闭环归 feedback 事后处理，本命令不执行。

**③ 隐性需求承载机械门（C-IMP，文档存在时硬门）**：逐条核对每个模块承载的 IMP 是否全部进入其编码计划的 `business_tasks[].swr_ids`，且未挂入非承载模块；rc≠0 → 本批次不得报告完成，列出偏离条目回到对应模块的计划步：

```bash
TE=$(python3 project/traceability/mounts/scripts/track_env.py) || exit $?; eval "$TE"
DOC="project/inputs/baselines/${TRACK:+$TRACK-}implicit-swr_srs.md"
[ -e "$DOC" ] && python3 .agents/skills/yxspec-swe-coding-plan/scripts/implicit_coverage.py check-plan \
  --doc "$DOC" --plan-dir $BDIR/plan
```

输出 JSON 的 `errors[]`：`C-IMP 未覆盖`（承载但未落计划）/ `归属偏离`（计划挂入非承载模块）/ `无计划文件`（承载模块缺计划）逐条列出，不得自行豁免。

> 下一步建议不在此输出——由命令级 advise 按命令编排图动态渲染；本步完成即整条 flow DONE，不自动执行任何后续命令。

**失败埋点（on-failure 协议）** —— 本步**任何失败先记 fault 再停步**（不记就停 = 丢现场；severity/字段纪律与可选参数见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/fault-capture.py record --trace-root project/traceability --stage swe-coding-plan \
  --node report --phase <gate|execute|post|dispatch|other> \
  --category <gate_missing_input|exec_error|post_missing_output|contract_mismatch|env_dep|prose_ambiguity|other> \
  --rc <失败命令退出码，机械抄> --repro "<可重放的失败命令行，机械抄>" \
  --evidence "<错误输出头几行/缺失路径，机械抄>"
```

> 本步收尾（台账/快照/埋点）按总纲「## 步协议」执行，收尾命令在同一轮响应中一并提交；未按协议收尾 = 本步未完成。
