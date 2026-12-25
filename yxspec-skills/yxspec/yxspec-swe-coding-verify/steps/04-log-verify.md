
> **本步原则**：第一优先级硬门不可跳过：任一验证组（G1/G2/C4/S1）判定前必须先扫 Assert/复位硬证据，6 类关键字命中即所有 VP 标 ❌（confidence=high）立即进 fix loop——禁止以无 MQTT broker/无 GPS/无 SIM/无 BLE/环境受限为由放过失败 VP，环境依赖只能影响功能正向覆盖率，不能影响稳定性硬门。宿主能力缺件（mqtt-check / rs485-check 工具缺失）→ 对应 M 项 BLOCK 并在报告标注 env_blocked，不静默跳过、不降级为 pass。C4 非 pass 必须根因追查不得简单跳过；协议握手类 missing ≠ 环境问题。S1 stable 仅表示被动空跑窗口未观测到硬故障，对需外部激励才暴露的缺陷系统性失明，不等于设备不会崩。M1/M2 开关缺省关（config），开启后 IMEI/端口为空即缺失。硬人工确认点：M1 IMEI 必填禁默认、M2 485 端口必填——开启对应开关但缺失参数必须停下问用户（真机 HIL，默认值对应特定测试设备，换台真机会验错设备却报告通过）；C4 末尾窗口不够可询用户延时重测。需台架：目标板烧录后串口日志可用；M1 需 MQTT broker + 设备端 IMEI；M2 需 USB-485 串口 + 从机地址域无冲突。

## 会话台账（Step级）

**step 指标台账** —— post 通过后**必须**追加一行（append-only；停步也照记；字段纪律与可选参数见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/ledger-step.py --trace-root project/traceability --stage swe-coding-verify --node log-verify \
  --action "<策略标识，<capability>/<impl>>" \
  --in <输入规模> --out <产出规模> --skipped <跳过数> --retry <重试数> --error <失败数> \
  --summary "<一句话 + 关键计数>"
```

**策略：hil（日志级验证判定：G1/G2/C4/S1 + 可选 M1/M2）** —— 入口前置判定 → init run_state → 逐模块写 `verify_start` 首打点 → 启动采集器 → 硬门扫描 → G1→G2→C4→S1 逐组判定 → 可选 M1/M2 → 汇总追加 plan.md「验证执行记录」。**判定正确性之根三规则完整保留**（逐字，未删改）：硬门 `project/traceability/mounts/rules/hard-gates.md`、根因 `project/traceability/mounts/rules/root-cause-classify.md`、S1 语义 `project/traceability/mounts/rules/stability-semantics.md`——判定前必读，判定冲突以规则文件为准。

**参数（源参数表 → config 显式默认）**：M1 = `mqtt_check`（源 --mqtt-check，缺省 false）/ `mqtt_base_url` / `mqtt_imei`（开关开启后必填，空 = 缺失）；M2 = `rs485_check`（源 --rs485-check，缺省 false）/ `rs485_port`（同上必填）/ `rs485_sim_addr`（默认 `0x30` BMS 域）。源 `--path` 退役（单仓基线，宿主 cwd 即仓根）。

**宿主依赖（声明不搬，宿主技能库按名加载）**：`设备日志采集技能`（`scripts/` 下 search_log.py / cat_log.py / diagnose_reset.py；MPU/单轨采集经 `log_wsl.sh`）；MCU 轨采集用 `设备日志采集技能`（`cat_log.py`），检索仍用 `设备日志采集技能` 的 `search_log.py`，经 `--file` 指向 `设备日志采集技能/logs/trace.txt`（该脚本平台无关；MCU 检索未在实机验证）；`mqtt-check`（M1）/ `rs485-check`（M2）按 skill 名加载其「verify 闭环用法」；`coding-fix-loop`（`.claude/skills/coding-fix-loop/scripts/fix_loop.py`，run_state init）。`verify_sequence.py` 用本 cell ops 副本（`project/traceability/mounts/scripts/verify_sequence.py`，日志目录按轨经 `YXSPEC_DEVICE_LOG_DIR` 覆盖：mpu→`logs`，mcu→`logs`）。**运行环境**（源「运行环境需求」节）：pyserial（port_detector 探测串口，可选带守卫；列可用串口供用户确认用）、tasklist/taskkill（cat_log 停进程）——缺失按各脚本失败路径显式报告。**需台架**：目标板串口日志流可用（cat_log 采得到 trace）；M1 另需 MQTT broker 可达 + 设备端真实 IMEI；M2 另需 USB-485 串口 + 模拟从机地址与真实从机域无冲突（冲突需物理断开）。

**① 入口判定 + init run_state + 全局打点**（源「--gate run」继承位：plan 阶段产物缺失即停步；首轮 init，重入已有 run_state 则跳过，`current_round` 由 fix-loop 步自管）：

```bash
BATCH=$(python3 project/traceability/mounts/scripts/coding_batch.py current-batch --root . | tr -d '\r')
BDIR=project/tasks/coding-$BATCH
INDEX=$BDIR/coding-plan-index.md
VDIR=$BDIR/verify
SEQ=$VDIR/sequence
TE=$(python3 project/traceability/mounts/scripts/track_env.py --index "$INDEX") || exit $?; eval "$TE"
[ -f "$VDIR/coding-verify-plan.md" ] || { echo "前置产物缺失：无 $VDIR/coding-verify-plan.md（先完成本命令 verify-plan 步）"; exit 1; }
T0=$(python3 -c "from datetime import datetime; print(datetime.now().strftime('%Y-%m-%d %H:%M:%S'))")
python3 .claude/skills/coding-fix-loop/scripts/fix_loop.py --action init-run-state \
  --mode verify_fix --result-dir "$VDIR/" --t-verify-start "$T0"
