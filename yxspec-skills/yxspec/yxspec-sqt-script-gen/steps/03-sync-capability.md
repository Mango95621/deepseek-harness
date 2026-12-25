
> **本步原则**：交互确认停步语义（半停止）：render --dry 的预览 diff 展示给用户即停等确认，未经确认禁止真实写入。step_catalogue.yaml 是自动生成物禁止手编辑；step_capability.md 以 AUTOGEN:START/END 隔离——区段内完全由 render 控制，区段外（前言/缺能力清单/写 TC 模板）手维内容不触碰；执行顺序固定 extract 先于 render（顺序错 = 拿旧 catalogue 渲染）。sync-api 完成后本步被自动 chain（真相源防漂移）；提取/渲染全部走业务脚本，禁止替代实现。

## 会话台账（Step级）

**step 指标台账** —— post 通过后**必须**追加一行（append-only；停步也照记；字段纪律与可选参数见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/ledger-step.py --trace-root project/traceability --stage sqt-script-gen --node sync-capability \
  --action "<策略标识，<capability>/<impl>>" \
  --in <输入规模> --out <产出规模> --skipped <跳过数> --retry <重试数> --error <失败数> \
  --summary "<一句话 + 关键计数>"
```

**gate（前置门控）** —— 本步开始前确认**所需输入**就绪；缺任 → 停步，不得自报完成：

```bash
for p in project/tests/auto_test/features/steps project/specs/sqt-tp/step_capability.md; do
  [ -e "$p" ] || { echo "gate: 输入缺失 $p"; exit 1; }
done
echo "gate: 输入就绪（2 项）"
```

**策略：catalogue-refresh（step_capability.md AUTOGEN 段同步）** —— 四个业务脚本调用链，顺序固定（extract 必须先于 render，顺序错 = 拿旧 catalogue 渲染）。幂等：`--check` rc=0（无漂移）时本步自跳（记录零漂移）。

**⇨ scope 自跳**：读 `project/inputs/extracted/sqt-script-gen/gate-status.json` 的 `modes_active`；未含 `sync-capability` → 本步自跳（零产物零写入，直接 `--next`）。

**① extract：AST 重抽 catalogue**（rc≠0 停步）：

```bash
python3 project/traceability/mounts/scripts/cap_run.py --phase extract \
  --auto-test-root project/tests/auto_test \
  --extract-module gen_code.extract_catalogue --render-module gen_code.render_step_capability \
  --out project/inputs/extracted/sqt-script-gen/sync_capability_status.json --json
```

run.py 执行 `python3 -m gen_code.extract_catalogue`（cwd=auto_test），产物 `project/tests/auto_test/gen_code/step_catalogue.yaml`（AST 抽 pattern / docstring / call_mcp / `# domain:` 注释；**自动生成，禁止手编辑**）。

**② render --dry 预览 → 停等用户确认（交互确认停步语义）**：

```bash
python3 project/traceability/mounts/scripts/cap_run.py --phase dry \
  --auto-test-root project/tests/auto_test \
  --extract-module gen_code.extract_catalogue --render-module gen_code.render_step_capability \
  --out project/inputs/extracted/sqt-script-gen/sync_capability_status.json --json
```

run.py 执行 `python3 -m gen_code.render_step_capability --dry`，stdout 预览 diff 追加进留痕 JSON。主 agent 向用户复述 diff 摘要（新增/变更 step 数、域归类变化、>50% 落"通用"告警）后**停步等待确认**——未经确认禁止 ③ 真写。

**③ 确认后 render 真写**（仅替换 AUTOGEN 区段）：

```bash
python3 project/traceability/mounts/scripts/cap_run.py --phase write \
  --auto-test-root project/tests/auto_test \
  --extract-module gen_code.extract_catalogue --render-module gen_code.render_step_capability \
  --out project/inputs/extracted/sqt-script-gen/sync_capability_status.json --json
```

用户拒绝 → 本步按"零写入"完成（留痕登记 declined，跳过 ④⑤⑥）。

**④ --check 漂移复核**（rc≠0 停步——写后仍有 drift 说明区段外被误改）：

