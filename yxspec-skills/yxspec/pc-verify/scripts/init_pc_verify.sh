#!/usr/bin/env bash
# init_pc_verify.sh — yxspec 项目级 PC 验证配置初始化脚本
# 参照：《PC验证全量代码复现SOP移植手册》§3.1（4 项必改）+ §四 步骤 1（"可考虑写成脚本"）
#
# 用途：新建 yxspec 项目 / 迁项目时，运行本脚本生成 project/params.yaml 的 4 项必改字段。
#       不要修改 yxspec 共享工具链（宿主工具 `yxspec_sqt_pc_*`）——本脚本只动 project/params.yaml。
#
# 用法:
#   bash tools/pc-verify/init_pc_verify.sh <project> [root_anchor]
#
#   <project>     项目名（产物前缀：<project> → pc_sim / pc_dash）
#   [root_anchor] 可选。固件代码根相对仓库根的目录，默认 application/rt-thread/<project>
#
# 例子:
#   bash tools/pc-verify/init_pc_verify.sh <project>
#   bash tools/pc-verify/init_pc_verify.sh <project> application/rt-thread/<project>
#   bash tools/pc-verify/init_pc_verify.sh newproj application newproj_sim_dir   # 方案A布局（platform_dir）
#
# 退出码:
#   0  已生成 project/params.yaml（含 4 项必改 + 可选节）
#   1  参数错误
#   2  project/params.yaml 已存在且带 --force 未给出

set -euo pipefail

PROJECT="${1:-}"
ROOT_ANCHOR="${2:-}"
PLATFORM_DIR="${3:-}"

if [ -z "$PROJECT" ]; then
    echo "用法: $0 <project> [root_anchor] [platform_dir]" >&2
    echo "  <project>      项目名（产物前缀）" >&2
    echo "  [root_anchor]  可选。固件根相对路径，默认 application/rt-thread/<project>" >&2
    echo "  [platform_dir] 可选。方案A布局：平台层目录与业务根平级时传其名（如 pc_sim），" >&2
    echo "                 生成 pc_sim.platform_dir；缺省=旧布局（sim 在 root_anchor 之下）" >&2
    exit 1
fi

if [ -z "$ROOT_ANCHOR" ]; then
    ROOT_ANCHOR="application/rt-thread/$PROJECT"
fi

# 方案A布局（2026-08-24 定稿）：平台层目录与业务根平级。传第三参即启用。
if [ -n "$PLATFORM_DIR" ]; then
    PLATFORM_DIR_LINE="  platform_dir: $PLATFORM_DIR                      # 方案A：平台层目录（相对项目根）与业务根平级"
else
    PLATFORM_DIR_LINE="  # platform_dir: pc_sim                          # 方案A布局才需要：平台层目录与业务根平级"
fi

YAML_PATH="project/params.yaml"
if [ -e "$YAML_PATH" ]; then
    echo "[init_pc_verify] $YAML_PATH 已存在；删除或加 --force 后重试" >&2
    exit 2
fi

mkdir -p project
mkdir -p project/visual/baseline
mkdir -p project/visual/snap
mkdir -p project/visual/specs
mkdir -p project/changes
mkdir -p project/inputs/parsed

# 检测 OS（决定 pid_path 与 target 字典默认值）
case "$(uname -s 2>/dev/null || echo Windows)" in
    Linux*|Darwin*) OS_TAG=linux ;;
    *) OS_TAG=win ;;
esac

if [ "$OS_TAG" = "win" ]; then
    PID_PATH_WIN="C:/Users/Public/${PROJECT}_sim.pid"
    PID_PATH_LINUX="/tmp/${PROJECT}_sim.pid"
else
    PID_PATH_WIN="C:/Users/Public/${PROJECT}_sim.pid"
    PID_PATH_LINUX="/tmp/${PROJECT}_sim.pid"
fi

# search_dirs 默认值（yxspec 内 6 层；al 可选）
SEARCH_DIRS="    - common
    - model
    - from
    - hmi
    - control
    - style
    # - al                                  # ← al/ 在 <PROJECT> 不存在，可选"