```

run_state 承载 `t_verify_start` / `hard_cap`（fix 轮上限默认 8，见 fix-loop 步 config）/ `current_round` / `firmware_stale`。放宽轮次须用户授权：`--action authorize-override --what hard_cap --override <N> --reason "<原因>"`（留痕 user_overrides）。

**② verify_start 首打点 + 启动采集**（逐 done 模块；首次打点，修复重试不覆盖）：

```bash
BATCH=$(python3 project/traceability/mounts/scripts/coding_batch.py current-batch --root . | tr -d '\r')
INDEX=project/tasks/coding-$BATCH/coding-plan-index.md
TE=$(python3 project/traceability/mounts/scripts/track_env.py --index "$INDEX") || exit $?; eval "$TE"
MID="${MID:?设置本轮模块 MID=MOD-xxx（逐 done 模块调用）}"
python3 project/traceability/mounts/scripts/plan_io.py write-index-row "$INDEX" "$MID" --field "verify_start=$(date '+%Y-%m-%d %H:%M:%S')"
case "$TRACK" in
  mcu) python3 scripts/cat_log.py --start ;;
  *)   bash scripts/log_wsl.sh --start ;;
esac
```

**③ 硬门前置（第一优先级，不可跳过）**——任一验证组判定前，先按 `project/traceability/mounts/rules/hard-gates.md` 扫 6 类硬证据关键字（Assert type:N / ASSERT( / system reset now / try reset modem|mpu / [device] waiting for device / [CAT_LOG][RECONNECT|STALE]）。**命中任一 → 所有 VP 标 ❌（confidence=high）立即进 fix loop**，Assert 类 fix_context 必须携带 `assert_evidence{file,line,errid,type}`，对应调用方文件列入 candidate_modules；同 stage 同 file:line 连续 2 轮未消除 → `verify_stuck`。测试不通过 = 代码问题：禁止以"无 MQTT broker / 无 GPS / 无 SIM / 无 BLE / 环境受限"为由放过失败 VP（env_blocked/out_of_pc_scope/toolchain_error 三类降级语义见 ④⑤ 与 root-cause-classify.md——只影响功能正向覆盖率，不影响稳定性硬门）。

**④ G1 / G2 关键词等待**（keywords 文件来自 plan.md 各模块关键词合并去重；G1 init 全 miss 走 USB DIAG 行为等价判定，见 root-cause-classify.md「USB DIAG」——非缺陷不进 fix）：

```bash
BATCH=$(python3 project/traceability/mounts/scripts/coding_batch.py current-batch --root . | tr -d '\r')
INDEX=project/tasks/coding-$BATCH/coding-plan-index.md
VDIR=project/tasks/coding-$BATCH/verify
TE=$(python3 project/traceability/mounts/scripts/track_env.py --index "$INDEX") || exit $?; eval "$TE"
if [ "$TRACK" = "mcu" ]; then SEL="--file logs/trace.txt"; else SEL="--latest"; fi
python3 scripts/search_log.py $SEL --wait --keywords-file g1_keywords.txt \
  --timeout 60 --silence 3 --json > "$VDIR/g1_wait.json"
