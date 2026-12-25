
> **本步原则**：render_mode 单一事实源在 $CFG generate.render_mode（scripted 缺省 = 表格段 render_blocks 确定性渲染，1 Block N / worker legacy = 4 Block A~D 全章 AI 渲染）；两模式产出同一份 PRD，下游无差异。

## 会话台账（Step级）

**step 指标台账** —— post 通过后**必须**追加一行（append-only；停步也照记；字段纪律与可选参数见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/ledger-step.py --trace-root project/traceability --stage prd-analysis --node generate-spawn \
  --action "<策略标识，<capability>/<impl>>" \
  --in <输入规模> --out <产出规模> --skipped <跳过数> --retry <重试数> --error <失败数> \
  --summary "<一句话 + 关键计数>"
```

**gate（前置门控）** —— 本步开始前确认**所需输入**就绪；缺任 → 停步，不得自报完成：

```bash
for p in project/inputs/extracted/prd/prd-merged.md project/inputs/extracted/prd/batch-plan.yaml; do
  [ -e "$p" ] || { echo "gate: 输入缺失 $p"; exit 1; }
done
echo "gate: 输入就绪（2 项）"
```

> **派发协议与反例黑名单唯一源**：`project/traceability/mounts/references/dispatch-protocol.md`（先读后派发）。

```bash
CFG=project/inputs/clarify/prd/prd-pipeline-config.yaml
OUT=project/inputs/extracted/prd
PIPE=project/traceability/mounts/scripts/pipeline.py   # 打包后自动改写为包内挂载路径

# 8a 生成 prompts
python3 $PIPE gen-worker-prompts --config $CFG --mode generate \
  --batch-plan $OUT/batch-plan.yaml --merged $OUT/prd-merged.md \
  --out $OUT/worker_prompts/worker_prompts_generate.json
# 8b 滑窗 spawn generate（角色 = project/traceability/mounts/prompts/generate-worker.md；
#    scripted=1 个 gen-block-N / legacy=4 个 gen-block-{A,B,C,D}；Block ≤ concurrency 自然一轮；
#    done 判据 = partial-prd-block-*.md 落盘 + 8c 校验过；worker 只渲染叙事段，
#    §3.2/§4~§8 表格由 splice 用 render_blocks 渲染）→ 确定性拼接：
python3 $PIPE splice-prd --config $CFG --partial-dir $OUT/partial/ \
  --out project/specs/prd/prd-{project_id}.md
# 8c Block 产出独立验证
python3 $PIPE verify-partials --mode generate --partial-dir $OUT/partial/ \
  --worker-reports $OUT/worker_prompts/generate_results.json
```

splice 内含 N22/23/24 后处理；产出 `prd-{project_id}.md` + `.sha256`（N1 新鲜度锚点）。

**完成条件**：PRD + .sha256 落盘、verify-partials generate PASS（非空 >100B + REQ 表格行；Block N 为叙事块 META_BLOCK_IDS 豁免）；`PRDFP-GENERATE`（+D{N}）→ done。

台账 action：`generate-spawn/滑窗+splice-prd`。

**post（后置门控）** —— 本步完成后确认**产出物**落盘；缺任 → 停步重做，不得自报完成：

```bash
for p in project/specs/prd; do
  [ -e "$p" ] || { echo "post: 产物缺失 $p"; exit 1; }
done
echo "post: 产物就绪（1 项）"
```

**step 快照（全局回溯点）** —— post 通过后把**本步产物**单独提交并打快照 tag（幂等/非仓不停步；回溯用法见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/snapshot-git-checkpoint.py --trace-root project/traceability --stage prd-analysis \
  --node generate-spawn --outputs "project/specs/prd" --repo "" \
  --tag True --tag-prefix "yxspec"
```

**失败埋点（on-failure 协议）** —— 本步**任何失败先记 fault 再停步**（不记就停 = 丢现场；severity/字段纪律与可选参数见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/fault-capture.py record --trace-root project/traceability --stage prd-analysis \
  --node generate-spawn --phase <gate|execute|post|dispatch|other> \
  --category <gate_missing_input|exec_error|post_missing_output|contract_mismatch|env_dep|prose_ambiguity|other> \
  --rc <失败命令退出码，机械抄> --repro "<可重放的失败命令行，机械抄>" \
  --evidence "<错误输出头几行/缺失路径，机械抄>"
```

> 本步收尾（台账/快照/埋点）按总纲「## 步协议」执行，收尾命令在同一轮响应中一并提交；未按协议收尾 = 本步未完成。
