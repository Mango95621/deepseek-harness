
> **本步原则**：并行 = 滑动窗口 work-stealing（设计约束 10 逐字）：并发度锁在台架数（M 台架 = M worker），一台架同时只 1 个 behave 进程——同 DUT 并行会 power-cycle/MQTT 报文交错/状态污染；扩容 = 往 servers.yaml 加一段 server，worker 数自动 = 台架数。**需宿主 Workflow 工具，不可用时停步提示**（声明依赖不搬实现——Workflow 原语由宿主提供，sliding_window.workflow.js 在业务仓 tools/ 内按 config 声明调用）。DEF-ID 由 build_def_context.allocate_def_seq 在 fcntl 锁内并发安全实时分配（连续号、无 renumber、无 dry-run 预估；alloc 只读 max_seq 参考）。--tag=<域 key> 等价 --domains=<域 key>；若 --tag 非 servers.yaml 域 key（mqtt_full/smoke）→ 中止提示改用 --domains 或退回单进程。runner-error/agent-error 域不进 DEF：该域 run_test.sh 异常或 agent 未完成（MCP 不可达/profile 错/设备掉线）→ summary 红字标出供人工排查，worker 继续抢队列不影响其它域——禁止为异常域合成成功。每域 run_id = <batch>_<domain> 复用单进程 logs/<run_id>/ 结构（environment.py/defect-report 零侵入）。

## 会话台账（Step级）

**step 指标台账** —— post 通过后**必须**追加一行（append-only；停步也照记；字段纪律与可选参数见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/ledger-step.py --trace-root project/traceability --stage sqt-auto-test --node parallel-run \
  --action "<策略标识，<capability>/<impl>>" \
  --in <输入规模> --out <产出规模> --skipped <跳过数> --retry <重试数> --error <失败数> \
  --summary "<一句话 + 关键计数>"
```

**gate（前置门控）** —— 本步开始前确认**所需输入**就绪；缺任 → 停步，不得自报完成：

```bash
for p in project/tests/auto_test; do
  [ -e "$p" ] || { echo "gate: 输入缺失 $p"; exit 1; }
done
echo "gate: 输入就绪（1 项）"
```

**策略：sliding-window（滑动窗口 work-stealing 编排与聚合）** —— 编排主体是宿主 Workflow 工具 + 业务仓 `tools/sliding_window.workflow.js`（每域一个 agent：跑测试+生 DEF，失败域 AI 增强+verify）。幂等：同 batch_id 的 summary 已落盘且 results 未变时本步自跳；异常域（*-error）重跑 = 新 batch 重派（不续写旧 batch）。

**⇨ scope 自跳**：读 `project/inputs/extracted/sqt-auto-test/run-scope.json` 的 `modes_active`；未含 `parallel-run` → 本步自跳（零产物零写入，直接 `--next`）。

> **`project/tests/defect-reports` 是声明式 io 引用（`check: false`）**：各域 DEF 批次目录由**下游命令 `/yxspec-defect-report`**（逐域按 `<run_id>` 消费）产出，本步**不判它存在**——缺失不停步；本步只登记各域落点与 summary，不在本步生成报告。

**① alloc 预估**（只读不连设备；rc≠0 停步）：

```bash
python3 project/traceability/mounts/scripts/parallel-sliding-window.py --phase alloc \
  --auto-test-root project/tests/auto_test --alloc-module tools.alloc_def_seqplan \
  --alloc-args-servers --servers --alloc-args-domains --domains \
  --alloc-servers "<本轮 --arg servers 值，未给传空>" --alloc-domains "<本轮 --arg domains 值，未给传空>" \
  --alloc-out project/traceability/sqt-auto-test/sqt-servers.json --servers-yaml project/tests/auto_test/tools/servers.yaml \
  --summary-path "project/tests/auto_test/logs/<BATCH_ID>/parallel-summary.md" --tag "<本轮 --arg tag，未给传空>" \
  --timeout 300 --out project/inputs/extracted/sqt-auto-test/parallel-status.json --json
