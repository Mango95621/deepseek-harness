---
name: pc-verify
description: PC 端运行时 + 功能 + 像素 验证（G0/G1/S1/U/G2/G3/V 六组，U 为功能链前置 UI 位置门禁——U 不过 → G2/G3/V 整段 skipped）。由 swe-coding-verify-pc-v2 编排调用；项目级差异全部由 project/params.yaml 数据驱动。
---

# PC 端全量模拟验证（pc-verify / 严格超集版）

> **本 skill 是 V3 默认 pc-verify 的严格超集**：覆盖原版 G0/G1/S1 三组，新增 G2（冒烟用例）、G3（注入断言）、V（像素断言）。**取代**而非扩展 V3 原版——禁止两者并存以避免双源不一致。
>
> 升级动机：V3 默认版的"4 项核心验证"（启动日志/进程稳定/GDB/crash 关键字）只能回答"进程能起+稳"，不能回答"功能是否实现"。本版接 SIM 自带的两套用例集（63 smoke + 67 inject-assert）+ 像素断言，把 PC 端从"启动验证"升级为"模拟测所有功能"。
>
> 排他约束：禁止并行维护两套 pc-verify。若需新增能力，必须扩本 skill 的子流程，而非旁置 `pc-verify-extended` 等孪生工具。

## 单一源分工（防双源漂移，强制）

PC 验证链同一契约**只允许在一处定义**，其余位置一律引用：

| 契约 | 唯一权威 | 其余位置 |
|------|---------|---------|
| 子流程语义 / 退出码表 / 判定逻辑 | **本 SKILL**（§1~§7） | 阶段 skill（plan/run/report）只写编排路由（进 fix loop / 停 / 报告），不重抄 RC 表 |
| **sim 侧实现契约**（G2/G3 环境变量与输出、`[DUMP]` 埋点、注入 API、截图约定） | **`references/sim-contract.md`** | 新项目照该页实现 sim 即可接入全链 |
| 脚本 CLI 参数面 | 各脚本 `--help` | SKILL 示例命令须与 `--help` 一致；改参数先改脚本 |
| 项目路径 / 开关 / 阈值 / 验证范围 | `project/params.yaml`（`pc_sim.*` / `pc_env.pull_specs` / `pc_sim.verify_scope` 等） | SKILL 只写"读 params 哪个键"，不写具体值 |
| 阶段产物门禁 / 批次目录 | `gate_coding_verify.py` + 编排命令 | 阶段 skill 前置产物段为软兜底描述 |

> 历史教训：`g2_smoke.json` vs `g2_result.json`、`trace_3way` 键位两处写法、`tools/pc-verify/SKILL.md` 过时镜像、
> v1/v2 双编排入口并存——均为双源抄写漂移产物（2026-09-07 清理）。新增/修改子流程时先改本 SKILL，再同步阶段 skill 的编排引用。

---

## 路径注入契约（本 SKILL 不定义脚本路径）

- 本 SKILL **只写语义**（子流程 / 退出码 / 判定逻辑），**不定义任何脚本路径**。
- 所有脚本调用统一经编排器（`swe-coding-verify-pc-v2`）注入的环境变量 **`${PCV_ROOT}`** 引用：
  `python "${PCV_ROOT}/<script>.py" ...`；`PCV_ROOT` = 已安装 `pc-verify` 技能的 `scripts/` 目录（teamai 拍平分发后的唯一权威载体；编排器按 `.claude/skills/pc-verify/scripts` 或 `.agents/skills/pc-verify/scripts` 解析注入）。
- **禁止**硬编码 `tools/pc-verify/` 相对路径或沿用 yxspec 仓根推导（脚本漂移会直接执行错版本）。
- 项目级差异（路径 / 开关 / 验收 profile）一律由 `project/params.yaml` 数据驱动，本 SKILL 不承载。

---

## 子流程总表

