
> **本步原则**：设备选择是用户决策不是 AI 推断：多 profile 且 --device/--imei 均未给 → 必须 AskUserQuestion 列出可选 profile 请用户选（**禁止替用户选台架**），单 profile 才可静默采用；devices.yaml 不存在 → 回退 behave.ini userdata 并打提示。--device=NAME 在 yaml 中找不到 → 中止并列出可用 profile。本轮模式是用户显式请求，主 agent 只透传不翻译；三个选择器（--tag/--retest-tc/--released）互斥，都不给 = 默认 --released 跑最新发布快照（不再报必填）；互斥组合全部中止不猜。devices.yaml 解析用 runner 内手写行式解析（仅 stdlib，禁止 import yaml）。env 映射规则逐字保留（imei→TEST_IMEI / product_key→TEST_PRODUCT_KEY / relay_host→RELAY_HOST / mcp_base+mcp_ports.<name>→MCP_<NAME>=http://<base>:<port>）；parallel 模式同轮只判 servers.yaml 存在（缺失中止提示先写注册表）、soak 模式只判 config/soak.yaml 存在。

## 会话台账（Step级）

**step 指标台账** —— post 通过后**必须**追加一行（append-only；停步也照记；字段纪律与可选参数见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/ledger-step.py --trace-root project/traceability --stage sqt-auto-test --node device-profile \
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

**策略：yaml-lite（设备 profile 解析 + env 注入 + 模式归一）** —— 解析半是 runner 行式解析（stdlib，勿 import yaml），选择半是用户决策。幂等：`project/inputs/extracted/sqt-auto-test/run-scope.json` 已存在且 rc=0 且本轮参数未变时本步自跳；换设备/换模式/换选择器后删除重跑。

**起手读一次**：本步是本命令第一步——先 Read `project/traceability/mounts/prompts/execution-role.md`（执行角色契约：身份/权威/各步职责/错误处理/禁止事项；迁移自旧 `prompts/yxspec-sqt-auto-test.md`），此后各步按 master SKILL + 各步 SKILL 执行，不再重读。

**入参就绪自判**：主 agent 先把本轮用户调用参数归一成 `--arg` 键值对（键名 = config `mode`/`device` 等 config 登记，值原样透传不翻译）。

**① 模式互斥校验**（rc=1 硬阻塞 → 停步上报，不得 `--next`）：

- `--parallel` + `--retest-tc` → **中止**（复测是单 DUT 原子动作，不进并行）；
- `--soak` 与 `--tag/--released/--retest-tc/--parallel` 任一同给 → **中止**；
- `--parallel --tag=<非域 tag>`（mqtt_full/smoke）→ parallel-run 步对照 servers.yaml 后中止（本步只登记 `tag_as_domain` 待复核）；
- 三个选择器（`tag`/`released`/`retest_tc`）互斥，同时传 ≥2 → **中止**；全空 → 默认 released（`default_applied` 登记 + WARNING 复述，不再报必填）。

**② 设备 profile 解析**（优先级旧文逐字；rc=1 阻塞项任一 → 停步）：

```bash
python3 project/traceability/mounts/scripts/profile_yaml_lite_profile.py \
  --auto-test-root project/tests/auto_test \
  --devices-yaml project/tests/auto_test/profiles/devices.yaml --behave-ini project/tests/auto_test/behave.ini \
  --servers-yaml project/tests/auto_test/tools/servers.yaml --soak-config project/tests/auto_test/config/soak.yaml \
  --env-map "imei:TEST_IMEI,product_key:TEST_PRODUCT_KEY,relay_host:RELAY_HOST" --mcp-env-prefix MCP_ \
  --selector-keys "tag,released,retest_tc" \
  --arg mode=<single|parallel|soak> \
  [--arg <键>=<值> 对本轮其余入参逐个传，如 --arg device=hil-bench-1 / --arg tag=mqtt_full / --arg retest_tc=TC-IF-MQTT-016] \
  --out project/inputs/extracted/sqt-auto-test/run-scope.json --json
```

