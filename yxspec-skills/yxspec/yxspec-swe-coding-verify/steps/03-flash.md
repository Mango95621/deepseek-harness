
> **本步原则**：烧录失败是硬人工确认点：先重试一次；仍失败必须停下问用户（重试 / 跳过），不得自行默认跳过、也不得自行反复重试。跳过烧录 = 本轮基于旧固件，结果不可信——firmware_stale=true 一经写入即连锁门控后续全部判定与 report 的 mark-verified，任何 VP 全 ✅ 都不能豁免。前置：上游 `$BDIR/verify/build_result.json` 存在且 BUILD_RC=0（rc=1 应先经 fix loop 修复重编，不得带编译失败烧录）。需台架：目标板 + 烧录串口可用（无台架本步必停）。

## 会话台账（Step级）

**step 指标台账** —— post 通过后**必须**追加一行（append-only；停步也照记；字段纪律与可选参数见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/ledger-step.py --trace-root project/traceability --stage swe-coding-verify --node flash \
  --action "<策略标识，<capability>/<impl>>" \
  --in <输入规模> --out <产出规模> --skipped <跳过数> --retry <重试数> --error <失败数> \
  --summary "<一句话 + 关键计数>"
```

**策略：hil（烧录 + firmware_stale 连锁门控）** —— 批次反查定位 `$BDIR` → 前置判定（上游编译产物 + rc）→ 停日志采集器（烧录与日志共用 COM）→ 按轨烧录（`$TRACK`：mpu 走 adb 部署 / mcu 走 J-Link / 单轨走 C 工程 串口）→ 失败走人工确认分支。

**宿主依赖（声明不搬，宿主技能库按名加载，按轨分派）**：MPU 轨 `设备烧录技能`（`scripts/mpu-adb/deploy_adb_wsl.sh`）、单轨 C 工程 `设备烧录技能`（`scripts/flash_device.py`）、MCU 轨 `设备烧录技能`（`scripts/flash_jlink.py`）；烧录前停采集用 `设备日志采集技能`（`log_wsl.sh --stop`，WSL 必须走包装脚本）或 `设备日志采集技能`（`cat_log.py --stop`）。**运行环境**：DownloadShell.exe / RDDownload.exe（源「运行环境需求」节——`resolve_tool` 在 WS 树搜索并写回 `tools/device_config.json`，首跑缺失自动探测；`all.mimgx` 由 WS 编译生成）。**需台架**：目标板在位 + 烧录串口可用——无台架本步必停（硬人工确认点）。

**① 批次定位 + 前置判定**：

```bash
BATCH=$(python3 project/traceability/mounts/scripts/coding_batch.py current-batch --root . | tr -d '\r')
BDIR=project/tasks/coding-$BATCH
INDEX=$BDIR/coding-plan-index.md
VDIR=$BDIR/verify
RS=$VDIR/.spawn/run_state.json
TE=$(python3 project/traceability/mounts/scripts/track_env.py --index "$INDEX") || exit $?; eval "$TE"
[ -f "$VDIR/build_result.json" ] || { echo "前置产物缺失：无 $VDIR/build_result.json（先完成 g0-build 步）"; exit 1; }
```

BUILD_RC≠0（读 `build_result.json`）→ 停步：rc=1 先经 fix-loop 步修复重编，**不得带编译失败烧录**。（`RS` 尚未初始化时（首轮首烧）由下游 log-verify 步 ① `fix_loop.py --action init-run-state` 创建；本步跳过分支需先补 init-run-state 再写 firmware_stale。）

**② 停采集器 + 烧录**：

**烧录档位记录（双档固件项目强制）**：诊断档（diag，如 EN_DEBUG=1 构建）与出厂档（release）镜像并存时，烧录成功后落 `$VDIR/flash_record.json`：`{target, build_profile: diag|release, image, image_md5, auto_build_time}`——**档位标识只认烧录记录**（诊断档版本号与出厂同源，设备侧无法区分；禁止为验证往产品代码加档位打印），report 步与 firmware_stale 判定消费本文件。跳过烧录分支的 `firmware_stale` 按 target 分位写（`firmware_stale_<target>`，单目标项目保持原单字段），只连锁同目标模块的 mark-verified，不误伤另一目标。

```bash
BATCH=$(python3 project/traceability/mounts/scripts/coding_batch.py current-batch --root . | tr -d '\r')
INDEX=project/tasks/coding-$BATCH/coding-plan-index.md
TE=$(python3 project/traceability/mounts/scripts/track_env.py --index "$INDEX") || exit $?; eval "$TE"
case "$TRACK" in
  mcu)
    python3 scripts/cat_log.py --stop
    python3 scripts/flash_jlink.py --json ;;
  mpu)
    bash scripts/log_wsl.sh --stop
    bash scripts/mpu-adb/deploy_adb_wsl.sh ;;
  *)
    bash scripts/log_wsl.sh --stop
    python3 scripts/flash_device.py . ;;
