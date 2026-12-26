
> **本步原则**：跑测全权走业务仓 run_test.sh（config 声明 run_test_cmd + cwd，不迁脚本、禁止 AI 替代实现测试逻辑）；behave 整 run 退出码非 0 也继续——失败用例正是缺陷报告（下游命令 /yxspec-defect-report）的输入，但 logs/<RUN_ID>/run.json 不存在 = 运行器异常，硬阻塞中止报错。TC-ID 归一化由 run_test.sh 按投影关系确定性执行（权威 sqt-strategy 常量 §0.7，本命令引用不另立），回归优先 --retest-tc 原子复测、禁止为单个/少数 TC 整跑 feature（设计约束 8 逐字）。post-health 是收尾不是独立步：device_asr.log 缺失/空 → WARNING 不中止（附 MCP_ASR 端点排查提示），下游命令 /yxspec-defect-report 内部已对此降级处理。设备侧门控（MCP 健康检查/设备在线确认）由 features/environment.py 自负，本步不重复。

## 会话台账（Step级）

**step 指标台账** —— post 通过后**必须**追加一行（append-only；停步也照记；字段纪律与可选参数见总纲 §步协议）：

```
yxspec_ledger_step { traceRoot: 'project/traceability', stage: 'sqt-auto-test', node: 'run-behave', action: '<策略标识，<capability>/<impl>>', inputCount: <输入规模>, outputCount: <产出规模>, skipped: <跳过数>, retry: <重试数>, error: <失败数>, summary: '<一句话 + 关键计数>' }
```

**gate（前置门控）** —— 本步开始前确认**所需输入**就绪；缺任 → 停步，不得自报完成：

```bash
for p in project/tests/auto_test project/inputs/extracted/sqt-auto-test/run-scope.json; do
  [ -e "$p" ] || { echo "gate: 输入缺失 $p"; exit 1; }
done
echo "gate: 输入就绪（2 项）"
```

**策略：selector-route（三选择器路由跑测 + run.json 校验 + post-health）** —— 跑测主体是业务仓 `./run_test.sh`（不迁，声明式调用；MCP 健康检查/设备在线确认/ASR listener 由 auto_test `features/environment.py` 自负，本步不重复——设计约束 1 逐字）。幂等：`project/inputs/extracted/sqt-auto-test/run-status.json` 的 `run_id` 对应 `run.json` 已存在且本轮参数未变时本步自跳（重跑同 RUN_ID = 复用，不重跑 behave）。

**⇨ scope 自跳**：读 `project/inputs/extracted/sqt-auto-test/run-scope.json` 的 `modes_active`；未含 `run-behave`（parallel/soak 模式）→ 本步自跳（零产物零写入，直接 `--next`）。

**① 三选择器路由**（优先级 `--retest-tc` > `--tag` > `--released`（默认）；retest 的 TC-ID 归一化由 run_test.sh 按投影关系确定性执行——权威 sqt-strategy 常量 §0.7，本命令引用不另立）：

```
yxspec_sqt_run_selector_route {
  phase: 'run',
  autoTestRoot: 'project/tests/auto_test',
  runTestCmd: './run_test.sh',
  logsRoot: 'project/tests/auto_test/logs',
  runIdGlob: '20*',
  runJsonName: 'run.json',
  asrLogName: 'device_asr.log',
  consoleLogName: 'console.log',
  runScope: 'project/inputs/extracted/sqt-auto-test/run-scope.json',
  selectorKeys: 'retest_tc,tag,released',
  mcpAsrHint: '检查 MCP_ASR 端点是否在线；查看 logs/<RUN_ID>/console.log 中 ASR start_listen WARNING 行',
  timeout: 7200,
  out: 'project/inputs/extracted/sqt-auto-test/run-status.json',
  json: true,
}
```

