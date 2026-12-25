
> **本步原则**：交互确认停步语义（半停止）：差异清单落盘 `sync_api_diff.json` 即停等用户确认，未经确认禁止补写任何文件、禁止提交。补写目标仅限两个文件的两个字典区段（mcp_client.py 的 MCP_PORT、gen_code_engine.py 的 SERVICE_MAP/API_PATH_MAP）；`# hand-fixed` 段未触碰；补写后 ast.parse 必须通过才可提交。sync-api 完成后 flow 边序自动 chain sync-capability（独立提交，便于审计），禁止跳过。三表比对/差异检出全部走业务脚本 gen_code.sync_api（禁止 AI 肉眼比对替代）；脚本缺失或 rc≠0 → 报错停止，沿脚本 stdout/stderr 显式报告不合成成功。

## 会话台账（Step级）

**step 指标台账** —— post 通过后**必须**追加一行（append-only；停步也照记；字段纪律与可选参数见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/ledger-step.py --trace-root project/traceability --stage sqt-script-gen --node sync-api \
  --action "<策略标识，<capability>/<impl>>" \
  --in <输入规模> --out <产出规模> --skipped <跳过数> --retry <重试数> --error <失败数> \
  --summary "<一句话 + 关键计数>"
```

**gate（前置门控）** —— 本步开始前确认**所需输入**就绪；缺任 → 停步，不得自报完成：

```bash
for p in project/specs/sqt-tp/peripheral_skill_capability_api.md project/tests/auto_test; do
  [ -e "$p" ] || { echo "gate: 输入缺失 $p"; exit 1; }
done
echo "gate: 输入就绪（2 项）"
```

**策略：endpoint-diff（MCP 能力文档变更同步）** —— 触发：能力文档新增/变更了服务或接口。比对半是确定性脚本（禁止 AI 肉眼比对替代），补写半是 LLM 按差异清单受控编辑。幂等：无变更 + `--check` rc=0 时本步自跳（记录零差异）。

**⇨ scope 自跳**：读 `project/inputs/extracted/sqt-script-gen/gate-status.json` 的 `modes_active`；未含 `sync-api` → 本步自跳（零产物零写入，直接 `--next`）。

**① Read 能力文档提取服务总览**（LLM 半）：Read `project/specs/sqt-tp/peripheral_skill_capability_api.md`，提取服务名、端口、REST 根路径清单——只读不改（SQT-TP 原文件禁修改）。

**② 三表机器比对**（确定性半，业务脚本执行）：

```bash
python3 project/traceability/mounts/scripts/diff_run.py --mode diff \
  --auto-test-root project/tests/auto_test --module gen_code.sync_api \
  --check-args="--check" --timeout 120 \
  --cap-api-doc project/specs/sqt-tp/peripheral_skill_capability_api.md \
  --mcp-client project/tests/auto_test/features/steps/mcp_client.py --gen-code-engine project/tests/auto_test/gen_code/gen_code_engine.py \
  --out project/inputs/extracted/sqt-script-gen/sync_api_diff.json --json
```

run.py 内部：先 `python3 -m gen_code.sync_api --check`（cwd=auto_test 子模块）判 rc（CI 模式：不一致 exit 1），再跑全量比对，捕获 stdout/stderr 与三类差异（**API_PATH_MAP 幽灵条目**——映射目标不在文档，须清理或补文档否则生成期被 `EndpointNotInCapabilityError` 拒绝；**文档覆盖缺口**——文档有但未映射，按需登记 `tool_name→action`；**SERVICE_MAP ↔ MCP_PORT 端口一致性**）落 `project/inputs/extracted/sqt-script-gen/sync_api_diff.json`，并同时登记两个补写目标文件的 `# hand-fixed` 段指纹基线（补写前，供 ⑤ 对账）。业务脚本缺失或 rc≠0 → 沿脚本 stdout/stderr 显式报告并停步，**不合成成功、禁止替代实现**。

**③ 停等用户确认（交互确认停步语义）** —— 差异清单已落盘 `project/inputs/extracted/sqt-script-gen/sync_api_diff.json`，此刻**停步等待用户**：复述三类差异计数与条目，请用户确认补写方案。**未经用户确认禁止进入 ④**（不补写、不提交、不 `--next`）；用户拒绝变更 → 把差异清单留档后本步按"零补写"完成（提交段跳过）。