esac
```

> 分支说明：`mpu` = MPU（adb 部署，约 15 秒，参数见 设备烧录技能 SKILL「一句话用法」，无需传工程路径）；`mcu` = MCU（J-Link，无参即自动定位镜像）；单轨（TRACK 为空，C 工程）= `flash_device.py <project_root>`，project_root 取工作区根（其配置 `tools/device_config.json` 位于工作区根）。

**③ rc 分支**（烧录脚本退出码语义 + 人工确认点）：

| 结果 | 判定 | 动作 |
|------|------|------|
| rc=0 | 烧录成功 | 进 log-verify 步（firmware_stale 不置位） |
| rc≠0 且重试 < 1 | 瞬时失败 | 自动重试一次（重新 --stop 后再烧） |
| 重试后仍 rc≠0 | 硬人工确认点 | **停下问用户：重试 / 跳过烧录**，不得自行默认 |

**④ 用户选「跳过烧录」→ firmware_stale 连锁门控**（防作弊设计，不可省）：

1. `$RS` 不存在则先 `fix_loop.py --action init-run-state --mode verify_fix --result-dir "$VDIR/" --t-verify-start <T0>`（宿主 coding-fix-loop）。
2. 写 `run_state.firmware_stale=true`（jq/等价原子改写，保留其余字段）。
3. 效力：本轮 G1/G2/C4/S1 全部标 `firmware_stale`（log-verify 步读取该位）；report 步**禁止**对任何模块 mark-verified（全部改标 verify_stuck，见 report 步 references/rules/mark-verified-gates.md「firmware_stale 门控」）。任何 VP 全 ✅ 都不能豁免此门控。

> 幂等：烧录成功重入直接过（不重复烧）；firmware_stale=true 后重入不再烧录（用户重新烧录 = 手动删除该位或重置 run_state 后重跑本步）。

**post（后置门控）** —— 本步完成后确认**产出物**落盘；缺任 → 停步重做，不得自报完成：

```bash
for p in project/tasks; do
  [ -e "$p" ] || { echo "post: 产物缺失 $p"; exit 1; }
done
echo "post: 产物就绪（1 项）"
```

**step 快照（全局回溯点）** —— post 通过后把**本步产物**单独提交并打快照 tag（幂等/非仓不停步；回溯用法见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/snapshot-git-checkpoint.py --trace-root project/traceability --stage swe-coding-verify \
  --node flash --outputs "project/tasks" --repo "" \
  --tag True --tag-prefix "yxspec"
```

**失败埋点（on-failure 协议）** —— 本步**任何失败先记 fault 再停步**（不记就停 = 丢现场；severity/字段纪律与可选参数见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/fault-capture.py record --trace-root project/traceability --stage swe-coding-verify \
  --node flash --phase <gate|execute|post|dispatch|other> \
  --category <gate_missing_input|exec_error|post_missing_output|contract_mismatch|env_dep|prose_ambiguity|other> \
  --rc <失败命令退出码，机械抄> --repro "<可重放的失败命令行，机械抄>" \
  --evidence "<错误输出头几行/缺失路径，机械抄>"
```

> 本步收尾（台账/快照/埋点）按总纲「## 步协议」执行，收尾命令在同一轮响应中一并提交；未按协议收尾 = 本步未完成。