```

| wait_rc | 判定 | 动作 |
|---------|------|------|
| 0 | 全命中 → VP ✅ | G1 过 → G2；G2 过 → C4 |
| 1 | 部分命中 | matched ✅ / missing ❌ 构造 `g1_missing`/`g2_missing` 进 fix |
| 2 | crash | ⚠️crash，crash_evidence 进 fix（轮次+1）；boot-loop 期间禁止任何 VP ✅（`boot_loop`） |
| 3 | silence | ⚠️silence 进 fix（轮次+1） |
| 4 | 参数错 | 中止——编排 bug，记 fault 停步 |

**⑤ C4 序列校验**（规约 `$SEQ/{module}_handshake.json`，归档 `$SEQ/{module}_result.json`）：

```bash
BATCH=$(python3 project/traceability/mounts/scripts/coding_batch.py current-batch --root . | tr -d '\r')
INDEX=project/tasks/coding-$BATCH/coding-plan-index.md
SEQ=project/tasks/coding-$BATCH/verify/sequence
TE=$(python3 project/traceability/mounts/scripts/track_env.py --index "$INDEX") || exit $?; eval "$TE"
if [ "$TRACK" = "mcu" ]; then LOGDIR=logs; else LOGDIR=logs; fi
YXSPEC_DEVICE_LOG_DIR="$LOGDIR" python3 project/traceability/mounts/scripts/verify_sequence.py \
  --latest --spec "$SEQ/{module}_handshake.json" --json | tee "$SEQ/{module}_result.json"
```

| exit | 判定 | 动作 |
|------|------|------|
| 0 | C4 VP ✅ | 下一模块 |
| 1 | partial | 先根因追查（见下）——仅断点在序列末尾且日志窗口不够时**询用户延时重测**，否则 ⚠️部分通过（`c4_partial`） |
| 2 | broken | ❌ `c4_broken` 进 fix |
| 3 | regression / stuck_loop | ❌ 进 fix |

C4 非 pass 必须按 root-cause-classify.md「C4 根因追查」定位断点区间：`logic_unreached`/`timeout` 进 fix（fix_context 含断点区间）；`env_blocked` 不进 fix、report 列出缺失资源——**远端服务（MQTT broker/TSP/OTA）连接失败一律代码缺陷，不属于 env_blocked**。禁止简单归因"环境问题"跳过。

> **规约非法正则**（消费侧强校验，`[本仓修复]`）：`$SEQ/{module}_handshake.json` 内 pattern 无法 `re.compile` → `verdict=broken`、`reason` 前缀 `invalid_spec`、rc=2（同时 stderr 逐条列出非法 pattern）。此类属**规约缺陷**（handshake worker 契约要求 pattern 合法），按根因追查退回重新生成握手规约，**不驱动代码修复**；不得让坏正则被静默跳过（regression/repeat 整条丢失会导致握手倒退/死循环时误判 pass）。

**⑥ S1 稳定窗口**（前置 G0/G1/G2/C4 全 ✅ 才完整跑 120s 窗口；任一失败 → 标 `⏭️ skipped_precondition_failed` 只做快速复位扫描；判定细则与语义边界见 `project/traceability/mounts/rules/stability-semantics.md`——业务空闲不算 unstable，`heap.trend` 仅提示入人工介入点，不自动 fail）：

```bash
BATCH=$(python3 project/traceability/mounts/scripts/coding_batch.py current-batch --root . | tr -d '\r')
INDEX=project/tasks/coding-$BATCH/coding-plan-index.md
VDIR=project/tasks/coding-$BATCH/verify
TE=$(python3 project/traceability/mounts/scripts/track_env.py --index "$INDEX") || exit $?; eval "$TE"
if [ "$TRACK" = "mcu" ]; then SEL="--file logs/trace.txt"; else SEL="--latest"; fi
python3 scripts/search_log.py $SEL --stability-check \
  --duration 120 --silence 10 --json > "$VDIR/s1_stability.json"
