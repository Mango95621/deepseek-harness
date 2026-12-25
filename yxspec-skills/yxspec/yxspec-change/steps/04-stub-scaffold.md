
> **本步原则**：stub 是下游阶段的回填骨架不是本命令的产物内容——只搭 pending 骨架，不预填 §1~§4 语义；已存在的 stub 跳过不覆盖（下游回填成果不可被重跑冲掉，架构与接口规范共用一个 stub 时 status 在接口规范链尾转 done 是下游纪律）；specs-owning 之外不建 stub 是决策 D5。

## 会话台账（Step级）

**step 指标台账** —— post 通过后**必须**追加一行（append-only；停步也照记；字段纪律与可选参数见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/ledger-step.py --trace-root project/traceability --stage change --node stub-scaffold \
  --action "<策略标识，<capability>/<impl>>" \
  --in <输入规模> --out <产出规模> --skipped <跳过数> --retry <重试数> --error <失败数> \
  --summary "<一句话 + 关键计数>"
```

**gate（前置门控）** —— 本步开始前确认**所需输入**就绪；缺任 → 停步，不得自报完成：

```bash
for p in project/inputs/extracted/change/impact.json; do
  [ -e "$p" ] || { echo "gate: 输入缺失 $p"; exit 1; }
done
echo "gate: 输入就绪（1 项）"
```

**策略：per-stage（stub 脚手架）** —— ① 逐阶段脚手架 → ② 就位校验。

**① 脚手架**（确定性脚本；为 `project/inputs/extracted/change/impact.json` 里每个 specs-owning 受影响阶段建 `project/specs/{stage}/cr-{id}/cr-{id}-impact.md`）：

```bash
python3 project/traceability/mounts/scripts/stub-per-stage.py --impact project/inputs/extracted/change/impact.json --specs-root project/specs \
  --template project/traceability/mounts/templates/cr-stage-impact.md.tpl \
  --stage-dirs "prd,sys,sw-srs,sw-arch,sqt-tr,sqt-tc,sqt-tp" --status pending --json
```

脚本行为：读 impact.json 的 `affected_stages[]`（全部须在 `prd,sys,sw-srs,sw-arch,sqt-tr,sqt-tc,sqt-tp` 白名单内，越界即 rc 停步）；逐阶段建父目录并按 `project/traceability/mounts/templates/cr-stage-impact.md.tpl` 填 stub（frontmatter `cr_id/stage/status/created_at/filled_at`，`status: pending`）；**已存在的 stub 跳过不覆盖**（下游回填成果不可被重跑冲掉）。非 specs 受影响（impact.json `section4_only`）不建 stub，仅计数回报——它们已由 cr-doc 记入 CR §4（决策 D5）。

**② 就位校验**（同脚本 `--verify` 模式，本步完成判据，rc≠0 停步）：

```bash
python3 project/traceability/mounts/scripts/stub-per-stage.py --impact project/inputs/extracted/change/impact.json --specs-root project/specs \
  --template project/traceability/mounts/templates/cr-stage-impact.md.tpl \
  --stage-dirs "prd,sys,sw-srs,sw-arch,sqt-tr,sqt-tc,sqt-tp" --status pending --verify --json
```

校验口径：受影响阶段数 = stub 落盘数、每个 stub 存在且 frontmatter `status: pending`、`cr_id/stage` 与 impact 一致。

> 下游阶段命令执行时按各自「CR 变更档案收尾」段回填 stub §1~§4 并把 `status` 置 `done`、填 `filled_at`；本命令只搭骨架，不做任何回填。

**post（后置门控）** —— 本步完成后确认**产出物**落盘；缺任 → 停步重做，不得自报完成：

```bash
for p in project/specs; do
  [ -e "$p" ] || { echo "post: 产物缺失 $p"; exit 1; }
done
echo "post: 产物就绪（1 项）"
```

**step 快照（全局回溯点）** —— post 通过后把**本步产物**单独提交并打快照 tag（幂等/非仓不停步；回溯用法见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/snapshot-git-checkpoint.py --trace-root project/traceability --stage change \
  --node stub-scaffold --outputs "project/specs" --repo "" \
  --tag True --tag-prefix "yxspec"
```

**失败埋点（on-failure 协议）** —— 本步**任何失败先记 fault 再停步**（不记就停 = 丢现场；severity/字段纪律与可选参数见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/fault-capture.py record --trace-root project/traceability --stage change \
  --node stub-scaffold --phase <gate|execute|post|dispatch|other> \
  --category <gate_missing_input|exec_error|post_missing_output|contract_mismatch|env_dep|prose_ambiguity|other> \
  --rc <失败命令退出码，机械抄> --repro "<可重放的失败命令行，机械抄>" \
  --evidence "<错误输出头几行/缺失路径，机械抄>"
```

> 本步收尾（台账/快照/埋点）按总纲「## 步协议」执行，收尾命令在同一轮响应中一并提交；未按协议收尾 = 本步未完成。