| 子流程 | 用途 | 验证组 | 脚本 | Step |
|--------|------|--------|------|------|
| `compile`   | PC 编译 | G0 | `pc_build_check.py` | 6 |
| `run`       | 启动 + 启动日志 + 进程稳定 | G1 + S1 | `pc_log_search.py` + `pc_run.py` | 7a |
| `pos_gate`  | UI 位置门禁·功能链前置硬门禁（渲染→检测→自动修复→收敛；U 不过 → G2/G3/V 整段 skipped） | U | `pc_pos_gate.py` | 7b |
| `smoke`     | 驱动 SIM 自带 63 个冒烟用例 | G2 | `pc_smoke_run.py --mode smoke` | 7c |
| `assert`    | 驱动 SIM 自带 67 个注入断言 | G3 | `pc_smoke_run.py --mode assert` | 7d |
| `visual`    | 像素级断言（cache → 像素 → baseline） | V | `pc_visual_check.py` | 7e |

子流程间依赖：

```
compile ──┬──→ run ──┬──→ pos_gate (U) ──┬──→ smoke (G2) ─┐
         │           │        │          │                ├──→ visual (V)
         │           │        │          └──→ assert (G3) ─┘   （全组 ✓ 才跑）
         │           │        │
         │           │        └── U 不过（任一屏未收敛）→ G2 / G3 / V
         │           │            全部 skipped_precondition_failed（整段不执行）
         │           │
         │           └──→ S1（run 内部）
         │
         └── 任何子流程失败 → 后续子流程 skipped_precondition_failed
```

---

## 1. compile — PC 编译（G0）

### 输入

- `platform`: `win` 或 `linux`
- `project_root`: 工程根目录
- `output_dir`: 结果输出目录（`project/tasks/coding-verify-pc/`）

### 流程

```bash
python "${PCV_ROOT}/pc_build_check.py" \
    --platform {platform} \
    --project-root {project_root} \
    --json \
    > {output_dir}/build_result.json
BUILD_RC=$?
```

### 退出码

| RC | result | 动作 |
|----|--------|------|
| 0  | `passed` | G0 通过，进入 run |
| 1  | `failed` | 编译错误 → 返回给 command 进入 fix loop |
| 2  | `toolchain_error` | 环境问题 → 向用户报告并停止 |

### 编译产物

| platform | 产物路径 |
|----------|---------|
| `win` | `<root_anchor>/sim/build/{exe_name}.exe` |
| `linux` | `<root_anchor>/sim/build/{exe_name}` |

> **路径由 params.yaml 的 `pc_sim.root_anchor` + `pc_sim.build_dir` + `pc_sim.exe_name` 推导**；非硬编码。

---

## 2. run — 启动 + 启动日志 + 进程稳定（G1 + S1）

### 2.1 启动进程

```bash
python "${PCV_ROOT}/pc_run.py" \
    --exe {exe_path} \
    --log-file {output_dir}/run.log \
    --pid-file {pid_path} \
    --timeout-start 15 \
    --daemon
```

启动失败处理：
- 15s 内进程退出且退出码 ≠ 0 → 返回 crash 信息给 command，进入 fix loop
- 可执行文件不存在 → 编译未通过，返回错误
- `pid_path` 来自 params.yaml `pc_sim.pid_path.{platform}`（Windows 避 `/tmp` 语义不一致）

### 2.2 G1 启动组

G1 关键词由 plan 阶段（swe-coding-verify-pc-plan）直接落盘为 `g1_keywords.txt`
（仅 `baseline_action ∈ {new, evolve}` 模块、去重）；run 阶段只消费：

```bash
python "${PCV_ROOT}/pc_log_search.py" \
    --log-file {output_dir}/run.log \
    --keywords-file {output_dir}/g1_keywords.txt \
    --timeout 30 \
    --json \
    > {output_dir}/g1_result.json
```

判定：

| RC | 语义 | 动作 |
|----|------|------|
| 0  | 全部命中 | G1 VP 全 ✅ |
| 1  | 超时但部分命中 | matched → ✅；missing → ❌ 进 fix loop |
| 2  | 进程已退出 | G1 VP 标 ⚠️ crash，进 fix loop |
| 3  | 日志无输出 | G1 VP 标 ⚠️ silence，进 fix loop |

