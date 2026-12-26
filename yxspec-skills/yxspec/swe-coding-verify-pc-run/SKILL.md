---
name: swe-coding-verify-pc-run
description: >-
  【swe-coding-verify-pc 专属·阶段2/3】PC 运行时验证+收敛：pc-env 就绪、PC 编译(G0, yxspec_sqt_pc_build_check)、
  进程启动 + G1 启动组关键词 + S1 进程级看门狗、G2 冒烟用例 + G3 注入断言 +
  V 像素断言（pc-verify 六组架构）、gdb 崩溃定位、失败修复循环
  （委托 yxspec_fix_loop，hard_cap 默认 8）、收官确认门。仅当 g1_keywords.txt（阶段1产物）存在时执行。
  内部阶段 skill，仅由 /yxspec:swe-coding-verify-pc-v2 编排调用，不直接面向用户。
allowed-tools: Read, Write, Glob, Grep, Bash, Agent, Skill
---

# swe-coding-verify-pc-run — PC 运行时验证 + 收敛

> 🔴 **遇到问题先修，修完再报**：编译/运行失败 → 定位 → 修复 → 重验，全通过后才生成报告。
> ⛔ **禁止骨架化代码**：修复必须是完整可运行真实实现，严禁 TODO/空函数/`return 0` 桩。
> 📜 **需求驱动的根因修复（反假通过纪律，2026-09-07 嵌入）**：
> ① 任何 G0~V 失败，动手修之前必须先到**真理源**确认"正确行为"是什么，按优先级：
> **PRD/需求规格**（`project/inputs/baselines/产品需求规格书*/` 功能/性能章 +
> `project/knowledge/concepts/`）> **协议契约**（`project/specs/protocols/*.json`
> CAN/BLE/TPMS/UART 矩阵）> **UI/UE 设计坐标**（posgate specs 的唯一合法源头）>
> 实现现状（无权威性，只是被告）。
> ② **修复 = 改代码使行为符合真理源**。以下一律判**假通过**，禁止：
> 改断言期望值/放宽 tolerance 让 FAIL 变 PASS；跳过/注释/删除失败用例；
> mock/stub 掉被测路径让断言空转；只消报错信息不治根因；改测试环境变量绕过触发路径。
> ③ 断言/spec 与代码冲突时先裁决**谁是真理源**：实现错 → 修代码；
> 需求/设计确实变了 → 走**受控 spec 变更**（引用需求条目编号、说明变更依据、留痕，
> U/V spec 变更等同基线受控更新，需 review）——**静默改 spec 期望 = 假通过的另一形态**。
> 验证范围 = `project/params.yaml: pc_sim.verify_scope.dirs`（业务层）；`out_of_scope_dirs` 中的失败标
> `out_of_pc_scope`（判定按 root cause 类型，见 references/scope-classify-pc.md）。

## 角色
PC 运行时验证执行者 + 修复收敛者。pc-env/编译/进程运行/退出码分流；失败修复委托 `yxspec_fix_loop`。

## 前置产物（编排门禁 `yxspec_swe_gate_coding_verify { flow: 'verify-pc', gate: 'run' }`）
- `g1_keywords.txt`（plan 阶段产物）。缺失 → 编排 rc=2 即停。

## 变量
批次定位（v4.1 §4.3）：反查 `yxspec_swe_coding_batch` current-batch 扫描；PC verify 产物入 `$BDIR/verify-pc`。
```
BATCH = yxspec_swe_coding_batch { command: 'current-batch', root: '.' }
BDIR=project/tasks/coding-$BATCH
INDEX=$BDIR/coding-plan-index.md
PCDIR=$BDIR/verify-pc
# 宿主工具：yxspec_sqt_pc_*（编译 / 运行 / 位置门禁 / 冒烟+断言 / 快照 / 像素 / Req-Trace）
```

---