```

| STAB_RC | 判定 | 动作 |
|---------|------|------|
| 0 | stable → S1 VP ✅ | — |
| 1 | unstable ❌ | `diagnose_reset.py --input s1_stability.json` 生成 diagnosis，`s1_unstable` 进 fix（reset_detected 首轮 confidence=high，连续 2 轮降 low） |
| 4 | 参数错 | 记录询用户 |

**⑦ M1（仅 config `mqtt_check` 开关开启时；缺省关）——硬人工确认点：IMEI 必填禁默认**。config `mqtt_imei` 为空 → **停止，向用户询问实际设备 IMEI**（真机 HIL：mqtt-check 默认 IMEI 仅对应某台测试设备，换台真机会验证错误设备却报告通过；不得自行默认或猜测）。用户给出后按宿主 `mqtt-check` 的「verify 闭环用法」执行：IMEI=<用户提供>、base-url=config `mqtt_base_url`（可空则不带）、产物目录 `$VDIR/mqtt/`、子集过滤无（设备端全量）。判定：rc 0=无 fixable（pass/env_blocked）；1=有 fixable → `protocol_compliance` 进 fix（stage=`M1_mqtt_compliance`）；2=result.json 缺损 → env_blocked。重验用 `-k "{retest_k}"` 定向（取自 fix_context），收官全量。**宿主能力缺件 BLOCK 三要素**（对齐 verify-pc ISS-032；VC-2 声明宿主能力引用不迁移）：条件 = 宿主侧 mqtt-check 工具缺失；动作 = M1 项 BLOCK 并在报告标注 `env_blocked`，**不静默跳过、不降级为 pass**；提示 = 「宿主缺 mqtt-check 能力，请安装后重试或显式关闭对应 M 项」。

**⑧ M2（仅 config `rs485_check` 开关开启时；缺省关）——硬人工确认点：485 端口必填**。config `rs485_port` 为空 → **停止，向用户询问实际串口**（USB-485 如 COM15；可先列可用串口供用户确认，不得自行猜测）。从机模拟地址取 config `rs485_sim_addr`（默认 `0x30`，与真实从机地址冲突需物理断开）。按宿主 `rs485-check`「verify 闭环用法」执行，产物 `$VDIR/rs485/`。判定与 rc 语义同 M1（stage=`M2_rs485_compliance`，锚点 `proto_485.c`/`comm_rs485.c`；ADDR-MAP 等观察项仅报告不驱动修复）。**宿主能力缺件 BLOCK 三要素**同 ⑦（条件 = 宿主侧 rs485-check 工具缺失；动作 = M2 项 BLOCK + 报告 `env_blocked`，不静默跳过不降级 pass；提示 = 「宿主缺 rs485-check 能力，请安装后重试或显式关闭对应 M 项」）。

**⑨ 收尾**：`cat_log.py --stop` → 结果汇总追加 plan.md「验证执行记录」。失败模块先按 root-cause-classify.md「诊断推理」产出 `fix_hypothesis[]`（missing_call/init_order HIGH、wrong_pattern/resource_timeout MEDIUM、race_condition/unresolved LOW——HIGH/MEDIUM 进 fix，LOW 仅入报告）再进 fix-loop 步；`failure_records` 十种 failure_type 的数据来源与必填字段按 root-cause-classify.md「failure_records 构造」写 `$VDIR/failures_round{n}.json`。BLOCKED VP 不进任何判定与 fix。

**⑩ 日志门控排查序 + 出厂冒烟轮（双档固件项目）**：
- **日志门控排查序**（诊断固件上电 5~10s 无业务输出时，按序排查，禁止直接归因"死机"）：① 编译期门——烧录档位核对（flash_record.json 的 build_profile 必须=diag；release 档业务日志编译期静默属设计行为）→ ② 串口物理（`printf_test` 类不受门控通道有输出=物理通+固件在跑）→ ③ 启动路径调用点（模块 init 日志的代码路径是否到达）。**运行时门（如 `MMI_GetLogFlag`）只存在于 `EN_DEBUG=0` 的构建**——诊断档（EN_DEBUG=1）编译期即跳过运行时门检查，排查序不含该项；仅出厂档需要临时日志时才经 MMI 协议远程开启（注意：该开关持久化 flash，会污染被测设备状态，验证流程内不默认使用）。
- **出厂冒烟轮（收官门前置）**：G1/G2/C4/S1 主判定允许跑诊断固件（日志判定需要）；**收官前必须用出厂档镜像重烧做一轮无日志冒烟**——仅启动稳定 + 复位扫描 + 烧录完整性核验（无关键词判定；无业务日志输出属预期），防"只有诊断构建才稳定"的假象；性能/带宽代表性结论以出厂固件为准。本轮烧录档位写回 flash_record.json（build_profile=release），firmware_stale 按本轮独立判定。

> 幂等：逐组判定以 `*_result.json` 落盘为完成信号，重入只补缺失组；`firmware_stale=true`（`firmware_stale`）时各组照常执行但结果全部标 `firmware_stale`（report 步禁 mark-verified）。

**post（后置门控）** —— 本步完成后确认**产出物**落盘；缺任 → 停步重做，不得自报完成：

```bash
for p in project/tasks project/tasks project/tasks project/tasks; do
  [ -e "$p" ] || { echo "post: 产物缺失 $p"; exit 1; }
done
echo "post: 产物就绪（4 项）"
```

**step 快照（全局回溯点）** —— post 通过后把**本步产物**单独提交并打快照 tag（幂等/非仓不停步；回溯用法见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/snapshot-git-checkpoint.py --trace-root project/traceability --stage swe-coding-verify \
  --node log-verify --outputs "project/tasks project/tasks project/tasks project/tasks" --repo "" \
  --tag True --tag-prefix "yxspec"
```

**失败埋点（on-failure 协议）** —— 本步**任何失败先记 fault 再停步**（不记就停 = 丢现场；severity/字段纪律与可选参数见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/fault-capture.py record --trace-root project/traceability --stage swe-coding-verify \
  --node log-verify --phase <gate|execute|post|dispatch|other> \
  --category <gate_missing_input|exec_error|post_missing_output|contract_mismatch|env_dep|prose_ambiguity|other> \
  --rc <失败命令退出码，机械抄> --repro "<可重放的失败命令行，机械抄>" \
  --evidence "<错误输出头几行/缺失路径，机械抄>"
```

> 本步收尾（台账/快照/埋点）按总纲「## 步协议」执行，收尾命令在同一轮响应中一并提交；未按协议收尾 = 本步未完成。