- **a. `--device=NAME` 给定** → 加载该 profile；yaml 中找不到 → rc=1，列出可用 profile；
- **b. 单字段覆盖**：`--imei` / `--mcp-base` / `--relay-host` 覆盖 profile 对应字段（登记 `override_fields`）；
- **c. `--device` 与 `--imei` 均未给**：单 profile → 静默采用（WARNING 复述）；**多 profile → runner 置 `needs_user_choice=1`，主 agent 必须 AskUserQuestion 列出可选 profile 请用户选，回填 `--arg device=<NAME>` 后重跑本步**（禁止替用户选台架）；devices.yaml 不存在 → 回退 `project/tests/auto_test/behave.ini` userdata 默认值 + 提示。

**③ env 映射导出**（旧文表格逐字）：`imei→TEST_IMEI`、`product_key→TEST_PRODUCT_KEY`、`relay_host→RELAY_HOST`、`mcp_base + mcp_ports.<name> → MCP_<NAME>=http://<base>:<port>`（MCP 七服务：relay/sif/asr/ble/led/tl_mqtt/health，2026-06 起统一端口 10000 按 REST 路径前缀区分）。导出表落 `project/inputs/extracted/sqt-auto-test/run-scope.json` 的 `env`——后续步经它带 env 调业务脚本；`TEST_IMEI` 三源皆空 → WARNING（设备链路将失败，请确认台架配置）。

**④ 模式归一**：`modes_active` 写入留痕 JSON——single → `[run-behave, gen-defect-reports, commit-run]`；parallel → `[parallel-run]`；soak → `[soak-run]`。`--no-defect-report` / `--no-commit` 以 WARNING 登记（对应步幂等自跳/跳提交）。parallel 模式同轮判 `project/tests/auto_test/tools/servers.yaml` 存在（缺失中止提示先写注册表）；soak 模式同轮判 `project/tests/auto_test/config/soak.yaml` 存在。

**⑤ 复述结论**：向用户复述 `--json` stats——模式、互斥校验结论（WARNING 显式说）、设备 profile 与 env 导出表（`needs_user_choice` 时先问后跑）、`modes_active` 激活清单。rc=1 按上表停步。

> 冷启动纪律：本步只判文件存在性；MCP 七服务在线/设备可达由 auto_test `features/environment.py` 自负（本命令不重复健康检查——旧设计约束 1 逐字）。

**post（后置门控）** —— 本步完成后确认**产出物**落盘；缺任 → 停步重做，不得自报完成：

```bash
for p in project/inputs/extracted/sqt-auto-test/run-scope.json; do
  [ -e "$p" ] || { echo "post: 产物缺失 $p"; exit 1; }
done
echo "post: 产物就绪（1 项）"
```

**step 快照（全局回溯点）** —— post 通过后把**本步产物**单独提交并打快照 tag（幂等/非仓不停步；回溯用法见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/snapshot-git-checkpoint.py --trace-root project/traceability --stage sqt-auto-test \
  --node device-profile --outputs "project/inputs/extracted/sqt-auto-test/run-scope.json" --repo "" \
  --tag True --tag-prefix "yxspec"
```

**失败埋点（on-failure 协议）** —— 本步**任何失败先记 fault 再停步**（不记就停 = 丢现场；severity/字段纪律与可选参数见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/fault-capture.py record --trace-root project/traceability --stage sqt-auto-test \
  --node device-profile --phase <gate|execute|post|dispatch|other> \
  --category <gate_missing_input|exec_error|post_missing_output|contract_mismatch|env_dep|prose_ambiguity|other> \
  --rc <失败命令退出码，机械抄> --repro "<可重放的失败命令行，机械抄>" \
  --evidence "<错误输出头几行/缺失路径，机械抄>"
```

> 本步收尾（台账/快照/埋点）按总纲「## 步协议」执行，收尾命令在同一轮响应中一并提交；未按协议收尾 = 本步未完成。
