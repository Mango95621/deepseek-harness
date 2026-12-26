
> **本步原则**：半停止语义（常驻进程「启动≠完成」与 step「跑完吐 JSON」模型冲突的裁决）：本步完成判据 = **采集进程已启动且首窗存活**——常驻模式等一个采集窗口 + `wait_grace_s`（策略 config）后再判进程存活（判活机制由执行流程段声明的策略承载），随后返回 run_id/证据目录/PID/实时监控命令即停：不等待采集结束，不生 DEF、不进 commit；`--report` 渲染或每日巡检 = 幂等重入续接。优雅停止 `kill $(cat <pid>)`（**勿 kill -9**，否则游标可能丢本窗）。执行端归档豁免（UD-2 注记逐字保留）：soak 执行端脚本在业务仓现 HEAD 已归档 tools/_archive_soak/（仅 soak_config.py + config/soak.yaml 可用）——runner 探测到脚本缺失且归档目录存在时报告归档事实并暂停（rc=2），不得把归档脚本当活契约运行；SOAK 运行时状态记 pending。错误语义逐字：配置校验失败（台架数≠场景数/IMEI 非法/mcp_base 缺）→ 中止；某台架固化 FAIL（BLE 鉴权失败等）→ 其余台架照常，FAIL 台架采集时由 COLLECT_API/R6 体现；采集进程 fatal 退出 → 打印 monitor.log 尾部；重固化异常单轮跳过下轮重试（不中断采集）。

## 会话台账（Step级）

**step 指标台账** —— post 通过后**必须**追加一行（append-only；停步也照记；字段纪律与可选参数见总纲 §步协议）：

```
yxspec_ledger_step { traceRoot: 'project/traceability', stage: 'sqt-auto-test', node: 'soak-run', action: '<策略标识，<capability>/<impl>>', inputCount: <输入规模>, outputCount: <产出规模>, skipped: <跳过数>, retry: <重试数>, error: <失败数>, summary: '<一句话 + 关键计数>' }
```

**gate（前置门控）** —— 本步开始前确认**所需输入**就绪；缺任 → 停步，不得自报完成：

```bash
for p in project/tests/auto_test project/inputs/extracted/sqt-auto-test/run-scope.json; do
  [ -e "$p" ] || { echo "gate: 输入缺失 $p"; exit 1; }
done
echo "gate: 输入就绪（2 项）"
```

**策略：resident-collect（长稳常驻采集，半停止）** —— 长稳模型（源 controller Step SOAK 流程逐字）：配置校验 → 固化前核对 → 场景固化（BLE 鉴权 + SIF 注入 + send_vehicle_status + 起心跳）→ 启动常驻采集（R1~R6 实时检测，事件落 `events-*.jsonl`）→ 首窗存活验证 → 收尾回显 run_id / PID / 监控方式。**不走 behave、不生 DEF、不进 commit**，证据落 `logs/soak/<run_id>/<imei>/`（子模块内 gitignored——管辖豁免）。

**⇨ scope 自跳**：读 `project/inputs/extracted/sqt-auto-test/run-scope.json` 的 `modes_active`；未含 `soak-run` → 本步自跳（零产物零写入，直接 `--next`）。

**⇨ 报告重入**：本轮带 `--report` → 不启动新采集：据 `docs/soak-report-template.md`（docs/soak-report-template.md）+ 证据 `events-*.jsonl` 由 AI 填充渲染报告（报告器 soak_report 未落地前的口径，旧文逐字），渲染完成本步收口。

**① 执行端探测（UD-2 归档豁免，逐字保留）**：

```
yxspec_sqt_soak_resident_collect {
  phase: 'probe',
  autoTestRoot: 'project/tests/auto_test',
  soakRunConfig: 'config/soak.yaml',
  archiveDir: 'tools/_archive_soak',
  archivedScripts: 'soak_monitor.py,soak_scenario.py,soak_bench_check.py,soak_report.py',
  configModule: 'tools.soak_config',
  checkModule: 'tools.soak_bench_check',
  scenarioModule: 'tools.soak_scenario',
  monitorModule: 'tools.soak_monitor',
  validateFlag: '--validate',
  monitorLogSuffix: '.monitor.log',
  pidSuffix: '.pid',
  soakLogs: 'project/tests/auto_test/logs/soak',
  collectWindowKey: 'run.collect_window_min',
  defaultDurationH: 72,
  waitGraceS: 30,
  timeout: 300,
  out: 'project/inputs/extracted/sqt-auto-test/soak-status.json',
  json: true,
}
```

执行端已归档（`soak_monitor.py,soak_scenario.py,soak_bench_check.py,soak_report.py` 任一缺失且 `tools/_archive_soak/` 存在）→ **rc=2 pending**：报告归档事实并暂停，等执行端重建后再续——**不得把归档脚本当活契约运行**；SOAK 运行时状态在审计中记 pending。`config/soak.yaml` 缺失 → rc=1 中止。