宿主工具内部：从 `project/inputs/extracted/sqt-auto-test/run-scope.json` 取 `env`（TEST_IMEI/MCP_*/RELAY_HOST）注入子进程环境 + 透传 device/imei/mcp-base/relay-host；cwd = `project/tests/auto_test`；发布快照模式下 run_test.sh 自行 `cd` 进 `released/<tag>/` 跑自包含冻结版、日志软链回主 `project/tests/auto_test/logs/<RUN_ID>/`，故 RUN_ID 抓取/缺陷报告/提交/汇总四步逻辑完全复用，无需区分。

**② run.json 机械校验**（判定基准，设计约束 4 逐字）：

| 结果 | 处置 |
|---|---|
| `run.json` 不存在 | **硬阻塞中止**（rc=1）：视为 run_test.sh 本身异常，不得 `--next` |
| `run.json` 存在但 behave 整 run 退出码非 0 | WARNING 继续——失败用例正是 defect-report 的输入 |
| run.json 不可解析 | 硬阻塞中止 |

`passed/failed/skipped/total` 计数机械抽取落 `project/inputs/extracted/sqt-auto-test/run-status.json`，供 gen-defect/commit 两步消费；`<选择器>`（`released:<tag>`/`released:(latest)`/`live:<tag>`/`retest:<TC>`）同步登记供提交消息用。

**③ post-run 健康检查**（旧 Step 1.5 收编为收尾段，WARNING 不中止）：

```
yxspec_sqt_run_selector_route {
  phase: 'health',
  autoTestRoot: 'project/tests/auto_test',
  runTestCmd: './run_test.sh',
  logsRoot: 'project/tests/auto_test/logs',
  runIdGlob: '20*',
  runJsonName: 'run.json',
  asrLogName: 'device_asr.log',
  consoleLogName: 'console.log',
  runScope: 'project/inputs/extracted/sqt-auto-test/run-scope.json',
  selectorKeys: 'retest_tc,tag,released',
  mcpAsrHint: '检查 MCP_ASR 端点是否在线；查看 logs/<RUN_ID>/console.log 中 ASR start_listen WARNING 行',
  timeout: 7200,
  out: 'project/inputs/extracted/sqt-auto-test/run-status.json',
  json: true,
}
```

`device_asr.log` 缺失或为空 → WARNING（rc=2）+ 排查提示；不中止流程（下游命令 `/yxspec-defect-report` 内部已对此降级处理，ASR 字段退化 TBD）。

**④ 台账**：选择器/RUN_ID/计数/asr 可用性/警告抄进 step 指标台账；`--summary` 一句话结论（如「released:(latest) 全部通过 (12/12)」）后 `--next`。

**post（后置门控）** —— 本步完成后确认**产出物**落盘；缺任 → 停步重做，不得自报完成：

```bash
for p in project/inputs/extracted/sqt-auto-test/run-status.json; do
  [ -e "$p" ] || { echo "post: 产物缺失 $p"; exit 1; }
done
echo "post: 产物就绪（1 项）"
```

**step 快照（全局回溯点）** —— post 通过后把**本步产物**单独提交并打快照 tag（幂等/非仓不停步；回溯用法见总纲 §步协议）：

```
yxspec_snapshot_checkpoint { traceRoot: 'project/traceability', stage: 'sqt-auto-test', node: 'run-behave', outputs: ['project/inputs/extracted/sqt-auto-test/run-status.json'], repo: '', tag: true, tagPrefix: 'yxspec' }
```

**失败埋点（on-failure 协议）** —— 本步**任何失败先记 fault 再停步**（不记就停 = 丢现场；severity/字段纪律与可选参数见总纲 §步协议）：

```
yxspec_fault_record { traceRoot: 'project/traceability', stage: 'sqt-auto-test', node: 'run-behave', phase: '<gate|execute|post|dispatch|other>', category: '<gate_missing_input|exec_error|post_missing_output|contract_mismatch|env_dep|prose_ambiguity|other>', rc: <失败命令退出码，机械抄>, repro: '<可重放的失败命令行，机械抄>', evidence: '<错误输出头几行/缺失路径，机械抄>' }
```

> 本步收尾（台账/快照/埋点）按总纲「## 步协议」执行，收尾命令在同一轮响应中一并提交；未按协议收尾 = 本步未完成。