## 步骤 1：pc-env 就绪 + init run_state
调 `Skill(pc-env)`，传 `platform`、`project_root={effective_path}`、`source_branch=develop/platform/{win,linux}`。
> submodule 当前分支通常不含 `develop/platform/{win,linux}` 本地引用，须用 `origin/` 远程引用 checkout。
```
T0=$(date '+%Y-%m-%d %H:%M:%S')
yxspec_fix_loop { action: 'init-run-state', mode: 'verify_fix', resultDir: '$PCDIR/', tVerifyStart: '$T0' }
```
run_state 承载 `hard_cap`（默认 8）/`current_round`；用户授权后 `yxspec_fix_loop { action: 'authorize-override', what: 'hard_cap', override: '<N>' }`。

## 步骤 2：编译 G0（`yxspec_sqt_pc_build_check`）
调 pc-verify 编译门宿主工具（`yxspec_sqt_pc_build_check { platform: '{win|linux}', projectRoot: '{effective_path}', json: true }`）：

| BUILD_RC | 动作 |
|----------|------|
| 0 passed | G0 ✅ → 步骤 3 |
| 1 failed | 编译错误 → 先做根因聚合（按 error type 分组合并），进 fix loop |
| 2 toolchain_error | 环境问题 → 报告 + 停止（不进 fix） |

**ARM 残留清理（不计轮次）**：编译输出含 `unknown file type` → `swe-coding-do` 的 ARM `.o` 残留，执行
`cd {effective_path} && make clean` 后重编（**仅首次切 PC 编译触发**；fix loop 重编为 PC 增量，不再 clean）。
错误文件在 `pc_sim.verify_scope.out_of_scope_dirs`（如 `al/`/`osdrv/`）→ `out_of_pc_scope`；
在 `verify_scope.dirs`（如 `app/`/`features/`/`common/`）→ 进 fix。
> 真正的 out_of_pc_scope / env_blocked 判定按 root cause 类型（非文件位置），见 references/scope-classify-pc.md。

## 步骤 3：运行验证
> **载体前置检查（B' 纪律，2026-09-08 嵌入）**：各节点启动前先核用例/期望载体在位——
> U：`project/posgate/specs/` 有 spec；G2：`test/smoke/sim_smoke_cases.c` 注册表非空壳；
> G3：`func_suites.inject_assert.spec_file` 存在且非空；V：`project/scenes/` 有场景 yaml。
> **载体缺失/空集 = config_error 语义（停，不进 fix loop）**——用例数据缺失不是代码 bug，
> 禁止 spawn coding-worker 空转耗轮次。报告指引：G2/G3/scenes 先经 pc-testcase-gen 从
> SWR 行号+协议+cmd_id_map 生成（过 pc_assert_audit 后置回开关重跑）；U/V 期望坐标经
> uiue-parse → ui_pos_spec 从 UI/UE 设计正向生成（禁 DUMP 反向，参考集仅格式对照）。
> 载体在位而运行时解析 0 条 = 环境故障（env 未生效/格式漂移），维持"空集=失败"原语义进 fix。
逐模块写 `verify_start`。启动进程（后台，stdout→run.log）。**运行环境**：先读 `project/params.yaml` 的
`pc_sim.run_env`（示例项目 配置 `SIM_GEAR:"1"` → 走 gear 档位界面启动序列，G1 验证 gear 而非标准世界；
`yxspec_sqt_pc_run` 透传宿主进程环境，`run_env` 存在则启动前 export，否则用默认环境）：
```
G1(30s): 检查 new/evolve 模块 [tag] 是否出现在日志
  → 进程保持在线 → S1 进程级看门狗(存活+退出码) → 停止进程
```
S1 窗口默认 120s（`VERIFY_S1_DURATION` 可覆盖），`yxspec_sqt_pc_run { monitor: true, duration: 120, checkInterval: 10 }`。

**S1 判定**：进程窗口内未退出（或仅被 timeout 终止）且 run.log 无 fatal → `stable`；存活但命中 fatal/assert → `unstable`。
> `stable` 仅表示被动空跑未观测硬故障，不等于"不会崩"（语义边界见 references/scope-classify-pc.md）。