### 2.3 S1 进程级看门狗

**前置**：G0/G1 必须全 ✅；任一 ❌ 跳过（`⏭️ skipped_precondition_failed`）。

**S1 软词豁免**（`pc_run.py:_SOFT_KEYWORDS` + `_NEGATION_HINTS`）：
- 软词 `FATAL/panic/corruption` 必须整词 + 否定上下文豁免
- 业务日志"no fatal error" / "heap corruption check passed" / "no panic in queue" 不误杀

**S1 默认参数**（可通过环境变量覆盖）：

| 参数 | 默认 | 环境变量 |
|------|------|----------|
| `--duration` | 120s | `VERIFY_S1_DURATION` |
| `--check-interval` | 10s | `VERIFY_S1_CHECK_INTERVAL` |

```bash
python "${PCV_ROOT}/pc_run.py" \
    --pid-file {pid_path} \
    --log-file {output_dir}/run.log \
    --monitor \
    --duration ${VERIFY_S1_DURATION:-120} \
    --check-interval ${VERIFY_S1_CHECK_INTERVAL:-10} \
    > {output_dir}/s1_stability.json
```

判定：

| RC | verdict | 动作 |
|----|---------|------|
| 0 | stable | S1 VP 标 ✅ |
| 1 | unstable | S1 VP 标 ❌，进入 fix loop |

### 2.4 停止进程

```bash
python "${PCV_ROOT}/pc_run.py" --pid-file {pid_path} --stop
```

### 2.5 返回 G1+S1 结果

```json
{
  "g1": {"result": "passed|partial|crashed|silence", "matched": [...], "missing": [...]},
  "s1": {"result": "stable|unstable|skipped_precondition_failed"}
}
```

### 2.6 注入链路参考（G2/G3 用例可直接调用）

注入通道 / 注入 API / manual_inject 快捷命令属 **sim 侧契约**，唯一汇总源见
`references/sim-contract.md` §3；sim 侧协议栈细节（如 BLE 独立协议栈）随项目实现，不在本 SKILL 承载。

---

## 3. pos_gate — 冒烟前 UI 位置门禁（U）

### 输入

- `project_root`（被测项目根 = app_src）
- 全部由 `project/params.yaml: pc_pos_gate` 节数据驱动：`enabled`、`screens[]`、`specs_dir`、`adapter`、`detect`、`tol`、`iters`、`fix`、`apply`、`timeout_s`、`escalation`
- 每屏规格 + fixmap（一一对应）：`<specs_dir>/<screen>.json` + `posgate/fixmaps/<screen>.yaml`

### 流程

```bash
python "${PCV_ROOT}/pc_pos_gate.py" \
    --project-root {project_root} \
    --report-dir {output_dir}/pos_gate \
    --json \
    > {output_dir}/u_pos_gate.json
```

### 门禁语义

**门禁不过（任一屏未收敛）→ G2 冒烟、G3 注入断言、V 像素断言整段不执行**，全部标记 `skipped_precondition_failed`——U 是功能链（smoke / assert / visual）的统一前置硬门禁（G2 与 G3 两套用例集彼此仍独立，但都以 U 放行为前置）。

底层机制（复用 ui-autotune 六阶段闭环，WSL 内执行，独立于冒烟运行——`SIM_SMOKE=1` 会禁用 manual_cmd 队列）：

| 维度 | 说明 |
|------|------|
| 检测通道 | LVGL 对象树 `[DUMP]`（权威坐标）+ 像素兜底（`detect: lvgl\|pixel`） |
| spec 来源 | **唯一真值 = parsed_ui_ue 双树**（生成器 `ui-autotune/ui_pos_spec_from_manifest.py --uiue-root <parsed_ui_ue> --screen-map <ui_pos_screen_map.json>`：坐标=manifest.json 机读值、期望文本=ue md、shared→optional）；`ui_pos_spec.py --positions-md` 为兼容旧轨（弃用前过渡）；DUMP 反向生成 spec 禁止（仅限校验用途）——纪律见 `references/sim-contract.md` §2.1 |
| 渲染配方 | 数据驱动 `pc_sim/scripts/ui_autotune_screens.yaml`（每屏 env + steps 序列） |
| 修复 | fixmap 驱动改码（macro/align）→ 重编译 → 重检测收敛 |
| 收敛判定 | `ui_pos_diff.py`：SHIFTED=0 且非 optional MISSING=0 |
| 升格 | MISSING / 修不掉的 SHIFTED → `escalation.failure_types` → coding-fix-loop |

