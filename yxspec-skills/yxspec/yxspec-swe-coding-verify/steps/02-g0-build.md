
> **本步原则**：编译是设备级验证的第一道门：BUILD_RC=2（工具链缺位）是环境性错误，重试修复无意义，必须停步问用户，不得混入代码缺陷进 fix loop；BUILD_RC=1 的 errors[] 是 fix loop compile_error failure_records 的唯一数据源，透传不改写。run 阶段入口判定：`$BDIR/verify/coding-verify-plan.md` 缺失 → 停步提示先完成本命令 verify-plan 步（源 gate --gate run 的继承位）。硬人工确认点：BUILD_RC=2 → 停步向用户展示 toolchain 错误，确认工具链环境后重跑。

## 会话台账（Step级）

**step 指标台账** —— post 通过后**必须**追加一行（append-only；停步也照记；字段纪律与可选参数见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/ledger-step.py --trace-root project/traceability --stage swe-coding-verify --node g0-build \
  --action "<策略标识，<capability>/<impl>>" \
  --in <输入规模> --out <产出规模> --skipped <跳过数> --retry <重试数> --error <失败数> \
  --summary "<一句话 + 关键计数>"
```

**策略：rebuild（G0 编译 + rc 三分支）** —— 批次反查定位 `$BDIR` → track_env 按轨路由（`BUILD_ROUTE` / `BUILD_PLATFORM`）→ `--rebuild` 干净基线编译 → 读 BUILD_RC 三分支判定。工程路径（PROJECT_PATH）由 track_env 从批次 INDEX `project_path` 反推。

**双目标派发（双芯片项目；单目标项目跳过本段沿用默认链）**：批次内含 MCU 目标模块（plan frontmatter `project_path` 落 `source/mcu/`）时，MCU 侧编译走宿主技能 `编译验证技能` **诊断档**（`--mode build --target <diag_target>`，项目诊断 target 如 `cortex-m4-diag`，Define 注入 `EN_DEBUG=1`——设备级 G1/G2 关键词判定的前置，无诊断档则 MCU 日志静默全 silence）；结果落 `$VDIR/build_result_mcu.json`，必含 `target`/`build_profile(diag|release)` 字段；rc 三分支语义与下表一致（编译器错误=fix loop；工具链/工程缺位=toolchain_error 停步）。**出厂档产物不得被诊断档覆盖**（产物名/目录隔离）；无 MCU 模块的批次不空跑双链。

**宿主依赖（声明不搬，宿主技能库按名加载）**：`编译验证技能`（`scripts/build_check.py`，宿主 编译验证技能 skill scripts/build_check.py）。**运行环境**：WSL2 + riscv gcc/cmake/ninja（源「运行环境需求」节；`CROSS_TOOLCHAIN_ROOT` / `wsl_toolchain_sync` 幂等同步，host 无 WSL 退回本机工具链；工程 build.py 在 `project/source/app_src/`）——工具链缺位显式报 BUILD_RC=2，不静默通过。

**① 批次定位 + 入口判定**（源「--gate run」继承位：前置 plan 阶段产物缺失即停步，不空跑编译）：

```bash
BATCH=$(python3 project/traceability/mounts/scripts/coding_batch.py current-batch --root . | tr -d '\r')
BDIR=project/tasks/coding-$BATCH
INDEX=$BDIR/coding-plan-index.md
VDIR=$BDIR/verify
[ -f "$VDIR/coding-verify-plan.md" ] || { echo "前置产物缺失：无 $VDIR/coding-verify-plan.md（先完成本命令 verify-plan 步）"; exit 1; }
TE=$(python3 project/traceability/mounts/scripts/track_env.py --index "$INDEX") || exit $?; eval "$TE"
```

**② 编译**（每轮 `--rebuild` = 先 clean-all 再 build-all——保证干净基线；跨 Bash 块环境变量不持久，统一 rebuild，不增量）——**按轨分流编译入口**（`track_env` 给出 `BUILD_ROUTE` / `BUILD_PLATFORM`）；**MPU 必须显式传 `--platform "$BUILD_PLATFORM"`**，不传会默认锚定 c-platform，编不到 `project/source/mpu/app`：

```bash
BATCH=$(python3 project/traceability/mounts/scripts/coding_batch.py current-batch --root . | tr -d '\r')
BDIR=project/tasks/coding-$BATCH
INDEX=$BDIR/coding-plan-index.md
VDIR=$BDIR/verify
TE=$(python3 project/traceability/mounts/scripts/track_env.py --index "$INDEX") || exit $?; eval "$TE"
if [ "$BUILD_ROUTE" = "keil_remote" ]; then
  python3 project/traceability/mounts/scripts/build_mcu_check.py --src-root "$PROJECT_PATH" --json > "$VDIR/build_result.json"
else
  python3 scripts/build_check.py --rebuild --json ${BUILD_PLATFORM:+--platform "$BUILD_PLATFORM"} > "$VDIR/build_result.json"
fi
BUILD_RC=$?; echo "BUILD_RC=$BUILD_RC（route=$BUILD_ROUTE platform=${BUILD_PLATFORM:-auto}）"
```

**③ BUILD_RC 三分支**（rc 语义判定表）：

| BUILD_RC | 判定 | 动作 |
|----------|------|------|
| 0 | G0 VP 全 ✅ | 进 flash 步 |
| 1 | G0 VP ❌ | `errors[]` 透传 fix-loop 步构造 `compile_error` failure_records（error_signature / candidate_modules），不本步修复 |
| 2 | toolchain_error | 报告 + 停步，**不进 fix loop**（工具链缺位重试无意义，问用户确认环境） |

> 幂等：build_result.json 已存在且 BUILD_RC ∈ {0,1} → 重入按 rc 直接分流（rc=0 续 flash / rc=1 进 fix loop）；强制重编译删 build_result.json 重跑。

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
  --node g0-build --outputs "project/tasks" --repo "" \
  --tag True --tag-prefix "yxspec"
```

**失败埋点（on-failure 协议）** —— 本步**任何失败先记 fault 再停步**（不记就停 = 丢现场；severity/字段纪律与可选参数见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/fault-capture.py record --trace-root project/traceability --stage swe-coding-verify \
  --node g0-build --phase <gate|execute|post|dispatch|other> \
  --category <gate_missing_input|exec_error|post_missing_output|contract_mismatch|env_dep|prose_ambiguity|other> \
  --rc <失败命令退出码，机械抄> --repro "<可重放的失败命令行，机械抄>" \
  --evidence "<错误输出头几行/缺失路径，机械抄>"
```

> 本步收尾（台账/快照/埋点）按总纲「## 步协议」执行，收尾命令在同一轮响应中一并提交；未按协议收尾 = 本步未完成。
