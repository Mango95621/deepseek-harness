
> **本步原则**：本轮 --mode（all/sync-api/sync-tc/gen-steps/sync-capability/release-freeze）是用户显式请求，主 agent 只透传不翻译：all = sync-api→sync-capability→sync-tc→gen-steps 顺序链，单 mode = 仅激活该步。Gate 全部沉 run.py rc 语义（0 全过 / 2 带警告过 / 1 硬阻塞）：Gate 1 缺 auto_test 工程或缺 gen_code 脚本 = 硬阻塞禁替代实现；Gate 3 verdict ∉ {approved, conditional} = 硬阻塞（--fd 增量 / --dry / --check-drift 豁免，豁免组合在 config）；Gate 5 tag 不存在 = 提示用户先打 tag 后停步，禁止代打。范围外步（modes_active 未含）自跳零产物，不空跑。

## 会话台账（Step级）

**step 指标台账** —— post 通过后**必须**追加一行（append-only；停步也照记；字段纪律与可选参数见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/ledger-step.py --trace-root project/traceability --stage sqt-script-gen --node gate-check \
  --action "<策略标识，<capability>/<impl>>" \
  --in <输入规模> --out <产出规模> --skipped <跳过数> --retry <重试数> --error <失败数> \
  --summary "<一句话 + 关键计数>"
```

**gate（前置门控）** —— 本步开始前确认**所需输入**就绪；缺任 → 停步，不得自报完成：

```bash
for p in project/tests/auto_test project/specs/sqt-tc project/specs/sqt-tp; do
  [ -e "$p" ] || { echo "gate: 输入缺失 $p"; exit 1; }
done
echo "gate: 输入就绪（3 项）"
```

**策略：mode-gate（Gate 1~5 判定 + mode scope 归一）** —— 门禁与激活范围是同一动作两半（共享一次扫描），判定留痕 + `modes_active` 清单是本步唯一落盘产物。幂等：`project/inputs/extracted/sqt-script-gen/gate-status.json` 已存在且 rc≠1 且本轮参数未变时本步自跳；上游用例/能力文档更新后删除重跑。

**入参就绪自判**：主 agent 先把本轮用户调用参数归一成 `--arg` 键值对（键名 = `mode` 等 config 登记，值原样透传不翻译）；`mode` 缺失 → 停步要求用户给 `--mode`（必填，无默认）。

**① Gate 1~5 机械判定**（rc=1 硬阻塞 → 停步上报，不得 `--next`）：

```bash
python3 project/traceability/mounts/scripts/gate.py \
  --auto-test-root project/tests/auto_test --tc-dir project/specs/sqt-tc \
  --tp-dir project/specs/sqt-tp --cap-api-doc project/specs/sqt-tp/peripheral_skill_capability_api.md \
  --gen-code-dir project/tests/auto_test/gen_code \
  --required-scripts "sync_tc.py,sync_api.py,gen_code_engine.py,gen_code_server.py,session_manager.py,extract_catalogue.py,render_step_capability.py,api_endpoint_lint.py" \
  --tc-globs "func,if,nfr" --review-glob "project/specs/sqt-tc/review-sqt_case_design-*.md" \
  --verdict-ok "approved,conditional" --exempt-when "fd,dry,check_drift" \
  --arg mode=<all|sync-api|sync-capability|sync-tc|gen-steps|release-freeze> \
  [--arg <键>=<值> 对本轮其余入参逐个传，如 --arg dry=1 / --arg fd=ALM,BLE / --arg tag=v1.2] \
  --out project/inputs/extracted/sqt-script-gen/gate-status.json --json
