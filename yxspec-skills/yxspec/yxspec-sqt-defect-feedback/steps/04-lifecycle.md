
> **本步原则**：状态机取值域与合法转移集合权威 = sqt-strategy 常量表（本步 event-apply 策略 cell 的 references/rules/sqt-constants.md vendor 副本）§0.22/§0.23（脚本 ALLOWED_DEF_TRANSITIONS 即其机械实现）；非法转移被脚本拒绝，禁止绕过。事件证据前置校验不过 → 脚本拒绝转移报缺失证据，禁止 --assume 伪造（--assume 是人工兜底显式通道，使用须在 --summary 注明 assumed evidence）。close 是 release 级负责人动作：verified→closed 须 --evidence-file 关闭确认证据，负责人确认后 ci 进入 enforced（长期回归守护），AI 不得代行确认。deferred 状态禁用——延期以路由字段 blocked_by=deferred_decision 表达，不改状态机。multi-worker 并发安全由脚本内跨平台文件锁保证（任务台账与分域索引 read-改-write 全程持锁），主 agent 不做并发仲裁。本模式与生成模式互斥：本轮调用带生命周期子命令时 generate-dr/ai-review 两步按参数 absent 幂等自跳。

## 会话台账（Step级）

**step 指标台账** —— post 通过后**必须**追加一行（append-only；停步也照记；字段纪律与可选参数见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/ledger-step.py --trace-root project/traceability --stage sqt-defect-feedback --node lifecycle \
  --action "<策略标识，<capability>/<impl>>" \
  --in <输入规模> --out <产出规模> --skipped <跳过数> --retry <重试数> --error <失败数> \
  --summary "<一句话 + 关键计数>"
```

**gate（前置门控）** —— 本步开始前确认**所需输入**就绪；缺任 → 停步，不得自报完成：

```bash
for p in project/specs/sqt-dr project/tests/defect-reports; do
  [ -e "$p" ] || { echo "gate: 输入缺失 $p"; exit 1; }
done
echo "gate: 输入就绪（2 项）"
```

**策略：event-apply（DEF 生命周期状态机推进）** —— 执行主体是收编脚本 `project/traceability/mounts/scripts/sqt_defect_lifecycle.py`（事件表/证据校验/ci 联动/§8 重建/索引同步确定性全权），主 agent 只做子命令路由与证据参数组装。幂等：事件在状态机内天然不可重放（非法转移被脚本拒绝，重复 update 同事件 = rc≠0），backfill/sync-index 可重复执行（append/全量重建）。

**⇨ 模式自跳**：读本轮用户参数——生成模式（无参/`batch`，无生命周期子命令）→ 本步自跳（零产物零写入，直接 `--next`）；生命周期模式（`status/update/close/backfill/sync-index` 任一）→ 继续。

**① 目标 SQT-DR 定位**：`--sqt-dr` 显式给定优先；缺省取 `project/specs/sqt-dr/**/sqt-dr-*.md` 最新（排除 `index-` 索引文件）。SQT-DR 内部主键 = `{spec_id}-def-{seq:4}`（沿用 def-{yyyy}-{nnnn} 已分配 SEQ，正文小写、读取兼容历史大写）。

**② 子命令路由**（脚本 rc≠0 = 拒绝转移/证据缺失，沿 stderr 显式报告停步）：

| 子命令 | 语义 | 关键参数 | 状态/联动 |
|---|---|---|---|
| `status` | 只读查态 | `--def <DEF-ID>` | 零写入；stdout JSON（当前状态 + §6 ci 条目） |
| `update` | 事件转移 | `--def` + `--event fix_start/fix_pass/fix_fail/triage_pass/regression_pass/regression_fail` + 证据参数 | 按事件表转移 + §6 ci 联动 + §8 重建 |
| `close` | 关闭确认 | `--def` + `--evidence-file <关闭确认记录>` | verified→closed + ci=enforced |
| `backfill` | 补证据不改状态 | `--def` + `--evidence-file/--evidence-dir/--log` | 状态不变，证据追加闭环证据列 |
| `sync-index` | 分域索引同步 | `--sqt-dr <index 路径>` | 读各域 DR 重建索引 YAML 计数与 §1~§4 |

```bash
python3 project/traceability/mounts/scripts/sqt_defect_lifecycle.py <子命令> \
  --def <DEF-ID> [--sqt-dr <路径>] [证据参数] [--dry-run] \
  && python3 project/traceability/mounts/scripts/sqt_defect_lifecycle.py status --def <DEF-ID> --sqt-dr <路径>