# 写入 yaml
cat > "$YAML_PATH" <<EOF
# project/params.yaml — 项目级 PC 验证配置（yxspec 共享工具链会读这份）
# 由 tools/pc-verify/init_pc_verify.sh 生成（guide §四 步骤 1）
# 项目: $PROJECT
# 生成日期: $(date -u +%Y-%m-%d 2>/dev/null || echo "unknown")

project:
  name: $PROJECT                                # 项目名（产物前缀：${PROJECT}_sim / ${PROJECT}_dash）
  root_anchor: $ROOT_ANCHOR                      # find_project_root() 的识别锚点目录

pc_sim:
  # 4 个必改字段（guide §3.2 语义契约）
$PLATFORM_DIR_LINE
  search_dirs:                                   # CMakeLists file(GLOB_RECURSE APP_SRC ...) 扫描范围
$SEARCH_DIRS
  exe_name: ${PROJECT}_sim                       # add_executable 第一参数；`yxspec_sqt_pc_run` 的 exe 同步
  target:                                        # 平台 → make/cmake 目标；按当前 OS 取一项
    win: win
    linux: test
  root_up_levels: 8                              # find_project_root 向上找 N 层到 root_anchor
  build_dir: build                               # cmake -B 输出目录
  cmake_generator: ""                            # Windows 全 CMake 工程建议 "MinGW Makefiles"（坑 #20）

  pid_path:                                      # 跨平台 pid 文件路径
    win: $PID_PATH_WIN
    linux: $PID_PATH_LINUX

  verify_scope:                                  # PC 验证范围（业务层目录；新项目按实际分层改）
    dirs:                                        # 业务层（PC 验证 + 修复范围；pc_build_check 头文件搜索消费）
      - common
      - features
    out_of_scope_dirs:                           # 越界目录（其中失败标 out_of_pc_scope，走嵌入式 verify）
      - al
      - osdrv

  # G1/S1 运行环境（可选）：存在则启动前 export（如本项目 sim 需场景选择变量）。
  # 【默认纪律：gear 世界优先】sim 实现 SIM_GEAR 时一律启用下行（全链 G1/S1/G2/G3 一致走
  # gear 档位世界 = 产品真实运行态）；仅当 sim 无 SIM_GEAR 能力时才注释掉退回主世界。
  # run_env: {SIM_GEAR: "1"}

  func_suites:                                   # G2/G3 用例集（sim 侧按 sim-contract.md §1 实现）
    smoke:                                       # G2 冒烟：enabled=true 需 sim 实现 SIM_SMOKE 协议
      enabled: false                             # ← sim 契约实现后再开
      env: {SIM_GEAR: "1"}                       # gear 世界优先（与 run_env 一致；退主世界时删 SIM_GEAR）
      timeout_s: 600
    inject_assert:                               # G3 注入断言：SIM_INJECT_ASSERT 协议 + spec_file
      enabled: false                             # ← sim 契约实现后再开
      env: {SIM_GEAR: "1"}                       # gear 世界优先（与 run_env 一致；退主世界时删 SIM_GEAR）
      spec_file: test/assert/inject_assert.txt   # 相对运行 cwd（= platform_dir）
      timeout_s: 600

pc_pos_gate:                                     # U 位置门禁（复用 ui-autotune 引擎）
  enabled: false                                 # ← specs/adapter/渲染配方就绪后再开；开启则 screens 必填
  # screens:                                     #   与 <specs_dir>/<screen>.json 一一对应
  #   - <screen1>
  #   - <screen2>
  specs_dir: project/posgate/specs               # spec 必须源于 UI/UE 设计坐标（sim-contract §2.1 纪律）
  adapter: pc_sim/scripts/ui_autotune_adapter.sh # 项目侧适配器（须实现 autotune_snapshot 等）
  detect: lvgl                                   # lvgl（[DUMP] 对象树）| pixel
  tol: 8
  escalation:
    enabled: false                               # true → MISSING/不可修 SHIFTED 升格 fix loop

pc_env:
  # PC Twins 拉取清单（宿主工具 `yxspec_swe_pc_env_manager` setup/revert 消费；新项目必改！）
  # 按本项目 PC twins 实际布局声明（path 相对被测项目根，/ 结尾=目录）。
  # platform: win|linux|all；kind: pull=普通拉取物 / patch=业务补丁（还原=恢复主干）。
  pull_specs:
    - {path: al/win/,                        platform: win,   kind: pull}     # ← 新项目按实际布局逐行改写
    - {path: al/linux/,                      platform: linux, kind: pull}
    - {path: Makefile,                       platform: all,   kind: pull}
    - {path: config/build.mk,                platform: all,   kind: pull}
    - {path: scripts/preflight-win-host.py,  platform: win,   kind: pull}
    - {path: scripts/preflight-linux-host.sh, platform: linux, kind: pull}