```bash
python3 project/traceability/mounts/scripts/cap_run.py --phase check \
  --auto-test-root project/tests/auto_test \
  --extract-module gen_code.extract_catalogue --render-module gen_code.render_step_capability \
  --out project/inputs/extracted/sqt-script-gen/sync_capability_status.json --json
```

**⑤ 区段外保护对账**：`project/specs/sqt-tp/step_capability.md` 以 `<!-- AUTOGEN:START/END -->` 隔离——区段内完全由 render 控制；区段外（前言"统计：共 N 个 step，M 个域"行由 render 自动刷新 / 缺能力清单 / 写 TC 模板）手维内容零 diff（发现区段外被改 → 停步上报，本命令只经 render 触达该文件）。

**⑥ 子模块内独立提交**（④ rc=0 且确认写入后）：auto_test 子模块内 `git add` catalogue + steps 变更 + `git commit -m "Added: <刷新摘要（step 数/域数，取自留痕）>"`；**不 bump 主仓指针**。

**三个数据源职责**（处置纪律，禁止越权）：

| 文件（gen_code/ 下） | 性质 | 改动时机 |
|---|---|---|
| `step_catalogue.yaml` | **自动生成**，禁止手编辑 | step 文件变更后跑 extract |
| `step_descriptions.yaml` | 手维 sidecar（"说明"兜底） | 新 step 无 docstring 时补；推荐改函数 docstring |
| `domain_rules.yaml` | 手维归类规则 | 新增 MCP 服务/域关键词时编辑 |

**域归类决策树**（优先级，错归时按此修）：① 函数体 `# domain: <NAME>` 注释（最高）② 函数体 `call_mcp(context, "<SVC>", ...)` 首个 service → by_service 表 ③ step pattern 文本匹配 by_pattern_keyword ④ step 文件名 → by_file 表 ⑤ 终极兜底 → `通用`（自检：>50% 落"通用"判定为归类规则缺失，回头补规则而非改产物）。

**故障排查对照**（现象 → 处置）：新 step 错归"通用"域 → domain_rules 对应域加关键词或函数体加 `# domain:` 注释；`*(MCP: ...)*` 注脚丢失 → 查 call_mcp 三参数是否均为 str literal（动态拼接会丢）；"说明"未渲染 → 函数加 docstring 或 sidecar 补一条；Marker 丢失报错 → 在前言后、缺能力清单前补回 AUTOGEN START/END 两行。

**⑦ 台账**：extract/dry/write/check 四段 rc 与 step/域计数抄进 step 指标台账；完成后 `--next`。

**post（后置门控）** —— 本步完成后确认**产出物**落盘；缺任 → 停步重做，不得自报完成：

```bash
for p in project/inputs/extracted/sqt-script-gen/sync_capability_status.json; do
  [ -e "$p" ] || { echo "post: 产物缺失 $p"; exit 1; }
done
echo "post: 产物就绪（1 项）"
```

**step 快照（全局回溯点）** —— post 通过后把**本步产物**单独提交并打快照 tag（幂等/非仓不停步；回溯用法见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/snapshot-git-checkpoint.py --trace-root project/traceability --stage sqt-script-gen \
  --node sync-capability --outputs "project/inputs/extracted/sqt-script-gen/sync_capability_status.json" --repo "" \
  --tag True --tag-prefix "yxspec"
```

**失败埋点（on-failure 协议）** —— 本步**任何失败先记 fault 再停步**（不记就停 = 丢现场；severity/字段纪律与可选参数见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/fault-capture.py record --trace-root project/traceability --stage sqt-script-gen \
  --node sync-capability --phase <gate|execute|post|dispatch|other> \
  --category <gate_missing_input|exec_error|post_missing_output|contract_mismatch|env_dep|prose_ambiguity|other> \
  --rc <失败命令退出码，机械抄> --repro "<可重放的失败命令行，机械抄>" \
  --evidence "<错误输出头几行/缺失路径，机械抄>"
```

> 本步收尾（台账/快照/埋点）按总纲「## 步协议」执行，收尾命令在同一轮响应中一并提交；未按协议收尾 = 本步未完成。