**G1 启动组仅验证 new/evolve 模块**（关键词清单由 plan `g1_keywords.txt` 派生，其它模块报告标 `n/a`）。

### 步骤 3a：U 位置门禁（`yxspec_sqt_pc_pos_gate`）
**前置门控**：G0 ✅ 且 G1 ✅ 且 S1 verdict==stable。任一 ❌ → `⏭️ skipped_precondition_failed`（不跑，直接步骤 3b）。
**开关**：`project/params.yaml: pc_pos_gate.enabled`（false → 跳过，报告标 `n/a`，不阻断功能链）。
**语义**：**U 不过（任一屏未收敛）→ G2 冒烟 / G3 注入断言 / V 像素整段不执行**，全部标 `skipped_precondition_failed`（U 是功能链统一前置硬门禁；G2 与 G3 用例集仍相互独立，但都以 U 放行为前置）。
```
yxspec_sqt_pc_pos_gate { projectRoot: '{effective_path}', reportDir: '$PCDIR/pos_gate', out: '$PCDIR/u_pos_gate.json', json: true }
# U_RC = 宿主工具 rc；结果 JSON 落 $PCDIR/u_pos_gate.json
```
> 进度：门禁默认向 **stderr** 实时打印进度（`i/N` 屏序、当前迭代、OK/SHIFTED/MISSING、耗时；终端 tty 下 `\r` 就地刷新，非 tty 打事件行），stdout JSON 落盘不受影响、无需 `serve`；浏览器实时看板可传 `serve: <port>` 单独开启（完成后保持 10 分钟供回看）。
**判定**：`yxspec_sqt_pc_pos_gate` 逐屏驱动自动调优闭环（WSL 内执行），收敛判定 = SHIFTED=0 且非 optional MISSING=0；SHIFTED 自动 patch（fixmap）→ 重编译 → 重检测，至收敛或耗尽 `iters`/`timeout_s`。

| U_RC | result | 动作 |
|------|--------|------|
| 0 | passed / skipped（enabled:false） | U ✅ → 步骤 3b（冒烟） |
| 1 | failed | U ❌ → **G2 / G3 / V 整段不执行（`skipped_precondition_failed`）**；SHIFTED 已自动修回，剩余 MISSING/不可修 SHIFTED 仅 `escalation.enabled==true` 时构造 failure_records 进步骤 5 fix loop，否则报告"人工介入点"并停（见步骤 4） |
| 2 | config_error | engine/adapter/specs_dir/spec 缺失 → 报告并停（不进 fix；先修配置） |

### 步骤 3b：G2 冒烟用例（`yxspec_sqt_pc_smoke_run { mode: 'smoke' }`）
**前置门控**：G0 ✅ 且 G1 ✅ 且 S1 verdict==stable **且 U ✅**（pos_gate passed 或 skipped）。任一 ❌ → `⏭️ skipped_precondition_failed`（不跑，直接步骤 4 判定）。
**开关**：`project/params.yaml: pc_sim.func_suites.smoke.enabled`（false → 跳过，报告标 `n/a`，cache-only 验收）。
```
yxspec_sqt_pc_smoke_run { mode: 'smoke', projectRoot: '{effective_path}', out: '$PCDIR/g2_result.json', json: true }
# G2_RC = 宿主工具 rc；结果 JSON 落 $PCDIR/g2_result.json
```
**判定（三者取严，任一指示失败即判失败）**：sim 退出码 ≠ 0（= 失败用例数）、日志汇总 `failed>0`、解析到 0 条用例（空集恒真漏检）、日志含 SIGSEGV/SIGABRT/0xC0000005 等 fatal。