sop:
  env_setup:
    - pkg-config --exists sdl2 || apt-get install -y libsdl2-dev
    - which gdb || apt-get install -y gdb
    - which cmake || apt-get install -y cmake

# guide §A.5 — 像素级断言节（pc_visual.enabled=true 才生效）
pc_visual:
  enabled: false                                 # ← true 启用 §A 像素链路；false 只跑 cache 链路
  baseline_strategy: frozen                      # frozen | auto-update（仅 CI）
  baseline_dir: project/visual/baseline/
  snapshot_dir: pc_verify_out/snap/
  ppm2png:
    tool: sim_assets/ppm2png.py
    fallback: pillow
  spec:
    files:
      - project/visual/specs/idt_spec_main.yaml
  bbox_tolerance:
    shift_px: 3
    color_max_delta: 5
    pixel_jitter_pct: 2
  flash:
    sample_count: 3
    sample_interval_ms: 100
  ocr:
    engine: epmp9                               # 推荐 epmp9（避坑 #26）
    lang: chi_sim+eng
  themes: ["default"]

# guide §步骤8 — 工具链平台分支
pc_platform:
  make_fallback:
    enabled: false
    cwd: "<root_anchor>/sim"
    target_linux: test
    target_win: win
  encoding_fix:                                 # 坑 #16：Windows Python stdout cp936
    enabled: true
    method: stdout.reconfigure
  defender_lock_retry:                          # 坑 #17
    enabled: true
    retries: 3
    interval_s: 15
    pre_check_kill: true
  residual_kill:                                # 坑 #18
    enabled: true
    patterns:
      - "\${pc_sim.exe_name}.exe"
    command_win: "taskkill //F //IM"
    command_linux: "pkill -9 -f"
  ppm_to_png_fallback:                          # 坑 #19
    primary: sim_assets/ppm2png.py
    fallback_pip: Pillow
  git_metadata_backup:                          # 坑 #10
    enabled: true
    backup_dir: project/changes/git_backup/
    auto_fetch_before_build: true
  lvgl_glyph_repair:                            # 坑 #21 + #15
    lvgl_version_target: 9.1
    entry_init_patch_path: "<root_anchor>/sim/src/sim_font.c"
    lvgl_entry_nullfix_required: true
  sim_input_data:                               # 坑 #11
    inject_assert: "<root_anchor>/sim/inject_assert.txt"
    manual_inject: "<root_anchor>/sim/manual_inject.txt"
    test_data_json: "<root_anchor>/sim/test_data.json"
    rodata_img: "<root_anchor>/sim/assets/rodata/img/"
    font_rgb: "<root_anchor>/sim/assets/rodata/font/"

# guide §A.4 — 9 项像素专属坑
pc_visual_pitfalls:
  baseline_manifest:                            # 坑 #22
    enabled: true
    path: project/visual/baseline/baseline_manifest.json
    sha_locked: true
    update_policy: "PR + review 受控变更"
  bbox_anchor:                                  # 坑 #23
    use_relative: true
    fallback_shift_px: 3
  font_fallback_check:                          # 坑 #24
    require_ttf_in_text_bbox: true
    ttf_marker_key: "font_ttf"
  flash_sampling:                               # 坑 #25
    sample_count: 3
    sample_strategy: max_min
    interval_ms: 100
  ocr_engine:                                   # 坑 #26
    engine: epmp9
    lang: chi_sim+eng
    custom_trained_model: "${PROJECT}.sim.font"
  themes_cartesian:                             # 坑 #27
    require_full_cartesian: true
    required_theme_keys: ["default"]
    required_state_keys: ["on", "off", "tri", "flash", "color"]
  ppm2png_encoder:                              # 坑 #28
    tool: sim_assets/ppm2png.py
    fallback_pip: Pillow
    fix_output_order: true
  capture_failure_detection:                    # 坑 #29
    enabled: true
    empty_black_pink:
      all_black_max_brightness: 5
      all_pink_min_brightness: 250
      failure_threshold_pct: 98
    on_capture_failed: rerun
  real_drift_reverse_check:                     # 坑 #30
    enabled: false
    real_drift_dir: "real_machine_snapshots/"
    real_drift_delta: 30
    note: "PC 是 PC、真机是真机，色温/伽马/字体抗锯齿策略不同"