```

**③ 事件证据前置**（脚本 validate_event_evidence 机械校验，缺失即拒绝转移）：fix_start 须 `--summary`；fix_pass 须 `--commit` + `--build-result pass` + `--build-log`；fix_fail 须 `--build-result fail` + `--build-log`；triage_pass/regression_pass 须 `--report`（同 TC 裸复测/复测批次报告，`--run-json` 强校验目标 TC 全 passed）；regression_fail 须 `--report` + `--failure-signature`；close_confirm 须 `--evidence-file`。**人工核验事件**（close_confirm / regression_fail / triage_pass）是人工确认点——脚本证据校验只是机械前置，**须经人工核验后才放行**（regression_fail 的失败签名与复现证据匹配性由人工确认）。triage_pass 连续 PASS 次数门槛 = `2`（LOOP-014，防设备偶发）。`--assume` 是人工兜底显式通道——使用时必须在 `--summary` 注明 assumed evidence，禁止用它伪造真实证据。

**④ 状态机与 ci 联动**（取值域与转移集合权威 = `project/traceability/mounts/rules/sqt-constants.md` §0.22/§0.23，脚本 ALLOWED_DEF_TRANSITIONS / event_ci_status 即其机械实现）：主线 open→assigned→fixing→fixed→verified→closed；快捷 open→fixing、open→verified（triage_pass 裸复测探真假）；回退 fixing→assigned/reopened（fix_fail）；重开 fixed/verified/closed→reopened（regression_fail）。ci 联动：fix_pass→active、triage/regression_pass→verified、regression_fail→reopened、close_confirm→enforced。**deferred 禁用**——延期以路由字段 `blocked_by=deferred_decision` 表达，不改状态机。

**⑤ close 纪律（负责人动作）**：close = verified→closed 的 release 级确认，须 `--evidence-file` 关闭确认记录；**AI 不得代行负责人确认**——用户未显式要求 close 时只推进到 verified 为止，并在复述中提示「关闭确认待负责人」。close 后 ci 进入 enforced（长期回归守护）。

**⑥ 执行留痕与台账**：每轮事件把子命令/DEF-ID/旧态→新态/ci 态/证据参数抄 `project/inputs/extracted/sqt-defect-feedback/lifecycle-status.json`（status 只读同样登记）；关键计数（转移数/回退数/索引同步域数）抄进 step 指标台账；`--summary` 一句话结论后 `--next`（生命周期模式至此本命令收口——修复与回归由下游 app-coding / sqt-auto-test 按 §8 推荐命令执行，本命令不直接修码不复测）。

> 并发纪律：任务台账与分域索引的 read-改-write 全程持脚本内跨平台文件锁（多域 worker 并发安全，P0-2/P0-3 语义），主 agent 不做并发仲裁、不手工改写索引计数。

**post（后置门控）** —— 本步完成后确认**产出物**落盘；缺任 → 停步重做，不得自报完成：

```bash
for p in project/inputs/extracted/sqt-defect-feedback/lifecycle-status.json; do
  [ -e "$p" ] || { echo "post: 产物缺失 $p"; exit 1; }
done
echo "post: 产物就绪（1 项）"
```

**step 快照（全局回溯点）** —— post 通过后把**本步产物**单独提交并打快照 tag（幂等/非仓不停步；回溯用法见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/snapshot-git-checkpoint.py --trace-root project/traceability --stage sqt-defect-feedback \
  --node lifecycle --outputs "project/inputs/extracted/sqt-defect-feedback/lifecycle-status.json" --repo "" \
  --tag True --tag-prefix "yxspec"
```

**失败埋点（on-failure 协议）** —— 本步**任何失败先记 fault 再停步**（不记就停 = 丢现场；severity/字段纪律与可选参数见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/fault-capture.py record --trace-root project/traceability --stage sqt-defect-feedback \
  --node lifecycle --phase <gate|execute|post|dispatch|other> \
  --category <gate_missing_input|exec_error|post_missing_output|contract_mismatch|env_dep|prose_ambiguity|other> \
  --rc <失败命令退出码，机械抄> --repro "<可重放的失败命令行，机械抄>" \
  --evidence "<错误输出头几行/缺失路径，机械抄>"
```

> 本步收尾（台账/快照/埋点）按总纲「## 步协议」执行，收尾命令在同一轮响应中一并提交；未按协议收尾 = 本步未完成。