| G2_RC | result | 动作 |
|-------|--------|------|
| 0 | passed | G2 ✅ → 步骤 3c |
| 1 | failed | G2 ❌ → 构造 failure_records（type `smoke_fail`，`failed_cases` 入列 + 断言强度 audit）进步骤 5 fix loop |
| 2 | config_error | exe 缺失 / sim 目录不存在 → 报告并停（不进 fix；先确认 G0 已产出 exe） |
| 3 | timeout | 用例集未在 `timeout_s`（默认 600s）内跑完 → 报告并停（不进 fix） |

### 步骤 3c：G3 注入断言（`yxspec_sqt_pc_smoke_run { mode: 'assert' }`）
**前置门控**：G0 ✅ 且 G1 ✅ 且 S1 stable **且 U ✅**（pos_gate passed 或 skipped）。U ❌ → `⏭️ skipped_precondition_failed`（U 是功能链前置硬门禁，U 不过则 G3 不执行）。G2 失败**不阻塞** G3（两套独立用例集，同一轮收集两组失败进 fix loop 更高效）。
**开关**：`project/params.yaml: pc_sim.func_suites.inject_assert.enabled`（false → 跳过，报告标 `n/a`）。
```
yxspec_sqt_pc_smoke_run { mode: 'assert', projectRoot: '{effective_path}', out: '$PCDIR/g3_result.json', json: true }
# G3_RC = 宿主工具 rc；结果 JSON 落 $PCDIR/g3_result.json
```
**判定与退出码表同 G2**；failure_records type `assert_fail`。断言类型 6 类：`cache:N=V / speed / battery / top:N=V / pixel:x:y:R:G:B[:tol] / page`（`sim/inject_assert.txt` 文本驱动）。

### 步骤 3d-0：V 快照产制（`yxspec_sqt_pc_snapshot_run` —— V 的图片入口，禁止静默复用旧图）
**前置门控**：同 V（G0/G1/S1 ✅；U ✅ 由 V 前置透传）。
**为什么必须先产图**：`yxspec_sqt_pc_visual_check` 只做比对不产图——快照侧图片由本步骤负责。
**开关**：`project/params.yaml: pc_visual.enabled`（false → 连同 V 一起跳过，标 `n/a`）。
**两条路径（必须显式选一条并在 `$PCDIR/v_snapshot_source.txt` 留痕，编排审查读它）**：

- **路径 A · 现产（默认）**：跑框架批跑入口，按 scenes × themes 循环产图归档到
  `<snapshot_dir>/<theme>/<exe>__<scene>__<n>.ppm`：
```
# scenes/themes 目录全部来自 params.yaml（pc_visual.themes / project/scenes/）；宿主工具详细契约见
# pc-verify SKILL references/sim-contract.md §4
yxspec_sqt_pc_snapshot_run { projectRoot: '{effective_path}', scenesDir: 'project/scenes', themes: ['default', 'theme_1', 'theme_2'], outDir: 'pc_verify_out/snap', out: '$PCDIR/snapshot_run.json', json: true }
# SNAP_RC = 宿主工具 rc；结果 JSON 落 $PCDIR/snapshot_run.json
```
  | SNAP_RC | 动作 |
  |---------|------|
  | 0 | 全部场景产图成功 → 步骤 3d |
  | 1 | 部分场景失败 → 失败清单入报告；**失败场景的 V 断言按 NO_BASELINE 处理**（不阻断其余场景进 3d） |
  | 2 | 配置错误（sim/exe/配方缺失）→ 报告并停（不进 fix） |

- **路径 B · 复用既有快照（例外，须同时满足并留痕）**：仅当 ①本轮修复未触及任何 UI 渲染路径
  （fix Context 中无 UI/样式/图片资源类文件，用 fix 涉及文件清单核验）且 ②既有快照 mtime **晚于**
  最近一次渲染路径文件的 git mtime。满足则写
  `echo "reused: <理由+快照 mtime+核验的文件清单>" > "$PCDIR/v_snapshot_source.txt"` 直接进 3d；
  **不满足仍复用 → V 结果无效**（比的是旧渲染，报告必须标 `stale_snapshot` 并视同 V 未执行）。