```

runner 内部：先校验 `project/tests/auto_test/tools/servers.yaml` 存在（缺失中止提示先写注册表）；`--tag` 域 key 校验（非 servers.yaml 域 key 或 mqtt_full/smoke → 中止：并行按域 work-stealing，提示改用 `--domains` 或退回单进程）；再执行 `python3 -m tools.alloc_def_seqplan`（cwd=auto_test 子模块，可选透传 `--servers` / `--domains` 子集）——**源契约 = 脚本把 JSON 打到 stdout**（`{max_seq, servers[{name,device_profile,env}], domains[], domain_durations}`；重域优先排序依据 = 从 `logs/*_<domain>/run.json` 取最近 3 轮 duration 中位数，无历史域缺省→尾部兜底），runner 解析 stdout 后落 `project/traceability/sqt-auto-test/sqt-servers.json`（运行态三分区 `project/traceability/<stage>/`）作交接件（不假设业务脚本的写盘路径——跨包无契约；`alloc_out` 上已有文件则作为兼容口径）。**DEF-ID 无需预估**：由 build_def_context 在 fcntl 锁内并发安全实时分配（方案 C，连续号、无 renumber；alloc 只读 max_seq 参考）。主 agent 读该 JSON 取 servers/domains/domain_durations。

**② 调宿主 Workflow 滑动窗口（声明依赖不搬；工具不可用时停步提示）**：主 agent 生成 `batch_id`（时间戳；每域 run_id = `<batch>_<domain>`），然后调宿主 `Workflow` 工具——**宿主未提供 Workflow 工具 → 停步提示**（本命令声明依赖不搬实现）：

```text
Workflow({
  scriptPath: "tools/sliding_window.workflow.js",
  args: { batch: <BATCH_ID>,
          servers: <alloc.servers>,              # [{name, device_profile, env}]
          domains: <alloc.domains>,              # [key,...]（--tag=<域 key> 等价 --domains）
          domain_durations: <alloc.domain_durations>,   # 重域优先排序（v2）
          released: <released 或 undefined> }    # 透传 run_test.sh --released
})
# 预览（不起 agent）：args 加 dry_run=true，秒回打印队列顺序 + M worker 绑定
```

滑动窗口模型（设计约束 10 逐字）：M 台架 = M 个常驻 worker 从共享域队列 `shift()` 抢活，全程 M 路并发不空转；**并发度锁在台架数**（同 DUT 并行会 power-cycle/报文交错/状态污染）；**严禁对同一 run_id 二次派发**（.domain.lock flock 幂等）。

**③ results 聚合 + summary + 提交**（Workflow 完成 return `{batch, results[]}` 后）：

1. 把 `results[]` 写入临时 JSON，然后：

```bash
python3 project/traceability/mounts/scripts/parallel-sliding-window.py --phase record \
  --auto-test-root project/tests/auto_test --servers-yaml project/tests/auto_test/tools/servers.yaml \
  --summary-path "project/tests/auto_test/logs/<BATCH_ID>/parallel-summary.md" --results-file <results.json> --batch <BATCH_ID> \
  --timeout 300 --out project/inputs/extracted/sqt-auto-test/parallel-status.json --json
```

runner 按 status 五态（`ok`/`no-defects`/`runner-error`/`def-error`/`agent-error`）机判计数并渲染 `logs/<BATCH_ID>/parallel-summary.md`（每域一行 + 总计 + 异常域红字 + DEF 清单；**子模块内 gitignored——管辖豁免**）。

2. 提交（`--no-commit` 跳过只记台账）：`git add project/tests/defect-reports/ logs/<BATCH_ID>/parallel-summary.md`（defect-reports/ 主仓跟踪；auto_test 子模块 logs/ 在 .gitignore）→ `git commit -m "Added:parallel:<live|released:TAG> 自动化测试 <pass>/<total> + <fail> 缺陷报告 (<M>台架滑动窗口 <BATCH_ID>)"`。

**④ 异常域处置**：`runner-error`（无 run.json：MCP 不可达/profile 错/设备掉线）/ `def-error` / `agent-error` 域不进 DEF——summary 红字标出供人工排查（含手动补救提示：对异常域单独跑**下游命令** `/yxspec-defect-report --run-id=<batch>_<domain> --batch`，`--batch`/`--env`/`--version` 为源 no-op 兼容参数），worker 继续抢队列不影响其它域；**禁止为异常域合成成功**。

**⑤ 台账 + 收尾**：域数/台架数/pass/fail/异常域计数/summary 路径/提交哈希抄进 step 指标台账；`--summary` 一句话结论后 `--next`（soak-run 非本轮模式自跳收口；汇总块复用 commit-run 收尾模板，跑测模式标 `parallel:<live|released:TAG>`）。

**post（后置门控）** —— 本步完成后确认**产出物**落盘；缺任 → 停步重做，不得自报完成：

```bash
for p in project/inputs/extracted/sqt-auto-test/parallel-status.json; do
  [ -e "$p" ] || { echo "post: 产物缺失 $p"; exit 1; }
done
echo "post: 产物就绪（1 项）"
```

**step 快照（全局回溯点）** —— post 通过后把**本步产物**单独提交并打快照 tag（幂等/非仓不停步；回溯用法见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/snapshot-git-checkpoint.py --trace-root project/traceability --stage sqt-auto-test \
  --node parallel-run --outputs "project/inputs/extracted/sqt-auto-test/parallel-status.json" --repo "" \
  --tag True --tag-prefix "yxspec"
```

**失败埋点（on-failure 协议）** —— 本步**任何失败先记 fault 再停步**（不记就停 = 丢现场；severity/字段纪律与可选参数见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/fault-capture.py record --trace-root project/traceability --stage sqt-auto-test \
  --node parallel-run --phase <gate|execute|post|dispatch|other> \
  --category <gate_missing_input|exec_error|post_missing_output|contract_mismatch|env_dep|prose_ambiguity|other> \
  --rc <失败命令退出码，机械抄> --repro "<可重放的失败命令行，机械抄>" \
  --evidence "<错误输出头几行/缺失路径，机械抄>"
```

> 本步收尾（台账/快照/埋点）按总纲「## 步协议」执行，收尾命令在同一轮响应中一并提交；未按协议收尾 = 本步未完成。