### 退出码

| RC | 语义 | 动作 |
|----|------|------|
| 0  | 全部屏收敛（或 `enabled:false` → skipped） | U ✅ → 进入功能链（smoke → assert → visual） |
| 1  | 有屏未收敛（SHIFTED>0 或 MISSING>0） | U ❌ → G2/G3/V 全部 `skipped_precondition_failed`（整段不执行）；SHIFTED 自动修回，剩余 MISSING/不可修 SHIFTED 升格 coding-fix-loop（escalation 开关） |
| 2  | 配置错误（engine/adapter/specs_dir/spec 缺失） | 报告并停 |

### 产物

- 逐屏：`<report_dir>/<screen>/report.md` + `deviations.json`（`report_dir` 默认 `<project_root>/project/tasks/coding-verify-pc/pos_gate/`；编排器应显式传 `$PCDIR/pos_gate` 落批次目录）
- 编排总结果 `pos_gate.json`：`{"group":"U","result","screens":[{"screen","result","shifted","missing",...}],"summary","escalation","reason"}`

### 判定

- `enabled:false` → skipped（rc 0，不阻断功能链）
- 全部屏 `result==passed` → passed
- 任一屏 `result∈{unconverged, config_error}` → failed / config_error（按 rc）

---

## 4. smoke — 冒烟用例集（G2）

### 输入

- `project_root`
- `mode`: 固定 `smoke`
- 可选 `--exe` / `--timeout` / `--log-file`

### 流程

```bash
python "${PCV_ROOT}/pc_smoke_run.py" \
    --mode smoke \
    --project-root {project_root} \
    --json \
    > {output_dir}/g2_result.json
```

底层机制：

| 维度 | 说明 |
|------|------|
| 环境变量 | 由 `params.yaml:func_suites.smoke.env` 注入（sim 侧环境变量协议见 `references/sim-contract.md` §1.1） |
| 用例来源 | SIM 工程编译时编入的用例集（条目内容随项目；示例项目 现状 63 条） |
| 断言手段 | cache 值 + LVGL 对象树文本 + 出站抓包（**不是 G1 那种日志关键词**） |
| 收口 | **退出码 = 失败用例数**（sim 侧输出契约见 `references/sim-contract.md` §1） |

### 退出码（pc_smoke_run.py 对编排器暴露的 RC）

| RC | 语义 | 动作 |
|----|------|------|
| 0  | 全部通过 | G2 ✅ |
| 1  | 有用例失败 | G2 ❌ → fix loop |
| 2  | 配置错误（exe 缺失 / sim 目录不存在） | 报告并停 |
| 3  | 超时（用例集未在 `timeout_s` 内跑完） | 报告并停 |

### 三者取严判定

```python
exit_says_fail = rc != 0      # sim 退出码 = 失败数
log_says_fail = failed > 0    # 日志汇总行解析失败数
no_cases = total == 0          # 防空集（最危险的空集恒真漏检）
fatal = scan_fatal_keywords(log)  # SIGSEGV/SIGABRT/0xC0000005 等
ok = not (exit_says_fail or log_says_fail or no_cases or fatal)
```

任一指示失败即判失败。

### 已知风险

