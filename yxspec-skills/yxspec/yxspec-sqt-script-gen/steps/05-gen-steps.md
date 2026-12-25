
> **本步原则**：禁绕过脚本（最高优先）：缺失 step 的实现代码只能经 gen_code_server 录制 → gen_code_engine 生成，禁止 AI 替代实现 step 代码、禁止手工改写生成产物、禁止绕过 preview/confirm 直接写 features/steps/。生成期前置拦截：preview 出现 ENDPOINT-NOT-IN-CAPABILITY-DOC 警告禁止忽略直接 confirm——服务端确有该端点 → 先 sync-api 补能力文档再生成；服务端没有（幽灵）→ 改用文档合法端点或断言类改客户端判断。preview conflicts 逐项处置（同型同语义接受跳过复用 / 异型改 feature 表述 / 其余报告用户决策）。dry-run 前置（0 undefined 直接跳过）与后置（confirm 后必须 0 undefined 才算完成）都是硬门；端点合规后置 lint 0 违规是最后一道（dry-run 查不出幽灵端点）。hand-fixed 保护：目标文件 hand-fixed 函数未覆盖。

## 会话台账（Step级）

**step 指标台账** —— post 通过后**必须**追加一行（append-only；停步也照记；字段纪律与可选参数见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/ledger-step.py --trace-root project/traceability --stage sqt-script-gen --node gen-steps \
  --action "<策略标识，<capability>/<impl>>" \
  --in <输入规模> --out <产出规模> --skipped <跳过数> --retry <重试数> --error <失败数> \
  --summary "<一句话 + 关键计数>"
```

**gate（前置门控）** —— 本步开始前确认**所需输入**就绪；缺任 → 停步，不得自报完成：

```bash
for p in project/tests/auto_test/features project/tests/auto_test/features/steps; do
  [ -e "$p" ] || { echo "gate: 输入缺失 $p"; exit 1; }
done
echo "gate: 输入就绪（2 项）"
```

**策略：record-loop（缺失 step 录制生成）** —— 本步是 A/D 两类交互语义最重的一步：录制循环逐条执行，preview 结果落盘后**停等用户确认**才 confirm。幂等：dry-run 0 undefined 时本步自跳（记录零缺失）。

**⇨ scope 自跳**：读 `project/inputs/extracted/sqt-script-gen/gate-status.json` 的 `modes_active`；未含 `gen-steps` → 本步自跳（零产物零写入，直接 `--next`）。

**① 目标定位**：`--arg feature=<path,...>` 有值 → 逐个用；无值 → 从 `project/inputs/extracted/sqt-script-gen/gate-status.json` 上游 sync-tc 留痕/Tier A 队列命中的文件定位待补 feature（`project/tests/auto_test/features` 下 glob 扫描）。

**② dry-run 前置**（[D1]，0 undefined → 记录后本步自跳完成）：

```bash
python3 project/traceability/mounts/scripts/gen_run.py undefined \
  --auto-test-root project/tests/auto_test --features-dir project/tests/auto_test/features \
  --feature <目标.feature 相对 features/ 路径> --hint "Undefined step" \
  --out project/inputs/extracted/sqt-script-gen/gen_steps_status.json --json
```

**③ 起服务 + 录制会话**（服务已在 → 复用；未在 → 子模块内 `python3 -m gen_code.gen_code_server` 后台启动，等 `1.0` 秒后探 `/health`；`localhost:8020` 全走 config）：

```bash
python3 project/traceability/mounts/scripts/gen_run.py start \
  --host localhost --port 8020 \
  --health-path /health --server-module gen_code.gen_code_server \
  --auto-test-root project/tests/auto_test --boot-wait 1.0 \
  --api-start /api/gen_code/start --scenario "<feature 名称>" \
  --out project/inputs/extracted/sqt-script-gen/gen_steps_status.json --json
```

**④ 逐条录制循环**：对 ② 留痕里的每条 Undefined step，按工具名推断规则组装 MCP 调用，调 record。

**工具名推断规则**：关键词 → 工具名 → MCP 服务的完整映射**一律以 `gen_code.gen_code_engine` 的 `API_PATH_MAP` 为唯一权威**（工装服务集与端口随项目部署配置变化，本策略**不内联映射清单副本以防漂移**；旧文的历史示例表已按 2026-09-15 审计整改移除，禁止凭记忆复原）。

```bash
python3 project/traceability/mounts/scripts/gen_run.py record \
  --host localhost --port 8020 \
  --api-record /api/gen_code/record \
  --payload "<tool_name/tool_params/step_raw/scenario 的 JSON——工具名与参数取自 API_PATH_MAP 与能力文档 §8 能力索引，step_raw 取 step 原文>" \
  --out project/inputs/extracted/sqt-script-gen/gen_steps_status.json --json