```

rc 语义：

| rc | 语义 | 处置 |
|---|---|---|
| 0 | 本轮 mode 相关 gate 全过 | 继续 ③ |
| 2 | 带 WARNING 过（如 review 报告缺失但本轮属豁免路径） | 记录警告继续；警告文本随步携带不得静默 |
| 1 | 硬阻塞（Gate 1 缺工程/脚本 / Gate 3 verdict 不过且不豁免 / Gate 5 tag 不存在） | 停步上报 issues；Gate 5 阻塞文案 = 提示用户先 commit + 打 tag（**不代打**） |

同层冲突无法机械消解时停步上报 `NEEDS_CONTEXT`（不猜、不合成成功）；裁决权归 run.py 的 rc / stdout 与业务脚本返回码（adjudication 层）。

五项 gate（旧 Gate 1~5 逐字口径）：

- **Gate 1 auto_test 工程**：`project/tests/auto_test` 是独立 git 子模块目录且含 `.git`；`project/tests/auto_test/gen_code` 下 `sync_tc.py,sync_api.py,gen_code_engine.py,gen_code_server.py,session_manager.py,extract_catalogue.py,render_step_capability.py,api_endpoint_lint.py` 逐个存在。任一缺失 → rc=1：「脚本缺失 → 报错停止，禁止替代实现」。
- **Gate 2 SQT-TC 存在**（仅 mode 含 sync-tc）：`project/specs/sqt-tc` 下 `func,if,nfr` 三分目录各有 `sqt-tc-*.md` 命中；全空 → rc=1。（三分法口径权威 = `project/traceability/mounts/references/cross/sqt-strategy/steps/tp-render/strategies/render/chapter-compose/references/rules/sqt-constants.md` §0.1，本策略只引节号不内联取值。）
- **Gate 3 review verdict 硬门**（仅 mode 含 sync-tc 且非豁免路径）：`project/specs/sqt-tc/review-sqt_case_design-*.md` 命中最新 `review-sqt_case_design-*.md`，其 verdict ∈ {`approved,conditional`}；不过 → rc=1（上游审查未通过不得执行依赖它的子流程）。`--fd` 增量 / `--dry` / `--check-drift`（`fd,dry,check_drift`）任一命中 → 豁免放行并记 warning。
- **Gate 4 能力文档存在**（仅 mode 含 sync-api）：`project/specs/sqt-tp/peripheral_skill_capability_api.md` 存在且非空；缺失 → rc=1。
- **Gate 5 git tag 存在**（仅 mode=release-freeze）：`--arg tag=<tag>` 已给且 `git tag` 在 auto_test 子模块内 exact 命中；缺失 → rc=1，文案提示用户先打 tag，**Claude 不代打 tag**（tag 是用户对"已测完"的签字）。

**② mode scope 归一**（run.py 同轮完成）：把本轮 mode 翻译成激活步清单写入留痕 JSON 的 `modes_active`——`all` → `[sync-api, sync-capability, sync-tc, gen-steps]`（旧文顺序链逐字）；单 mode → `[该 mode]`；`release-freeze` 恒独立激活（不进 all 链）。模式专属参数（fd/dry/wipe/check_drift/domain/feature/tag/from_run/strict）原样登记进 `run_parameters`，供后续各步透传与 scope 自跳。

**③ 复述结论**：向用户复述 `--json` stats——五项 gate 逐项结论（WARNING 要显式说）、`modes_active` 激活清单、透传参数表。rc=1 按上表停步；范围外步由各步首判 `modes_active` 自跳（零产物零写入）。

> 门禁纪律：五项判定全部沉在 run.py rc 语义里，判定留痕落 `project/inputs/extracted/sqt-script-gen/gate-status.json`，post 门控可检；本轮范围外步不空跑是节点幂等纪律，不立独立判定步。

**门控与配置纪律**（旧「内联执行宪法 · orchestrator-gate」逐条落位）：

- **每阶段执行前必须完成对应门控，禁止跳过门控**；上游审查未通过不得执行依赖它的子流程（Gate 3 即此门）。上游产物变更后，下游产物标记 stale——本命令各步按「上游更新 → 删产物重跑」幂等重建（各步 strategy.md 幂等行）。
- **SPEC_ID 唯一来源**：涉及 spec_id 命名时只 Read `project/config/yxspec.json` 提取，**禁止从文件名 glob 推断、禁止硬编码**真值（正文示例除外）。本命令五个子流程的产物命名均不含 spec_id，故该件仅作纪律与留痕口径；配置缺失 → 停步要求补产品基线件，禁止以 glob 猜测顶替。
- **stage 命名边界**：涉及 `review-<stage>-*.md` 类文件名时 stage token 一律用下划线（如 `project/specs/sqt-tc/review-sqt_case_design-*.md` 的 `review-sqt_case_design`），禁止改连字符；stage token ≠ 目录名。
- **跨平台临时目录**：临时文件一律用 auto_test 子模块内 `_temp/` 或 `project/traceability/`，禁止 `/tmp/*`（命令级 principle 同款纪律）。
- **SQT 全链常量**：§0.x 引用一律定位 `project/traceability/mounts/references/cross/sqt-strategy/steps/tp-render/strategies/render/chapter-compose/references/rules/sqt-constants.md`（存在 `_sqt-constants.md` 项目覆盖件时优先），禁止在本策略内联重述常量取值或另立第二份权威。

**post（后置门控）** —— 本步完成后确认**产出物**落盘；缺任 → 停步重做，不得自报完成：

```bash
for p in project/inputs/extracted/sqt-script-gen/gate-status.json; do
  [ -e "$p" ] || { echo "post: 产物缺失 $p"; exit 1; }
done
echo "post: 产物就绪（1 项）"
```

**step 快照（全局回溯点）** —— post 通过后把**本步产物**单独提交并打快照 tag（幂等/非仓不停步；回溯用法见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/snapshot-git-checkpoint.py --trace-root project/traceability --stage sqt-script-gen \
  --node gate-check --outputs "project/inputs/extracted/sqt-script-gen/gate-status.json" --repo "" \
  --tag True --tag-prefix "yxspec"
```

**失败埋点（on-failure 协议）** —— 本步**任何失败先记 fault 再停步**（不记就停 = 丢现场；severity/字段纪律与可选参数见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/fault-capture.py record --trace-root project/traceability --stage sqt-script-gen \
  --node gate-check --phase <gate|execute|post|dispatch|other> \
  --category <gate_missing_input|exec_error|post_missing_output|contract_mismatch|env_dep|prose_ambiguity|other> \
  --rc <失败命令退出码，机械抄> --repro "<可重放的失败命令行，机械抄>" \
  --evidence "<错误输出头几行/缺失路径，机械抄>"
```

> 本步收尾（台账/快照/埋点）按总纲「## 步协议」执行，收尾命令在同一轮响应中一并提交；未按协议收尾 = 本步未完成。