> **JSON 行通道（已落地）**：`pc_smoke_run.py` 解析为**双通道**——SIM 追加输出 JSON 行时走结构化解析；
> SIM 未升级时自动回退 regex 兜底历史二进制。JSON 行 / 人类可读行的具体格式契约唯一汇总源见
> `references/sim-contract.md` §1.3/§1.4。
>
> **剩余风险（已降级）**：仅历史 SIM 二进制仍依赖 regex 强耦合。若 SIM 改 printf 格式且**尚未**输出 JSON 行，
> 双通道均 miss → 按"三者取严"判失败，且 reason 明确提示 **"疑似 SIM 输出格式变更（JSON/regex 双通道均未命中）"**
> ——把静默漂移变为可诊断漂移。

---

## 5. assert — 注入断言集（G3）

### 流程

```bash
python "${PCV_ROOT}/pc_smoke_run.py" \
    --mode assert \
    --project-root {project_root} \
    --json \
    > {output_dir}/g3_result.json
```

### 与 G2 的区别

| 维度 | G2 smoke | G3 assert |
|------|----------|-----------|
| 触发 | 环境变量协议（sim-contract §1.1） | 环境变量协议（sim-contract §1.1） |
| 用例数 | 项目自编功能用例集 | 项目自编注入断言集 |
| 断言类型 | 业务断言 | 6 类断言表达式（sim-contract §1.5） |
| 用例来源 | SIM 内部 case_swr_* | `inject_assert.txt` 文本驱动（路径 = params `func_suites.assert.spec_file`） |

两者**互斥**（不同环境变量），但共享同一脚本（`--mode` 切换）。

### 退出码（同 G2）

---

## 6. visual — 像素级断言（V）

### 输入

- `spec`: idt_spec yaml 列表（`project/visual/idt_spec_*.yaml`，笛卡尔积覆盖 themes×状态）
- `snapshot_dir`: sim 截图目录（`SIM_SNAPSHOT=1` 产物）
- `baseline_dir`: `project/visual/baseline/`
- `baseline_strategy`: `frozen`（默认） / `auto-update`（仅 CI）

### 流程

```bash
python "${PCV_ROOT}/pc_visual_check.py" \
    --spec {spec_files} \
    --snapshot-dir {snapshot_dir} \
    --baseline-dir {baseline_dir} \
    --baseline-strategy frozen \
    --themes default theme_1 theme_2 \
    --out {output_dir}/v_visual.json
```

### 退出码

| RC | 语义 |
|----|------|
| 0  | 全部 PASS / 无可比项 (SKIP) |
| 1  | 存在 FAIL / **NO_BASELINE / baseline_sha_lock_fail** |
| 2  | 脚本错误 / 配置缺失 |

### 断言机制

- **bbox 裁剪** → 主导色采样 + 颜色比对 + 文本采样 + flash 周期再采样
- **flash 周期**：周期内连续截 N 张取 max/min 覆盖 on/off 相位（坑 #25）
- **OCR**：EPMP 9 区域精确匹配（推荐，避坑 #26 "已/巳"误判）/ tesseract 兜底
- **PPM→PNG**：默认 stdlib 解析（坑 #19/#28，不依赖 PIL 版本）

### **🔒 baseline sha-lock（硬校验）**

`params.yaml:pc_visual_pitfalls.baseline_manifest.sha_locked=true` **不再只是声明**。`pc_visual_check.py` 在比对前：

1. 计算 `baseline_dir/baseline_manifest.json` 自身的 sha256
2. 与 `params.yaml:pc_visual_pitfalls.baseline_manifest.lock_sha` 比对
3. 不匹配 → 整体视觉断言 FAIL（rc=1）

**唯一允许的 baseline 更新路径**：

```bash
# 1. 改 baseline 后更新 manifest 的 sha
python "${PCV_ROOT}/pc_visual_check.py" \
    --refresh-manifest-sha \
    --baseline-dir project/visual/baseline/ \
    > project/visual/baseline/baseline_manifest.json.new

# 2. PR + review 走 git diff → merge 后才进生产 CI
git add project/visual/baseline/
git commit -m "Updated:visual baseline (sha xxx→yyy) — 由 PR #xxx 审批"
```

### 新项目首跑建基线 SOP（绿灯自冻结，无人审图路径）