# guide §A.7 — 验收层级判定（项目验收要求是 cache-only 还是 cache+视觉等价）
acceptance_profile: cache_only                  # cache_only | cache_plus_pixel
# guide §3.3 — 引用说明：本 yaml 是项目级配置唯一可变入口；yxspec 共享宿主工具不允许改。
EOF

echo "[init_pc_verify] $YAML_PATH 已生成（项目 $PROJECT，root_anchor=$ROOT_ANCHOR）"

# 生成 run_smoke.sh / run_smoke.bat（从 yxspec 仓 project/scripts/ 模板复制；
# run_smoke 模板 vendor 在本包 project-scripts/（LD-037 自包含；旧 yxspec 仓根推导已退役）
_PKG_ROOT="$(cd "$(dirname "$0")/.." && pwd)"
SCRIPT_SRC_DIR="$_PKG_ROOT/project-scripts"
SCRIPT_DST_DIR="project/scripts"
mkdir -p "$SCRIPT_DST_DIR"
if [ -f "$SCRIPT_SRC_DIR/run_smoke.sh" ]; then
    cp "$SCRIPT_SRC_DIR/run_smoke.sh" "$SCRIPT_DST_DIR/run_smoke.sh"
    chmod +x "$SCRIPT_DST_DIR/run_smoke.sh"
    echo "[init_pc_verify] $SCRIPT_DST_DIR/run_smoke.sh 已生成"
else
    echo "[init_pc_verify] WARN: $SCRIPT_SRC_DIR/run_smoke.sh 不存在，跳过复制"
fi
if [ -f "$SCRIPT_SRC_DIR/run_smoke.bat" ]; then
    cp "$SCRIPT_SRC_DIR/run_smoke.bat" "$SCRIPT_DST_DIR/run_smoke.bat"
    echo "[init_pc_verify] $SCRIPT_DST_DIR/run_smoke.bat 已生成"
fi

# 生成 g1_keywords.txt 模板
KW_DST="project/tasks/coding-verify-pc/g1_keywords.txt"
mkdir -p "project/tasks/coding-verify-pc"
if [ ! -e "$KW_DST" ]; then
    cat > "$KW_DST" <<'KWEOF'
# g1_keywords.txt — <project> 项目 G1 启动关键词
# 工具: yxspec_sqt_pc_log_search --keywords-file <本文件>
# 规则 (yxspec verify-plan-worker Step 4.5):
#   - 行内 # 注释无效, 必须独占整行
#   - primary (pass 必命中) 触发: [xxx] / *.c / 含空格非  开头
#   - secondary 仅诊断
#   - 拒绝: 仅日志级别 / 长度 < 8 公共词 / 模块缩写撞车
#
# 重要: G1 关键词必须来自本项目 sim 的真实启动日志（跑一次 sim 看 stdout 抄实log行），
#       禁止从其它项目模板抄——关键词不匹配 = G1 恒失败进 fix loop 空转

# primary - 启动后 30 秒内必命中（以下仅为格式示例，须整行替换为本项目真实日志行）
# <模块名> init ok
# [<模块tag>] constructed
# <项目名> UI 模拟器已启动

# secondary - 仅诊断
# [<模块tag>] set_value
# <页面文件名>.c
KWEOF
    echo "[init_pc_verify] $KW_DST 已生成（请按真实模块 tag 调整 primary）"
else
    echo "[init_pc_verify] $KW_DST 已存在, 跳过"
fi

# 生成 cmd_id_map 模板
CMD_ID_MAP="project/cmd_id_map/${PROJECT}.yaml"
mkdir -p "project/cmd_id_map"
if [ ! -e "$CMD_ID_MAP" ]; then
    cat > "$CMD_ID_MAP" <<'CMDEOF'
