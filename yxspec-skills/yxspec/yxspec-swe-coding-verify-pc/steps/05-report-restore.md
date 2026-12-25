
> **本步原则**：目录强隔离：产物只落 $BDIR/verify-pc/，严禁读写 $BDIR/verify/。报告如实呈现——verify_stuck 列人工介入点、out_of_pc_scope 逐项列出不阻塞 result；IMEI 必须显示实际值与来源（用户 --mqtt-imei 指定 / MQTT_IMEI 环境变量 / 未记录），不得默默用默认。还原唯一走 pc-env restore；--keep-env 是用户显式选择而非失败。外部能力缺件（ISS-032）：本步**实际调用** pc-env（restore），其缺件即明确 BLOCK（缺失能力名 + 期望安装位置 `<宿主 skills 根>/pc-env/SKILL.md` + 获取途径），不静默跳过；**--keep-env 时不触发 restore，不因 pc-env 缺失 BLOCK**。

## 会话台账（Step级）

**step 指标台账** —— post 通过后**必须**追加一行（append-only；停步也照记；字段纪律与可选参数见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/ledger-step.py --trace-root project/traceability --stage swe-coding-verify-pc --node report-restore \
  --action "<策略标识，<capability>/<impl>>" \
  --in <输入规模> --out <产出规模> --skipped <跳过数> --retry <重试数> --error <失败数> \
  --summary "<一句话 + 关键计数>"
```

**gate（前置门控）** —— 本步开始前确认**所需输入**就绪；缺任 → 停步，不得自报完成：

```bash
BATCH=$(python3 project/traceability/mounts/scripts/coding_batch.py current-batch --root . | tr -d '\r')
PCDIR=project/tasks/coding-$BATCH/verify-pc
for p in $PCDIR/.spawn/run_state.json $PCDIR/verify_results.json $PCDIR/s1_stability.json; do
  [ -e "$p" ] || { echo "gate: 输入缺失 $p"; exit 1; }
done
echo "gate: 输入就绪（3 项）"
```

**策略：close-out（mark-verified + 报告 + 环境还原）** —— 按模板 `project/traceability/mounts/templates/coding-verify-pc-report.md.tpl` 渲染 `artifact.report`。幂等：报告已存在且 result 字段非空则自跳（重跑需删报告）。

**宿主资产铺设（幂等，先于 ①）**：工作区根 `.claude/` 自备（清单见 references/host-deps.md）（pc-env + coding-state-transition）：

```bash
# （host_supply=off：宿主件由工作区自备，包内不携带，清单见 references/host-deps.md）
mkdir -p .claude/skills
for p in project/traceability/mounts/scripts/pc_env_manager.py project/traceability/mounts/scripts/transition.py; do
  [ -e "$p" ] || { echo "宿主依赖缺失（host_supply=off：工作区自备）: $p"; exit 1; }
