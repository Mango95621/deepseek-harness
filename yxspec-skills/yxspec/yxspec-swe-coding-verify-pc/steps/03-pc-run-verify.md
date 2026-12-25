
> **本步原则**：目录强隔离：产物只落 $BDIR/verify-pc/，严禁读写 $BDIR/verify/。G1 启动组仅验证 new/evolve 模块（g1_keywords.txt 派生，其它模块报告标 n_a）。遇到问题先修、修完再报——失败不生成报告，进 fix-loop；崩溃/失配根因分类按 root cause 类型（非文件位置，规则见本步 proc-watch 策略 references/rules/）。gdb 不可用或非可调试目标则跳过崩溃定位：不重跑、不阻塞。stable 仅表示被动空跑未观测硬故障，不等于不会崩。外部能力缺件（ISS-032）：本步**实际调用** pc-verify（运行/监控/崩溃扫描），开启 --mqtt-check 时另调 mqtt-check——被调用者缺件即明确 BLOCK（缺失能力名 + 期望安装位置 `<宿主 skills 根>/<能力名>/SKILL.md` + 获取途径），不静默跳过、不降级为通过；未开 M1 不因 mqtt-check 缺失 BLOCK。M1 IMEI 必须显式：--mqtt-imei 优先，其次环境变量 MQTT_IMEI，仍无值 → BLOCK 并提示用户提供（**禁止默认 IMEI**，与设备版 verify「IMEI 必填、执行前询问」纪律对齐）。

## 会话台账（Step级）

**step 指标台账** —— post 通过后**必须**追加一行（append-only；停步也照记；字段纪律与可选参数见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/ledger-step.py --trace-root project/traceability --stage swe-coding-verify-pc --node pc-run-verify \
  --action "<策略标识，<capability>/<impl>>" \
  --in <输入规模> --out <产出规模> --skipped <跳过数> --retry <重试数> --error <失败数> \
  --summary "<一句话 + 关键计数>"
```

**gate（前置门控）** —— 本步开始前确认**所需输入**就绪；缺任 → 停步，不得自报完成：

```bash
BATCH=$(python3 project/traceability/mounts/scripts/coding_batch.py current-batch --root . | tr -d '\r')
PCDIR=project/tasks/coding-$BATCH/verify-pc
for p in $PCDIR/.spawn/run_state.json $PCDIR/g1_keywords.txt; do
  [ -e "$p" ] || { echo "gate: 输入缺失 $p"; exit 1; }
done
echo "gate: 输入就绪（2 项）"
```

**策略：proc-watch（进程运行时验证）** —— 启动 → G1 → S1（+可选 M1 并行）→ 崩溃定位 → 汇总判定。崩溃/链接失败根因分类见 `project/traceability/mounts/rules/crash-linker-triage-pc.md`；范围分类见 `project/traceability/mounts/rules/scope-classify-pc.md`。逐模块写 `verify_start`（INDEX 行，跨流程单源只经状态迁移脚本写）。

**宿主资产铺设（幂等，先于 ①）**：工作区根 `.claude/` 自备（清单见 references/host-deps.md） + `tools/`（pc-verify 工具链 PCV_ROOT 约定落工作区根）：

```bash
# （host_supply=off：宿主件由工作区自备，包内不携带，清单见 references/host-deps.md）
mkdir -p .claude/skills tools
for p in .claude/skills/pc-verify/SKILL.md .claude/skills/mqtt-check/SKILL.md tools/pc-verify/pc_run.py; do
  [ -e "$p" ] || { echo "宿主依赖缺失（host_supply=off：工作区自备）: $p"; exit 1; }