新项目没有冻结基线时，首跑 V 的预期结果就是 `NO_BASELINE`（rc=1，标 `baseline_update` 待人工，
**不阻塞收官门**）——这不是失败，是流程内的建基线步骤。语义前提：V 的判定是
**spec 内联期望值逐条采样**（`expect.color_rgb/dominant_pixel`），基线图仅作快照缺失时的兜底 +
manifest 锁定对象，**日常判定不 diff 基线整图**。因此建基线不需要"人工对照设计稿"：

1. 首跑功能链全绿（G0/G1/S1/U/G2/G3 全 passed）→ 该轮 sim 快照视为可信渲染；
2. 快照原样落位基线目录（保持 `<exe>__<scene>__<n>.ppm` 命名与主题目录结构）：
   `cp -r <snapshot_dir>/<theme>/ project/visual/baseline/<theme>/`；
3. `--refresh-manifest-sha` 生成 sha-lock（脚本自动，无人工成本）；
4. 重跑 V → 全 PASS，基线冻结完成；从第二次运行起 V 才做回归检测（"和上次比变没变"）。

**初始正确性不由 V 负责**：画得对不对由 U specs（位置）+ idt_spec 内联色值 +
G3 `pixel:x:y:R:G:B` 抽样断言覆盖，写多少覆盖多少；首冻版本若本身有错而断言网未拦住，
错误会在首次被人工看到时经上述受控更新路径换基线（损失"发现得晚"，流程不崩）。
**禁止**用 UI/UE 设计稿 PNG / 真机截图 / 旧项目 ppm 直接充当基线（格式 P6-only + 渲染语义不符，
坑 #30）。

### 已知坑（已沉淀在 params.yaml）

- **坑 #22** 基线过期：sha-lock 防"每次 PC 全绿都重新抓基线"自我洗白
- **坑 #23** bbox 越界：必须用相对坐标 + 锚点
- **坑 #24** TTF fallback：bbox 内含动态文本必须显式标 `font_ttf: "..."`
- **坑 #25** flash 抖动：sample_count=3 + interval_ms=100 + max_min 策略
- **坑 #26** OCR 误判：epmp9 推荐（9 区域 EPMP）
- **坑 #27** 多主题笛卡尔积：`themes × states` 必须全覆盖
- **坑 #28** PPM 编码差异：默认 stdlib ppm 解析，避免 PIL 版本抖动
- **坑 #29** 截图为空（黑/粉）：98% 像素命中 all_black/all_pink → 重跑

---

## 编排总结果

汇总六组返回给 command，供写入验证计划与报告：

```json
{
  "g0": {"result": "passed|failed|toolchain_error", "error_count": 0},
  "g1": {"result": "passed|partial|crashed|silence", "matched": [...], "missing": [...]},
  "u":  {"result": "passed|failed|config_error|skipped", "screens": [{"screen": "...", "result": "...", "shifted": N, "missing": N}], "escalation": [...]},
  "g2": {"result": "passed|failed|config_error|timeout|skipped_precondition_failed", "passed": N, "failed": N, "total": 63, "failed_cases": [...]},
  "g3": {"result": "passed|failed|config_error|timeout", "passed": N, "failed": N, "total": 67, "failed_cases": [...]},
  "s1": {"result": "stable|unstable|skipped_precondition_failed"},
  "v":  {"result": "passed|failed|config_error|sha_lock_fail", "pass_count": N, "fail_count": N, "skip_count": N},
  "summary": {"passed": N, "failed": N, "skipped": N}
}
```

---

## 工具文件清单（scripts/）

> **🚨 权威性声明（teamai 分发版）**：本技能包 `scripts/` 目录（即 `PCV_ROOT`，经 teamai-demo 分发）是**唯一权威载体**。`<yxspec 仓根>/tools/pc-verify/` 为框架仓源（维护入版处），运行时一律经 `PCV_ROOT` 引用已安装脚本，禁止直接调 yxspec 仓内路径（双源漂移会执行错版本）。新增/修改脚本先改框架仓 `tools/pc-verify/`，再经本技能包重新导出分发。

