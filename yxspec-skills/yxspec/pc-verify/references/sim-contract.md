# PC Twins sim 契约 — 新项目 sim 接入 pc-verify 的实现清单

> **用途**：pc-verify 六组验证中，G1/S1 之外的组都依赖**被测项目自带的 PC sim 实现若干契约**。
> 新项目（无论什么架构）照本页实现 sim 侧，即可接入 pc-verify 全链，框架侧零改动。
> 本页是这些契约的**唯一汇总源**；pc-verify SKILL 正文涉及 sim 侧实现时引用本页，不再重复。

## 契约总览（按验证组）

| 验证组 | sim 侧必须实现 | 缺失后果 |
|--------|---------------|---------|
| G0 | 可在 PC 编译的构建入口（make/cmake target 由 params.yaml `pc_sim.target` 声明） | G0 无法执行 |
| G1/S1 | 正常启动 + 日志输出（关键词由 VP 派生，无格式要求） | G1/S1 无法执行 |
| U | LVGL 对象树 `[DUMP]` 埋点（§2） | U 无法执行 → G2/G3/V 整段 skipped |
| G2/G3 | 用例套件 + 环境变量协议 + 退出码语义 + JSON 行输出（§1） | G2/G3 无法执行 |
| G3 | `manual_inject` 注入 API / `inject_assert.txt` 文本协议（§3） | G3 无法执行 |
| V | `SIM_SNAPSHOT=1` PPM 截图（§4） | V 无法执行 |

---

## §1 G2/G3 用例套件协议

### 1.1 环境变量（由 pc_smoke_run.py 按 params.yaml `func_suites.*.env` 注入）

| 环境变量 | 含义 |
|---------|------|
| `SIM_SMOKE=1` | 进入 G2 冒烟用例模式（**注意**：会禁用 manual_cmd 队列——U 门禁依赖该队列，故 U 与 G2 不能同进程并发） |
| `SIM_INJECT_ASSERT=1` | 进入 G3 注入断言模式 |
| `SIM_AUTO_EXIT=1` | 用例集跑完后进程自退出（退出码 = 失败用例数） |
| 项目自定义（如 `SIM_GEAR`） | 场景选择，经 params.yaml `func_suites.*.env` / `pc_sim.run_env` 透传 |

### 1.2 退出码语义（三者取严的第一严）

```
退出码 = 失败用例数。0 = 全部通过；>0 = 有失败；进程被 timeout_s 杀死 = 全组超时失败。
```

### 1.3 人类可读输出（每用例一行 + 汇总一行）

```
[SMOKE] 12/63 [FC15 胎压] xxx : PASS
[ASSERT] 1/67 [CAN:info:0] any[any=0,exp=0] : PASS
```

### 1.4 JSON 行输出（推荐，结构化解析优先通道）

在每条人类可读行之后**追加**一行 JSON（pc_smoke_run.py 双通道：JSON 优先，regex 兜底历史格式；
两通道均未命中 → 判"疑似 SIM 输出格式变更"失败）：

```json
{"type":"smoke_case","idx":12,"total":63,"name":"FC15 胎压(CAN帧)","result":"PASS","msg":""}
{"type":"smoke_summary","passed":63,"failed":0,"total":63}
{"type":"assert_case","idx":1,"name":"CAN:info:0","result":"PASS","msg":"any[any=0,exp=0]"}
{"type":"assert_summary","passed":67,"failed":0,"total":67}
```

### 1.5 G3 用例源（params.yaml `func_suites.assert.spec_file`，相对运行 cwd）

`inject_assert.txt` 文本驱动，每行一条：`<注入命令> | <断言表达式>`。断言类型 6 类：

| 类型 | 语法 |
|------|------|
| cache 断言 | `cache:N=V` |
| 车速 | `speed=V` |
| 电量 | `battery=V` |
| 界面文本 | `top:N=V` |
| 像素 | `pixel:x:y:R:G:B[:tol]` |
| 页面 | `page` |

---

## §2 U 门禁：LVGL 对象树 DUMP 埋点

pc_pos_gate / ui-autotune 的检测通道默认 `lvgl`（像素兜底）。sim 在收到 `DUMP` 命令时输出对象树，
**格式以 示例项目 实现（pc_sim/test/inject/sim_manual.c）为权威样例**：

```
[DUMP] BEGIN
[DUMP] <x> <y> <w> <h> <class> [src="<img_src>"] [text="<label>"]
[DUMP] <x> <y> <w> <h> <class> [text="<label>"]
...
[DUMP] END
```

硬性要求（解析端 ui_pos_detect.py 依赖）：

- **必须包在 `[DUMP] BEGIN` / `[DUMP] END` 之间**：解析端只取**最后一个完整段**（island 屏重复渲染 /
  重试补投会多次打印，取末段防串屏）；段内行格式为 4 个整数（x y w h，屏幕**绝对坐标**）+ class 名 +
  可选 `src=` / `text=` 引号字段。
- **原子一次性输出**：缓冲后单次 fwrite（stdbuf 行缓冲下逐行 printf 会与渲染输出交错，撕裂段会被丢弃）。
- 命令通道：sim 每帧轮询 `manual_cmd.txt`（或等价机制）消费 `DUMP` 命令。
- 每屏的期望位置在项目资产 `posgate/specs/<screen>.json` 声明；偏差自动修复走 `posgate/fixmaps/<screen>.yaml`。
- 渲染配方：项目资产 `pc_sim/scripts/ui_autotune_screens.yaml`（每屏 env + steps 序列）。
- 非 LVGL 的 UI 栈：U 组不适用（需改用 `detect: pixel` 并重写检测适配器——属于框架扩展，不在本契约内）。

### §2.1 spec 来源纪律（强制）：UI/UE 设计坐标是唯一正路，DUMP 反向仅限校验