done
```

**⓪ 入口判定**（旧编排 `gate_coding_verify.py --flow verify-pc --gate report` 的继承位；rc=2 停步——issues 即停步原因）：

```bash
python3 project/traceability/mounts/scripts/restore-close-out.py --gate report --json
```

**外部能力在位校验（ISS-032，先于 ③）**——本步**实际调用** `pc-env`（restore）。传入 `--keep-env` 时 restore 段不执行、**不触发本校验**（`--keep-env` 不因 pc-env 缺件 BLOCK）；否则 restore 前须在 `<宿主 skills 根>/pc-env/SKILL.md` 校验在位，缺件即**明确 BLOCK**（停在本步、不写成功结论、不降级为通过），输出三要素：①**缺失能力名**：`pc-env` ②**期望安装位置** `<宿主 skills 根>/pc-env/SKILL.md`（宿主显式给 skills 根后按名解析校验，**禁止猜测路径**、禁止以本包位置或 cwd 拼装）③**获取途径**（联系维护人；或从产品线分支完整安装 yxspec 框架后重跑本阶段）。

**① mark-verified**（状态写回批次 INDEX，`$BDIR/coding-plan-index.md` 模块行 `verify_done_at`）——全 ✅ 模块逐个执行 `python3 project/traceability/mounts/scripts/transition.py`（或 `pipeline_state.py mark-verified`）写 `verify_done_at`；`verify_stuck` 模块保持状态，在报告「人工介入点」段列出。

**② 报告生成**（按模板渲染，写 `artifact.report`，即 `$PCDIR/coding-verify-pc-report.md`）：

- **M1 列语义**：`--mqtt-check` 未开 = `-`；`pass` / `env_blocked` / `fixed(N轮)` / `failed`。M1 仅对协议上报类模块有意义，其余模块该列恒为 `-`。
- **M1 IMEI 显示**：`--mqtt-check` 开启时读 `$PCDIR/mqtt/imei_used.txt`，在报告 M1 段标注实际使用 IMEI 及来源（用户 `--mqtt-imei` 指定 / 环境变量 `MQTT_IMEI` / 未记录）；文件缺失则标注「未记录」。IMEI 可选但必须显示来源，不得默默用默认。
- **out_of_pc_scope 事件**逐项列出（涉及文件、失败描述、建议走嵌入式 verify），不阻塞 result。

**③ 环境还原**——调宿主 `pc-env` 的 restore（基于 baseline-diff，覆盖 `PULL_SPECS` 全集）。**`--keep-env` 传入则跳过 = 设计内分支**（用户显式保留环境，非失败，报告注明"环境未还原"）。还原唯一走 pc-env restore；缺件按上方 ISS-032 三要素 BLOCK。

> M1 无专项还原：本次 `--mqtt-check` 走默认零注入（不改固件/NV/桩），`mqtt/` 下产物为过程文件，随 `verify-pc/` 目录留存供查阅。

**post（后置门控）** —— 本步完成后确认**产出物**落盘；缺任 → 停步重做，不得自报完成：

```bash
BATCH=$(python3 project/traceability/mounts/scripts/coding_batch.py current-batch --root . | tr -d '\r')
PCDIR=project/tasks/coding-$BATCH/verify-pc
for p in $PCDIR/coding-verify-pc-report.md; do
  [ -e "$p" ] || { echo "post: 产物缺失 $p"; exit 1; }
done
echo "post: 产物就绪（1 项）"
```

**step 快照（全局回溯点）** —— post 通过后把**本步产物**单独提交并打快照 tag（幂等/非仓不停步；回溯用法见总纲 §步协议）：

```bash
BATCH=$(python3 project/traceability/mounts/scripts/coding_batch.py current-batch --root . | tr -d '\r')
PCDIR=project/tasks/coding-$BATCH/verify-pc
python3 project/traceability/mounts/scripts/snapshot-git-checkpoint.py --trace-root project/traceability --stage swe-coding-verify-pc \
  --node report-restore --outputs "$PCDIR/coding-verify-pc-report.md" --repo "" \
  --tag True --tag-prefix "yxspec"
```

**失败埋点（on-failure 协议）** —— 本步**任何失败先记 fault 再停步**（不记就停 = 丢现场；severity/字段纪律与可选参数见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/fault-capture.py record --trace-root project/traceability --stage swe-coding-verify-pc \
  --node report-restore --phase <gate|execute|post|dispatch|other> \
  --category <gate_missing_input|exec_error|post_missing_output|contract_mismatch|env_dep|prose_ambiguity|other> \
  --rc <失败命令退出码，机械抄> --repro "<可重放的失败命令行，机械抄>" \
  --evidence "<错误输出头几行/缺失路径，机械抄>"
```

> 本步收尾（台账/快照/埋点）按总纲「## 步协议」执行，收尾命令在同一轮响应中一并提交；未按协议收尾 = 本步未完成。