### 步骤 3d：V 像素断言（`yxspec_sqt_pc_visual_check`）
**前置门控**：U ✅ 且 G2 ✅ 且 G3 ✅（任一 ❌ → `⏭️ skipped_precondition_failed`；U 为功能链前置硬门禁，已由 G2/G3 前置透传）。
**开关**：`project/params.yaml: pc_visual.enabled`（false → 跳过，报告标 `n/a`；cache-only 验收 profile，见 pc-verify SKILL §A.7）。
**参数来源（全部 params.yaml 数据驱动）**：`pc_visual.spec.files`（**逐文件**调用——宿主工具 `spec` 单值）、`pc_visual.snapshot_dir`、`pc_visual.baseline_dir`、`pc_visual.baseline_strategy`、`pc_visual.themes`；sha-lock 经 `pc_visual_pitfalls.baseline_manifest.path`（`baselineManifest`，宿主工具读同目录 `.sha` sidecar 硬校验）。

> 快照前置：由**步骤 3d-0** 保障（现产或显式声明复用，`v_snapshot_source.txt` 留痕）；本步骤只消费。
> `snapshotDir` 统一传 `pc_visual.snapshot_dir` **快照根**（图按 `<root>/<theme>/` 归档，
> `yxspec_sqt_pc_visual_check` 顶层未命中自动下钻一级主题子目录——两种传法均可工作，统一传根口径）。
> 快照与基线均无命中 → NO_BASELINE（rc=1）→ 走基线受控更新路径。
```
# spec/snapshot/baseline/themes 全部从 project/params.yaml 读入（pc_visual.* 键），
# 禁止从旧项目或本文示例抄值——以下均为 params 键占位符，非具体值：
: "${PC_VISUAL_SPEC_FILES:?设置 PC_VISUAL_SPEC_FILES（params pc_visual.spec.files，空格分隔）}"
: "${PC_VISUAL_SNAPSHOT_DIR:?设置 PC_VISUAL_SNAPSHOT_DIR（params pc_visual.snapshot_dir，相对 platform_dir）}"
: "${PC_VISUAL_BASELINE_DIR:?设置 PC_VISUAL_BASELINE_DIR（params pc_visual.baseline_dir，相对项目根）}"
: "${PC_VISUAL_THEMES:?设置 PC_VISUAL_THEMES（params pc_visual.themes，空格分隔）}"
: "${PC_VISUAL_BASELINE_STRATEGY:?设置 PC_VISUAL_BASELINE_STRATEGY（params pc_visual.baseline_strategy）}"
: "${PC_VISUAL_BASELINE_MANIFEST:?设置 PC_VISUAL_BASELINE_MANIFEST（params pc_visual_pitfalls.baseline_manifest.path）}"
SPEC_FILES=($PC_VISUAL_SPEC_FILES)                       # 例形如 project/visual/idt_spec_*.yaml
SNAPDIR="$PC_VISUAL_SNAPSHOT_DIR"                         # 相对 platform_dir
BASEDIR="$PC_VISUAL_BASELINE_DIR"                         # 相对项目根
THEMES=($PC_VISUAL_THEMES)                               # 例形如 default theme_1 ...
# 逐 spec 调用（宿主工具 spec 单值）：
yxspec_sqt_pc_visual_check { spec: '<SPEC_FILES 逐项>', snapshotDir: '$SNAPDIR', baselineDir: '$BASEDIR', baselineStrategy: '$PC_VISUAL_BASELINE_STRATEGY', themes: ['<THEMES 逐项>'], baselineManifest: '$PC_VISUAL_BASELINE_MANIFEST', out: '$PCDIR/v_<spec-stem>.json' }
# 每个 spec 的 rc 取宿主工具退出码；V verdict = 所有 spec 文件 rc 的 AND；聚合产物 v_result.json 供报告读取
```
**判定**：