# cmd_id_map.yaml — <project> 项目 cmd_id 映射（坑 #2）
# 字段: simplified / full / semantic / note
cmd_id: {}
# 新增条目示例:
#   speed:
#     full: 9
#     semantic: "车速 (0.1km/h, 0xFFFF=丢失)"
#     note: "page_main 中央速度数字 + 弧线"
CMDEOF
    echo "[init_pc_verify] $CMD_ID_MAP 已生成（请按 mm_msg.h 填实）"
else
    echo "[init_pc_verify] $CMD_ID_MAP 已存在, 跳过"
fi

# 生成 scenes 目录
SCENES_DST="project/scenes"
mkdir -p "$SCENES_DST"
if [ -z "$(ls -A $SCENES_DST 2>/dev/null)" ]; then
    cat > "$SCENES_DST/_TEMPLATE.yaml" <<'SCNEOF'
# scenes/_TEMPLATE.yaml — 新场景 yaml 模板
# 工具: yxspec_sqt_pc_run --scenes <scenes_dir>
scene_id: FUN-XXXX
name: "<场景名>"
source_case: case_xxx

setup:
  initial_page: MAIN
  initial_gear: P

inject_frames:
  - frame_id: "..."
    type: "MMI_..."
    args: { ... }
    description: "..."

expectations:
  - id: "..."
    type: "cache_main"   # cache_main / dial_struct / label_text / internal_state
    cmd: "speed"
    value: 600
    timeout_pump: 10

snapshots:
  - tag: "..."
    after: "..."

pass_condition: "..."
SCNEOF
    echo "[init_pc_verify] $SCENES_DST/_TEMPLATE.yaml 已生成"
fi

# 生成 visual 目录
VISUAL_DST="project/visual/specs"
mkdir -p "$VISUAL_DST"
if [ -z "$(ls -A $VISUAL_DST 2>/dev/null)" ]; then
    cp "$(dirname "$0")/../project/visual/specs/idt_spec_main.yaml" "$VISUAL_DST/" 2>/dev/null || true
    cp "$(dirname "$0")/../project/visual/specs/idt_spec_main.yaml" "$VISUAL_DST/idt_spec_FORMAT_REFERENCE.yaml" 2>/dev/null || true
    cp "$(dirname "$0")/../project/visual/specs/idt_spec_menus.yaml" "$VISUAL_DST/" 2>/dev/null || true
    echo "[init_pc_verify] $VISUAL_DST 已建立（idt_spec_*.yaml 仅作格式模板——bbox/控件路径是"
    echo "                  模板项目值，须按本项目 posgate 坐标 + 设计色值重写）"
fi

echo ""
echo "[init_pc_verify] 接下来（按依赖顺序）："
echo "  0. 校验骨架：yxspec_sqt_check_params_compat { projectRoot: '.' }"
echo "  1. 编辑 $YAML_PATH：4 必改字段（search_dirs/exe_name/target/root_anchor）"
echo "     + pc_env.pull_specs（按本项目 PC twins 布局逐行改写，勿吃 legacy 回退）"
echo "  2. sim 侧契约：按 yxspec/.claude/skills/pc-verify/references/sim-contract.md 实现"
echo "     （G0 构建入口 / U [DUMP] 埋点 / G2/G3 环境变量+退出码+JSON 行 / V 快照）"
echo "  3. 编辑 $KW_DST：用本项目 sim 真实启动日志行替换 primary 关键词"
echo "  4. 编辑 $CMD_ID_MAP 按通信矩阵填实"
echo "  5. U 组资产：uiue-parse 设计坐标 → posgate/specs/ + fixmaps + 渲染配方 + adapter"
echo "  6. G2/G3 用例集 + $SCENES_DST 场景 yaml；func_suites.*.enabled 置 true"
echo "  7. V 组：idt_spec 重写 → 首跑建基线走「绿灯自冻结」SOP（pc-verify SKILL §6）"
echo "  8. 布局：确认 sim 工程目录存在（$( [ -n "$PLATFORM_DIR" ] && echo "方案A：$PLATFORM_DIR/" || echo "旧布局：$ROOT_ANCHOR/sim/" )）"
echo "  9. 把 sim 构建脚本的 exe 名、LVGL 路径、search_dirs 对齐 yaml"
echo " 10. 迁移自检：yxspec_sqt_pc_migrate_check { projectRoot: '.' }"
exit 0