| 脚本 | 版本 | 职责 |
|------|------|------|
| `pc_build_check.py` | - | PC 编译（make win / make test，gcc 错误解析） |
| `pc_run.py` | - | 进程启动（daemon）/ 监控（monitor）/ 停止 + crash 关键字 + 软词豁免 |
| `pc_log_search.py` | - | 日志关键词搜索（增量 / 超时 / crash 检测） |
| `pc_pos_gate.py` | - | 冒烟前 UI 位置门禁（U）：逐屏跑 ui_pos_loop.sh 收敛 + 结果聚合 |
| `pc_smoke_run.py` | - | 驱动 SIM smoke (G2) / inject-assert (G3) 用例集 |
| `pc_visual_check.py` | v2.0.0 | 像素断言 + baseline sha-lock + flash 周期 + OCR |
| `pc_snapshot_run.py` | - | V 快照产制入口（scenes×themes 批跑产图归档；run skill 步骤 3d-0 消费） |
| `pc_assert_audit.py` | - | 用例断言强度静态审计（识别零断言假通过） |
| `crash_signature.py` / `spec_loader.py` | - | 共享库：crash 判定同源 / idt_spec 同源解析 |
| `init_pc_verify.sh` | - | 新项目 params.yaml 初始化（4 必改 + 目录结构 + 六组骨架段） |
| `pc_migrate_check.py` | - | 新项目迁移/接入自检（params schema + 六组前置物存在性，输出缺项清单） |
| `check_params_compat.py` | - | params.yaml 硬 schema 校验（V3 兼容 + 超集扩展） |
| `_smoke_test.sh` | - | 工具链自检（8 步：--help 面 + schema + sha-lock 正反向） |

---

## 与 V3 swe-coding-verify-pc-v2 的接口契约

### Step 6（compile）— **不变**

调用路径 `scripts/pc_build_check.py` 不变；超集替换不破坏现有调用。

### Step 7（run）— **拆为 7a/7b/7c/7d/7e**

旧编排器只调 7a → run；升级后编排器串行调 7a→7b→7c→7d→7e。

| 旧版（V3 默认） | 新版（本 skill） |
|----------------|-----------------|
| Step 6 compile | Step 6 compile |
| Step 7 run（仅 G1+S1） | Step 7a run（向后兼容旧版行为） |
| （无） | Step 7b pos_gate（U） |
| （无） | Step 7c smoke（G2） |
| （无） | Step 7d assert（G3） |
| （无） | Step 7e visual（V） |

**编排器兼容策略**：`swe-coding-verify-pc-v2` 检测 `params.yaml:func_suites.{smoke,inject_assert}.enabled` 决定是否跑 7c/7d；检测 `params.yaml:pc_visual.enabled` 决定是否跑 7e；检测 `params.yaml:pc_pos_gate.enabled` 决定是否跑 7b（U 门禁）。**全部为 false 时与 V3 默认行为完全一致**（向后兼容）。

---

## 与 V3 默认 pc-verify 的差异速览