| V_RC | 语义 | 动作 |
|------|------|------|
| 0 | 全部 PASS / 无可比项(SKIP) | V ✅ → 步骤 4 |
| 1 | 存在 FAIL / NO_BASELINE / sha_lock_fail / CAPTURE_FAILED | 按 `deviation_class` 分流（见下） |
| 2 | 脚本错误 / 配置缺失 | 报告并停（不进 fix） |

**V 失败分流（非所有 V 失败都进 fix loop）**：
- `deviation_class == real_bug`（color/dominant 断言失败，代码逻辑变）→ 构造 failure_records（type `visual_fail`，visual_spec id + scene + 采样证据）进步骤 5 fix loop。
- `deviation_class == accepted`（text/字体演进）或 `sha_lock_fail` / `NO_BASELINE`（基线缺失/过期，坑 #22）→ **不进 fix loop**，标 `baseline_update`，走 baseline 受控更新（`yxspec_sqt_pc_visual_check { ..., refreshManifestSha: true }` + PR review），报告标 V 待人工。
- `CAPTURE_FAILED`（截图为空/全黑/全粉，坑 #29）→ 截图链路故障，重跑 V；连续失败报告并停。

### 步骤 3e：Req-Trace 三向追溯（`yxspec_sqt_pc_req_trace`）
**前置门控**：V ✅（全部 spec 文件通过）。V ❌ → `⏭️ skipped_precondition_failed`。
**开关**：`project/params.yaml: pc_visual.enabled` 且 `pc_visual.trace_3way`（false → 跳过，报告标 `n/a`）。
```
# spec 逐文件调用（宿主工具 spec 单值；req/scene/snapshot/baseline 目录与 V 同源 params）
BATCH = yxspec_swe_coding_batch { command: 'current-batch', root: '.' }
PCDIR=project/tasks/coding-$BATCH/verify-pc
: "${PC_VISUAL_SPEC_FILES:?设置 PC_VISUAL_SPEC_FILES（params pc_visual.spec.files，空格分隔）}"
SPEC_FILES=($PC_VISUAL_SPEC_FILES)
SNAPDIR="${PC_VISUAL_SNAPSHOT_DIR:?设置 PC_VISUAL_SNAPSHOT_DIR（params pc_visual.snapshot_dir）}"
BASEDIR="${PC_VISUAL_BASELINE_DIR:?设置 PC_VISUAL_BASELINE_DIR（params pc_visual.baseline_dir）}"
# 逐 spec 调用：
yxspec_sqt_pc_req_trace { reqDir: 'project/specs/sw-srs/', sceneDir: 'project/scenes/', spec: '<SPEC_FILES 逐项>', snapshotDir: '$SNAPDIR', baselineDir: '$BASEDIR', out: '$PCDIR/req_trace_<spec-stem>.json' }
```
**判定**：

| RC | 语义 | 动作 |
|----|------|------|
| 0 | 追溯链无断裂 | Req-Trace ✅ |
| 1 | 存在断裂（visual_spec 无 requirement 来源 / snapshot/baseline 缺失） | **不进 fix loop**——断裂项交给 review/triage 人工裁决（工具只做"读+汇表"），报告标 `broken` 列出 broken_chains |
| 2 | 输入缺失 | 报告并停 |

## 步骤 4：结果判定 → 修复
读 G1/S1/U/G2/G3/V 各组结果 + Req-Trace 追溯结论：
- **硬门禁组（G1/S1/G2/G3/V）**：全 passed → 步骤 6 收官门；任一 ❌ → fix loop。
- **报告组（U 失败、V `baseline_update`）**：不进 fix loop 队列构造——U 失败时 G2/G3/V 已整段
  `skipped_precondition_failed`，U 自身的 MISSING/不可修 SHIFTED **仅 `pc_pos_gate.escalation.enabled==true` 时**
  按 `escalation.failure_types`（`ui_pos_missing`/`ui_pos_shifted_unfixable`）构造 failure_records 入步骤 5；
  **escalation=false（默认）→ 本轮到此为止，报告"人工介入点"段列出未收敛屏，收官门不通过，等人工修 specs/fixmap
  或显式开 escalation 后重跑**（禁止空队列进 fix loop 空转耗轮次）。