spec 的 `expected` 坐标**必须源于 UI/UE 设计意图**，否则 U 门禁退化为回归检查而非验收：

| 途径 | 语义 | 用途 |
|------|------|------|
| `uiue-parse` 产物 → `ui_pos_spec.py --positions-md UE_*.md` → spec | **验收**：渲染结果 vs 设计稿 | **唯一正规建 spec 途径**（新项目强制） |
| 手写 spec（坐标从设计稿量取） | 验收 | 允许（小屏/无 UE 笔记时） |
| sim `[DUMP]` 实测坐标 → 反向生成 spec | **回归**：这次渲染 vs 上次渲染 | **禁止用于建 spec**；仅允许两种用途：① 校验——跑一遍比对 UE 期望 vs 实际渲染的系统性偏移，人工裁决修实现还是修期望；② fixmap 调试辅助 |

为什么禁止（示例项目 实证教训）：DUMP 反向冻结 = "现状即期望"——实现一开始就偏 20px，冻结后它就成了
"正确答案"，实现错误被固化为基线**原样流到真机**（示例项目 的 12 屏 spec 即 `_tmp_gen_spec.py`
从 DUMP 反向冻结的历史捷径产物，文件名自称 _tmp_）。

新项目落地顺序：`uiue-parse`（38 屏 UI 图 + 绝对坐标素材链）→ `ui_pos_spec.py --positions-md` 建
spec → 首轮跑 U 必然有系统性 SHIFTED（UE 视觉坐标 ≠ LVGL 容器布局推导坐标，天然有差）→ 逐元素
裁决"修实现（fixmap 映射坐标宏）/ 修期望（spec 校正）"→ 收敛后 U 才是真正的验收门。
存量项目已用反向 spec 的：不推倒，按屏抽样比对 UE 期望 vs 现状，偏差大的屏渐进切换。

## §3 G2/G3 注入面（项目自定义，非标准契约）

注入 API 完全随项目通信矩阵定义，**本节只约定能力边界，不约定 API 名**（下表为 示例项目 现状示例，
换项目即作废重写）：

| 能力要求 | 示例项目 示例 | 说明 |
|---------|--------------|------|
| 字节流注入（喂真实接收状态机） | `sim_uart3_feed_bytes()` | 核心能力：G3 的 cache 断言依赖"注入帧 → 协议解析 → cache"全链真实贯通 |
| 加密帧注入 | `sim_uart4_inject_plaintext_packet() / _encrypted_packet()` | 有加密协议的通道需要明文/密文两种入口 |
| 总线信号注入 | `sim_can_inject_*()` 30+ | speed/soc/gear/tire/lights/clock/defense… |
| manual_inject 快捷命令 | `U3: <hex>` / `BLE:bind` / `CAN:speed:600` | 文本驱动 G3 用例的注入命令面（`inject_assert.txt` 引用） |

> **验收口径**：能从"注入字节/帧"到"业务 cache/UI 状态"全链贯通，否则 G3 断言写不出来。
> 快捷命令表建议在 sim 侧 README 同步维护；`inject_assert.txt` 的断言表达式语法
> （cache/speed/battery/top/pixel/sim/soh/tire 等）见项目 `func_suites.assert.spec_file` 文件头注释。

## §4 V 像素断言：截图契约

**产图入口（框架侧已补齐，2026-09-07）**：`tools/pc-verify/pc_snapshot_run.py` —— run skill
步骤 3d-0 调它按 scenes × themes 批跑产图。机制：复用项目侧 ui-autotune 适配器（bash 内
source 后调 `autotune_snapshot <screen> <out>`，导航/抓帧能力来自渲染配方
`ui_autotune_screens.yaml`），产物经 `pc_sim/snap_staging/` 中转后由工具归档。要点：

- **归档命名**：`<out-dir>/<theme>/<exe_name>__<scene>__<n>.ppm`（exe_name 取 params
  `pc_sim.exe_name`；scene = project/scenes/*.yaml 的 scene_id；n 为帧序号，flash 断言取同
  scene 多帧，`--frames` 控制）。
- **主题维度如实降级**：项目 sim 有主题切换入口时经 `--theme-env <键名>`（如 `SIM_THEME`）
  逐主题透传重跑；**无入口时非首主题 `skipped_no_theme_entry`**（如实报告，禁止复制首主题图
  冒充多主题——示例项目 现状即无入口，v1 只采 on 态见 params `themes_cartesian` 注释）。
- **Windows 主机必传 `--wsl <发行版>`**：适配器/sim 需 WSL bash（Windows python 的 `bash`
  是 Git Bash——无 /mnt 语义、跑不了 sim ELF，实跑踩坑）。Linux 主机直跑。
- 消费端（`pc_visual_check.py`）只比对不产图；快照新鲜度由 run skill 步骤 3d-0 的
  现产/显式复用留痕机制保障（`v_snapshot_source.txt`）。
- `SIM_SNAPSHOT=1`（sim_main.c 快照模式）只产固定名 `sim_snapshot*.ppm`，与本契约无关，
  仅用于人工调试。
- 截图为空/全黑/全粉 → V 组按 `CAPTURE_FAILED` 处理（重跑，连续失败报告并停）。

## §5 接入自检（新项目接好后跑一遍）

```bash
bash tools/pc-verify/_smoke_test.sh          # 框架工具链自检（不依赖项目 sim）
python tools/pc-verify/pc_migrate_check.py --project-root <proj>   # 一条命令：schema + 六组前置物缺项清单
python tools/pc-verify/check_params_compat.py --project-root <proj>   # params schema（pc_migrate_check 内含）
# 然后逐组小步验证：G0 → G1/S1 → U → G2 → G3 → V
```