| 维度 | V3 默认 | 本 skill（超集版） |
|------|---------|------------------|
| 验证组 | G0 / G1 / S1 | **G0 / G1 / U / G2 / G3 / S1 / V** |
| 业务覆盖 | 启动日志关键词 | **63 smoke + 67 inject-assert + 像素断言** |
| 反馈粒度 | 通过/失败 | **逐用例 verdict + 失败原因 + crash context** |
| 场景编排 | 无 | **scenes/*.yaml（15 个）注入帧 + 期望断言 + 快照** |
| 像素断言 | 无 | **bbox + 主导色 + flash + OCR + baseline sha-lock** |
| 工程坑应对 | 4 项 | **30 项** (defender/lvgl/ppm/ocr/...) |
| baseline 锁机制 | 无 | **真 sha-lock 校验** |
| 编排入口 | skill 全仓共用 | **同（覆盖替换）** |

---

## §A.7 决策点：cache-only vs cache+pixel（guide 角色分工图）

| 项目验收层级 | 工具链 | `project/params.yaml` | 验收 |
|---|---|---|---|
| **"cache 对就行"**（数据错了为主）| G0 + G1 + S1 + 462 断言全绿 | `pc_visual.enabled: false` + `acceptance_profile: cache_only` | cache 链路全绿即可 |
| **"必须视觉等价"**（OTA 后真机发现 UI 白屏过）| cache 链路 + `pc_visual_check.py` | `pc_visual.enabled: true` + `acceptance_profile: cache_plus_pixel` | cache 链路全绿 + 像素断言全绿 + 主题×状态笛卡尔积全绿 + 真机交叉验证 |

> **判断依据**（guide §A.7）：项目历史"OTA 后真机 UI 白屏过" → §A 必做；"cache 数据错了为主" → cache 链路足够。

---

## 项目初始化

新建/迁 yxspec 项目时，运行：

```bash
bash tools/pc-verify/init_pc_verify.sh <project> [root_anchor]
# 例：bash tools/pc-verify/init_pc_verify.sh <project>
```

自动生成 `project/params.yaml`（含 4 项必改 + `pc_sim.*` + `pc_visual.*` + `pc_platform.*` + `pc_visual_pitfalls.*` 全字段），并创建 `project/{visual/baseline,visual/snap,visual/specs,changes,inputs/parsed,cmd_id_map}` 目录结构。

---

## 验证组定义

| 组 | 含义 | 等待 | 关键词 / 信号来源 |
|----|------|------|---------------------|
| G0 | 编译通过 | N/A | 编译产物存在即通过 |
| G1 | 启动/初始化（仅 `baseline_action ∈ {new, evolve}` 模块） | 30s | VP 计划 G1 关键词 |
| U  | UI 位置门禁（冒烟前：每屏渲染→检测→自动修复→收敛） | 每屏 timeout_s（默认 600s） | `pc_pos_gate.py` verdict + `[DUMP]` LVGL 对象树 / `deviations.json` |
| G2 | 冒烟功能用例（CAN/BLE/BT/MMI/SWR/联动） | 用例集自退（默认上限 600s） | `SIM_SMOKE` 退出码 + `[SMOKE]` 逐用例行 |
| G3 | 注入断言用例（cache:N=V / speed / battery / top / pixel） | 默认 600s | `SIM_INJECT_ASSERT` 退出码 + `sim/inject_assert.txt` |
| V  | 像素断言（bbox + flash + OCR + baseline sha-lock） | spec 条目数 × 帧采样 | `pc_visual_check.py` verdict + baseline `.sha` sidecar |
| S1 | 进程级看门狗 | 120s（`VERIFY_S1_DURATION` 可覆盖） | `os.kill(pid, 0)` 进程存活 |

---

## 强制约束

- ✅ **禁止并行维护两套 pc-verify**：本 skill 是 V3 默认版的严格超集，必须**覆盖**而非并存。
- ✅ **禁止修改 tools/pc-verify/*.py 内业务逻辑**：所有项目特异性由 `project/params.yaml` 驱动；脚本改动需走 review + 自动审查协议。
- ✅ **禁止对 pc_run.py 加 --parallel**：并行调用导致 cache 状态串扰（跨场景假失败），参见 params.yaml §3.3 + §五 坑 #5。
- ✅ **禁止用真机截图当 PC 基线**（坑 #30）：真机色温/伽马/字体抗锯齿策略与 PC 不同，必须冻结策略。
- ✅ **需求驱动的根因修复，禁止假通过**（2026-09-07 嵌入）：六组任一 FAIL 进修复前，先按
  PRD/需求规格（`project/inputs/baselines/`）> 协议契约（`project/specs/protocols/`）>
  UI/UE 设计坐标 > 实现现状 的优先级确认正确行为；修复=改代码符合真理源。
  禁止：改断言期望/放宽 tolerance/跳过用例/mock 被测路径/静默改 spec 期望——详见
  swe-coding-verify-pc-run 顶部与 coding-fix-loop「修复纪律」。