- **报告组（V `baseline_update` / Req-Trace `broken`）**：不进 fix loop，报告标待 review/triage，不阻塞收官。
**崩溃定位**：进程以信号退出（139=SIGSEGV / 134=SIGABRT）时 `gdb -batch -ex "bt" --args ./{pc_sim.exe_name} → $PCDIR/crash.log`
（gdb 不可用或非可调试目标则跳过，不重跑、不阻塞）。Crash/链接失败根因分类见 references/crash-linker-triage-pc.md。
`out_of_pc_scope` 列报告不阻塞。

## 步骤 5：修复循环（委托 `yxspec_fix_loop`，hard_cap 默认 8）
```
yxspec_fix_loop { action: 'build-spawn-params', mode: 'verify_fix', failureRecordsJson: '$PCDIR/failures_round${N}.json', round: ${N}, resultDir: '$PCDIR/' }
# 输出落盘 $PCDIR/spawn_round${N}.json
# spawn yxspec-coding-worker（必加载 编码规则，修复范围限 verify_scope.dirs）
yxspec_fix_loop { action: 'process-results', mode: 'verify_fix', failureRecordsJson: '$PCDIR/failures_round${N}.json', workerResultsJson: '$PCDIR/worker_results_round${N}.json', round: ${N}, resultDir: '$PCDIR/' }
# 输出落盘 $PCDIR/round${N}_result.json
```
failure_records 构造（compile_error / crash / G2 smoke_fail / G3 assert_fail / V visual_fail 等 type）见 references/scope-classify-pc.md；G2/G3 用例失败以 `failed_cases` 为证据，V 仅 `deviation_class==real_bug` 才入队（accepted / sha_lock / NO_BASELINE 走 baseline 受控更新，不入 fix loop）。
读 `round${N}_result.json.next_action`：
`all_passed`→步骤 6；`halt_*`→report 失败；`continue`→收口 passed（`yxspec_swe_transition { ..., markSuccess: true }` + `yxspec_swe_submodule_commit { ..., prefix: 'Fixed' }`）+ 回步骤 2。

## 步骤 6：收官确认门（all_passed 强制重编重验）
重编 G0（`yxspec_sqt_pc_build_check { platform: '{win|linux}', projectRoot: '{effective_path}', json: true }` 全量重编）+ 重跑 G1/S1 + U/G2/G3/V/Req-Trace 对收口模块全量重验。任一 ❌（G1/S1/G2/G3/V）回步骤 5；U ❌ 按步骤 4 处置（escalation=false → 人工介入，不空转）；V `baseline_update` / Req-Trace `broken` 走 review/triage 不阻塞；全 ✅ → 完成。

## 完成条件
- 编译通过（`verify_scope.dirs` 范围内）+ G1 启动组（new/evolve）全通过 + S1 verdict==stable
- U 位置门禁（若开）：`u_pos_gate.json` result==passed（enabled:false 时标 skipped，不阻断功能链）
- G2 冒烟（若开）：`g2_result.json` result==passed，全部用例通过（U 不过时标 `skipped_precondition_failed`，整段不执行）
- G3 注入断言（若开）：`g3_result.json` result==passed，全部用例通过（U 不过时标 `skipped_precondition_failed`）
- V 像素断言（若开）：`v_*.json` 全 PASS/SKIP 且无 `baseline_update` 待人工（前置含 U ✅）
- Req-Trace（若开）：`req_trace_*.json` 无 broken（broken 项标 review/triage 不阻塞）
- 收官门全 ✅ 或达 hard_cap / verify_stuck

> 完成后由编排门禁 `yxspec_swe_gate_coding_verify { flow: 'verify-pc', gate: 'report' }` 放行，衔接 swe-coding-verify-pc-report。