**④ 确认后 LLM 补写**（受控编辑，仅两个文件）：

| 文件 | 补写区段 | 依据 |
|---|---|---|
| `project/tests/auto_test/features/steps/mcp_client.py` | `MCP_PORT` 字典 | 差异清单端口一致性项（新服务端口） |
| `project/tests/auto_test/gen_code/gen_code_engine.py` | `SERVICE_MAP` / `API_PATH_MAP` | 差异清单覆盖缺口项（`tool_name→action` 登记） |

补写纪律：只动上述字典区段；`# hand-fixed` 段未触碰（发现重叠 → 停步警告由人工决定）；禁止重排既有条目顺序（降低 diff 噪声）。

**⑤ ast.parse 自检**（确定性裁决，rc≠0 停步修正）：

```bash
python3 project/traceability/mounts/scripts/diff_run.py --mode verify \
  --mcp-client project/tests/auto_test/features/steps/mcp_client.py --gen-code-engine project/tests/auto_test/gen_code/gen_code_engine.py \
  --out project/inputs/extracted/sqt-script-gen/sync_api_diff.json --json
```

run.py 逐文件 `import ast; ast.parse(...)` 并把 `# hand-fixed` 段指纹与 ② 登记的基线对账（段 = 标记行 + 其后缩进更深的连续行，逐段 sha256），结果并入留痕 JSON（`verify` 段）。**段发生变化 → rc=1 停步**：跳过覆盖并告警，由人工决定（禁止带病提交）。

**⑥ 子模块内独立提交**（⑤ rc=0 后）：在 auto_test 子模块内 `git add` 补写的两个文件 + `git commit -m "Fixed: <差异摘要（服务/端口/条目计数，取自留痕 JSON）>"`；**不 bump 主仓指针**（平时不动主仓 .gitmodules 指针）。用户拒绝变更或零差异 → 跳过提交只记台账。

**⑦ 台账**：差异三类计数 / 补写字典条目数 / ast 自检 rc / 提交哈希（或"未提交"）抄进 step 指标台账；`--summary` 写一句话结论。完成后 `--next` → flow 边序自动 chain sync-capability（独立提交便于审计，禁止跳过）。

> 追溯语义：`fc{NN}_{name}` 是 SQTG 任务追溯用的模块编号，不是 FD 短码——两者的格式与独立概念权威见 `project/traceability/mounts/references/cross/sqt-strategy/steps/tp-render/strategies/render/chapter-compose/references/rules/sqt-constants.md` §0.8 / §0.3（该件为 SQT 全链常量单源，存在 `_sqt-constants.md` 项目覆盖件时优先；本命令只引节号，不内联重述取值，也不另立第二份权威）。

**post（后置门控）** —— 本步完成后确认**产出物**落盘；缺任 → 停步重做，不得自报完成：

```bash
for p in project/inputs/extracted/sqt-script-gen/sync_api_diff.json; do
  [ -e "$p" ] || { echo "post: 产物缺失 $p"; exit 1; }
done
echo "post: 产物就绪（1 项）"
```

**step 快照（全局回溯点）** —— post 通过后把**本步产物**单独提交并打快照 tag（幂等/非仓不停步；回溯用法见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/snapshot-git-checkpoint.py --trace-root project/traceability --stage sqt-script-gen \
  --node sync-api --outputs "project/inputs/extracted/sqt-script-gen/sync_api_diff.json" --repo "" \
  --tag True --tag-prefix "yxspec"
```

**失败埋点（on-failure 协议）** —— 本步**任何失败先记 fault 再停步**（不记就停 = 丢现场；severity/字段纪律与可选参数见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/fault-capture.py record --trace-root project/traceability --stage sqt-script-gen \
  --node sync-api --phase <gate|execute|post|dispatch|other> \
  --category <gate_missing_input|exec_error|post_missing_output|contract_mismatch|env_dep|prose_ambiguity|other> \
  --rc <失败命令退出码，机械抄> --repro "<可重放的失败命令行，机械抄>" \
  --evidence "<错误输出头几行/缺失路径，机械抄>"
```

> 本步收尾（台账/快照/埋点）按总纲「## 步协议」执行，收尾命令在同一轮响应中一并提交；未按协议收尾 = 本步未完成。