**② 配置校验**（rc≠0 中止——不固化不采集）：同参重调 `yxspec_sqt_soak_resident_collect`，仅改 `phase: 'validate'`（宿主工具内部调用 `configModule` 的 `--validate`；台架↔场景↔IMEI 映射合法性：台架数≠场景数 / IMEI 非法 / mcp_base 缺 → 中止）。

**③ 固化前核对**（只读，非阻断）：同参重调 `yxspec_sqt_soak_resident_collect`，仅改 `phase: 'check'`（宿主工具内部调用 `checkModule`）——输出场景符合性 / SOC 一致性 / 硬编码位 GAP 差距表；非阻断（rc≠0 仅 WARNING 继续）。

**④ 场景固化**（`noFix: true` / `smoke: true` → 跳过本段）：同参重调 `yxspec_sqt_soak_resident_collect`，改 `phase: 'fix'` 并按需加 `bench: '<A,B>'`（宿主工具内部调用 `scenarioModule`）——BLE 鉴权 + SIF 注入 SOC + send_vehicle_status + 起心跳，三台架就位。某台架 FAIL（BLE 鉴权失败等）→ WARNING：其余台架照常，FAIL 台架采集时由 COLLECT_API / R6 体现。

**⑤ 启动常驻采集**：同参重调 `yxspec_sqt_soak_resident_collect`，改 `phase: 'monitor'`，并按需设 `durationH: '<N>'`、`bench: '<A,B>'`、`smoke: true`——

- **冒烟**（`smoke: true`）：前台跑一个采集窗口即退出（验证链路，不固化不常驻）；
- **常驻**：`Popen(start_new_session=True)`（nohup 语义）后台跑 R1~R6 + 定期重固化，stdout/stderr 重定向 `logs/soak/soak-<RUN_TS>.monitor.log`，PID 写 `soak-<RUN_TS>.pid`；`durationH` 覆盖 `config/soak.yaml` 的 `run.duration_h`（缺省 `72`）。

**⑥ 首窗存活验证（半停止完成判据）**：同参重调 `yxspec_sqt_soak_resident_collect`，仅改 `phase: 'alive'` → 等一个采集窗口（`run.collect_window_min` 行式提取，勿 import yaml）+ `30`s → `kill -0 <PID>` 判活——活 → **半停止收尾**（rc=0 + WARNING「启动 ≠ 完成」）；死 → rc=1 打印 monitor.log 尾部供排查。（`waitGraceS` = 本策略操作默认，源未给具体秒数。）

**⑦ 半停止收尾（主 agent 必须回显给用户）**：

- **run_id / 证据目录**：`logs/soak/soak-<RUN_TS>/`（run_id 由 soak_monitor 实际生成；`grep '\[start\]' <monitor.log>` 取真实 run_id）
- **进程 PID**：`logs/soak/soak-<RUN_TS>.pid`（常驻模式）
- **实时监控**：`tail -f logs/soak/soak-<RUN_TS>.monitor.log`
- **每日巡检**：`behave features/soak/soak_health.feature --tags=soak_daily --no-capture`（幂等重入续接）
- **优雅停止**：`kill $(cat logs/soak/soak-<RUN_TS>.pid)`（**勿 kill -9**，否则游标可能丢本窗）
- **看报告**：本命令 `--soak --report` 重入，或据 `docs/soak-report-template.md` + `events-*.jsonl` 填充

**⑧ 台账**：模式（smoke/resident/report）/run_ts/PID/存活判定/窗口分钟抄进 step 指标台账；`--summary` 一句话结论后 `--next`（本命令 DONE——长稳证据后续经 `--report` 重入或每日巡检续接）。

**post（后置门控）** —— 本步完成后确认**产出物**落盘；缺任 → 停步重做，不得自报完成：

```bash
for p in project/inputs/extracted/sqt-auto-test/soak-status.json; do
  [ -e "$p" ] || { echo "post: 产物缺失 $p"; exit 1; }
done
echo "post: 产物就绪（1 项）"
```

**step 快照（全局回溯点）** —— post 通过后把**本步产物**单独提交并打快照 tag（幂等/非仓不停步；回溯用法见总纲 §步协议）：

```
yxspec_snapshot_checkpoint { traceRoot: 'project/traceability', stage: 'sqt-auto-test', node: 'soak-run', outputs: ['project/inputs/extracted/sqt-auto-test/soak-status.json'], repo: '', tag: true, tagPrefix: 'yxspec' }
```

**失败埋点（on-failure 协议）** —— 本步**任何失败先记 fault 再停步**（不记就停 = 丢现场；severity/字段纪律与可选参数见总纲 §步协议）：

```
yxspec_fault_record { traceRoot: 'project/traceability', stage: 'sqt-auto-test', node: 'soak-run', phase: '<gate|execute|post|dispatch|other>', category: '<gate_missing_input|exec_error|post_missing_output|contract_mismatch|env_dep|prose_ambiguity|other>', rc: <失败命令退出码，机械抄>, repro: '<可重放的失败命令行，机械抄>', evidence: '<错误输出头几行/缺失路径，机械抄>' }
```

> 本步收尾（台账/快照/埋点）按总纲「## 步协议」执行，收尾命令在同一轮响应中一并提交；未按协议收尾 = 本步未完成。