done
```

**外部能力在位校验（ISS-032，先于 ①）**——本步**实际调用** `pc-verify`（运行/监控/崩溃扫描），开启 `--mqtt-check` 时另调 `mqtt-check`。被调用者在本步开跑前于 `<宿主 skills 根>/<能力名>/SKILL.md` 缺件 → **明确 BLOCK**（停在本步、不进修复、不写成功结论、不降级为通过），输出三要素：①**缺失能力名**（pc-verify / mqtt-check 中实际缺失者）②**期望安装位置** `<宿主 skills 根>/<能力名>/SKILL.md`（宿主显式给 skills 根后按名解析校验，禁止猜测路径、禁止以本包位置或 cwd 拼装）③**获取途径**（联系维护人；或从产品线分支完整安装 yxspec 框架后重跑本阶段）。**BLOCK 只针对实际被调用者**：未开 M1 时 mqtt-check 缺件不阻塞本步；pc-env 不属本步调用范围。

**① 启动进程**（后台，stdout→`artifact.run_log`，即 `$PCDIR/run.log`；逐模块写 verify_start 后启动）。

**② G1 启动组判定（30s 窗口）**——检查 `artifact.g1_keywords` 清单中各 [tag] 是否出现在日志；**仅 new/evolve 模块**（清单由 pc-plan 按变动模块派生），其它模块本步不验证（报告矩阵标 `n_a`）。

**③ S1 看门狗 + 可选 M1（G1 通过且进程在线后）**——S1 窗口 120s（env `VERIFY_S1_DURATION` 可覆盖），判定进程存活 + 退出码：

- **--mqtt-check 开启**：M1 前台运行期进程必须在线，M1 时长决定在线窗口，跑完再停进程；复用 M1 在线期作 S1 观察期，结束后执行 `python3 tools/pc-verify/pc_run.py --crash-check --log-file run.log --output-dir $PCDIR` 扫 fatal，输出 S1 verdict。
  - **M1 IMEI 显式（禁止默认 IMEI）**：解析链 = `--mqtt-imei` → 环境变量 `MQTT_IMEI`；**两档皆无值 → BLOCK 并提示用户提供**（与设备版 verify「IMEI 必填、执行前询问」纪律对齐，禁止自行补缺省）。取值后**打印并记录** `M1 使用 IMEI=<值>（来源：用户 --mqtt-imei 指定 / MQTT_IMEI 环境变量）` 写入 `$PCDIR/mqtt/imei_used.txt`（report 步读它渲染报告 M1 段）。
  - 执行：调宿主 `mqtt-check` skill 的「verify 闭环用法」——传 IMEI=<实际IMEI>、`--mqtt-base-url`（broker web 基址，无缺省）、产物目录=`$PCDIR/mqtt`、子集过滤（twins 排除式见命令级共享规则 `project/traceability/mounts/rules/m1-preflight.md`）。产物 `result.json` + `fix_context.yaml` 落 `$PCDIR/mqtt/`，留 ④ 判定。
- **--mqtt-check 未开**：执行 `python3 tools/pc-verify/pc_run.py --monitor --duration 120 --check-interval 10 --output-dir $PCDIR`。

观察结束 → 停止进程。**S1 判定**：进程窗口内未退出（或仅被 timeout 终止）且 run.log 无 fatal → `stable`；存活但命中 fatal/assert → `unstable`（verdict 写 `artifact.s1_stability`，即 `$PCDIR/s1_stability.json`）。`stable` 仅表示被动空跑未观测硬故障，不等于"不会崩"（语义边界见 scope-classify 规则）。

**④ 结果判定 + 崩溃定位**——进程以信号退出（退出码 ∈ {`139 134`}）时 gdb 提取堆栈：

```bash
cd {effective_path}/_build
gdb -batch -ex "bt" --args ./"$PC_EXE" 2>&1 | tee "$PCDIR/crash.log"   # PC_EXE = params.yaml 的 pc_sim.exe_name
```

gdb 不可用或非可调试目标 → **跳过**（不重跑、不阻塞）。Crash/链接失败按 crash-linker-triage 规则分类（豁免前置：崩溃帧在豁免层须上溯 bt 到首个业务层帧核验实参后才可判 out_of_pc_scope，防误豁免）。

汇总判定读 `artifact.verify_results`（即 `$PCDIR/verify_results.json`，G1/S1/M1 各组结果落此）（G1/S1 各组 + M1 退出码）：

- 全 passed（且 M1 未开或 rc=0 pass/env_blocked）→ 本步完成（顺序进入 fix-loop 步收官确认；其判定不通过时由该步循环）
- 有 failed（编译/崩溃/S1 unstable，或 M1 rc=1 有 fixable）→ 进 fix-loop 步修复收敛
- M1 rc=2（result.json 缺失/损坏）→ M1 列 env_blocked，不进 fix；`env_blocked`/`out_of_pc_scope` 列报告不阻塞

**post（后置门控）** —— 本步完成后确认**产出物**落盘；缺任 → 停步重做，不得自报完成：

```bash
BATCH=$(python3 project/traceability/mounts/scripts/coding_batch.py current-batch --root . | tr -d '\r')
PCDIR=project/tasks/coding-$BATCH/verify-pc
for p in $PCDIR/verify_results.json $PCDIR/s1_stability.json $PCDIR/run.log; do
  [ -e "$p" ] || { echo "post: 产物缺失 $p"; exit 1; }
done
echo "post: 产物就绪（3 项）"
```

**step 快照（全局回溯点）** —— post 通过后把**本步产物**单独提交并打快照 tag（幂等/非仓不停步；回溯用法见总纲 §步协议）：

```bash
BATCH=$(python3 project/traceability/mounts/scripts/coding_batch.py current-batch --root . | tr -d '\r')
PCDIR=project/tasks/coding-$BATCH/verify-pc
python3 project/traceability/mounts/scripts/snapshot-git-checkpoint.py --trace-root project/traceability --stage swe-coding-verify-pc \
  --node pc-run-verify --outputs "$PCDIR/verify_results.json $PCDIR/s1_stability.json $PCDIR/run.log" --repo "" \
  --tag True --tag-prefix "yxspec"
```

**失败埋点（on-failure 协议）** —— 本步**任何失败先记 fault 再停步**（不记就停 = 丢现场；severity/字段纪律与可选参数见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/fault-capture.py record --trace-root project/traceability --stage swe-coding-verify-pc \
  --node pc-run-verify --phase <gate|execute|post|dispatch|other> \
  --category <gate_missing_input|exec_error|post_missing_output|contract_mismatch|env_dep|prose_ambiguity|other> \
  --rc <失败命令退出码，机械抄> --repro "<可重放的失败命令行，机械抄>" \
  --evidence "<错误输出头几行/缺失路径，机械抄>"
```

> 本步收尾（台账/快照/埋点）按总纲「## 步协议」执行，收尾命令在同一轮响应中一并提交；未按协议收尾 = 本步未完成。