```

[D2] 纪律：每条 Undefined 均已 record（计数对账）；工具名与参数取自 API_PATH_MAP 与能力文档，**禁止臆造端点与参数**。

**⑤ preview → 停等用户确认（交互确认停步语义）**：

```bash
python3 project/traceability/mounts/scripts/gen_run.py preview \
  --host localhost --port 8020 \
  --api-preview /api/gen_code/preview \
  --out project/inputs/extracted/sqt-script-gen/gen_steps_status.json --json
```

preview 返回生成代码预览 + conflicts + endpoint_violations，落盘 `project/inputs/extracted/sqt-script-gen/gen_steps_status.json` 后**停步等待用户**：

- **ENDPOINT-NOT-IN-CAPABILITY-DOC 警告（禁忽略直接 confirm）**：① 服务端确有该端点 → 停下先走 sync-api 补能力文档再回来生成；② 服务端没有（幽灵）→ 改用文档合法端点，或断言类改客户端判断。
- **conflicts 逐项处置**（`{step_raw, new_pattern, existing_pattern, existing_file, existing_step_type}`）：existing_step_type 一致 + 语义相同 → 接受跳过（复用已有 step）；existing_step_type 不同 → 修改 feature 表述；其他 → 报告用户决策。
- 未经用户确认禁止 ⑥ confirm；用户要求返工 → 清会话（`/api/gen_code/clear`）改参数重录。

**⑥ confirm 写入 + 双后置**（确认后；[D5]/[D6] 硬门，不过 = 不视为完成）：

```bash
python3 project/traceability/mounts/scripts/gen_run.py confirm \
  --host localhost --port 8020 \
  --api-confirm /api/gen_code/confirm \
  --target-file "<features/steps/<fc_name>_steps.py，confirm 体 JSON>" \
  --auto-test-root project/tests/auto_test --features-dir project/tests/auto_test/features \
  --feature <目标.feature> --hint "Undefined step" \
  --lint-module gen_code.api_endpoint_lint --lint-args="--check" \
  --out project/inputs/extracted/sqt-script-gen/gen_steps_status.json --json
```

run.py 依次：confirm 写入 → 重跑 dry-run（期望 undefined=`0`）→ `python3 -m gen_code.api_endpoint_lint --check`（期望 0 违规——dry-run 查不出幽灵端点，此 lint 以能力文档为白名单兜底）→ hand-fixed 保护计数（[D4]）→ 全部留痕。后置不过 → 停步修正，不得自报完成。

**⑦ 台账 + 收尾**：undefined 前后计数 / 录制条数 / conflicts 处置 / lint 违规数抄进 step 指标台账；子模块内独立提交（`Added:` 前缀 + 摘要取自留痕），**不 bump 主仓指针**；完成后 `--next`。

> gen_code_server API 参考（路由全在 config）：`POST /api/gen_code/start` `{"scenario"}`；`POST /api/gen_code/record` `{"tool_name","tool_params","step_raw","scenario"}`；`POST /api/gen_code/preview`（含 conflicts/endpoint_violations）；`POST /api/gen_code/confirm` `{"target_file"}`；`GET /api/gen_code/status`；`POST /api/gen_code/clear`；`GET /health`。

**post（后置门控）** —— 本步完成后确认**产出物**落盘；缺任 → 停步重做，不得自报完成：

```bash
for p in project/inputs/extracted/sqt-script-gen/gen_steps_status.json; do
  [ -e "$p" ] || { echo "post: 产物缺失 $p"; exit 1; }
done
echo "post: 产物就绪（1 项）"
```

**step 快照（全局回溯点）** —— post 通过后把**本步产物**单独提交并打快照 tag（幂等/非仓不停步；回溯用法见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/snapshot-git-checkpoint.py --trace-root project/traceability --stage sqt-script-gen \
  --node gen-steps --outputs "project/inputs/extracted/sqt-script-gen/gen_steps_status.json" --repo "" \
  --tag True --tag-prefix "yxspec"
```

**失败埋点（on-failure 协议）** —— 本步**任何失败先记 fault 再停步**（不记就停 = 丢现场；severity/字段纪律与可选参数见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/fault-capture.py record --trace-root project/traceability --stage sqt-script-gen \
  --node gen-steps --phase <gate|execute|post|dispatch|other> \
  --category <gate_missing_input|exec_error|post_missing_output|contract_mismatch|env_dep|prose_ambiguity|other> \
  --rc <失败命令退出码，机械抄> --repro "<可重放的失败命令行，机械抄>" \
  --evidence "<错误输出头几行/缺失路径，机械抄>"
```

> 本步收尾（台账/快照/埋点）按总纲「## 步协议」执行，收尾命令在同一轮响应中一并提交；未按协议收尾 = 本步未完成。
