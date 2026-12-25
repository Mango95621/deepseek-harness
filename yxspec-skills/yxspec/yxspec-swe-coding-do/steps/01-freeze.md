
> **本步原则**：零阻塞总则（全命令通用）：门槛（输入物存在性 + planned>0 + submodule）是唯一阻塞点，缺任一停步补料（强行继续=臆造）；通过后审查/freeze 冒烟/registry 漂移/toolchain 等任一问题降级为单模块 blocked 隔离 + UF 候选，不中断不等用户。权威源唯一：模块清单与接口契约的唯一机器权威是 sw-contract-registry-{spec}.json，编码执行直接输入是编码计划 frontmatter；冲突以 registry + plan frontmatter 为准，不得从 SW-ARCH/SW-IF 人读文档重新推导接口；漂移根因在 registry 上游，唯一修复路径是重跑 /yxspec:swe-arch-if（记 UF 候选提示）。do 不做审查门控（不传 --enforce-review，硬审查门控在 verify 阶段）。子模块内提交不更新主仓指针（stub 落本批次 project_path 源码子模块内）。freeze 仅对 C 模块框架工程（CODE_DOMAIN=c-basic）执行， cpp-mpu / c-mcu 轨落 skipped 结果。freeze stub 三重防护：INTERFACE-FREEZE STUB 标记 + 日志 + 错误返回——能编译、绝不被误当已实现。

## 会话台账（Step级）

**step 指标台账** —— post 通过后**必须**追加一行（append-only；停步也照记；字段纪律与可选参数见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/ledger-step.py --trace-root project/traceability --stage swe-coding-do --node freeze \
  --action "<策略标识，<capability>/<impl>>" \
  --in <输入规模> --out <产出规模> --skipped <跳过数> --retry <重试数> --error <失败数> \
  --summary "<一句话 + 关键计数>"
```

**批次与轨（本步每个 bash 块的序幕）** —— 批次经 `coding_batch current-batch` 反查（批次为权威）；承接轨与全部路径由包内 `track_env.py --index "$INDEX"` **从批次 INDEX 反推**（`arch_file` / `project_path` 由 coding-plan 步 01 ⑧ 固化）：运行态 `project/runtime/swe-coding/track_current`（或 `YXSPEC_TRACK`）若与批次轨不一致 → rc=2 停步（`current-batch` 取的是全局最新批次，跨轨误用即臆造）。shell 状态不跨块保留，每块首行重跑序幕：

```bash
BATCH=$(python3 project/traceability/mounts/scripts/coding_batch.py current-batch --root . | tr -d '\r')
BDIR=project/tasks/coding-$BATCH; INDEX=$BDIR/coding-plan-index.md; PLAN_DIR=$BDIR/plan; DO_DIR=$BDIR/do; SPAWN=$DO_DIR/.spawn
TE=$(python3 project/traceability/mounts/scripts/track_env.py --index "$INDEX") || exit $?; eval "$TE"
# 产出：TRACK SPEC_ID SDIR EX REGISTRY ARCH_FILE SRS_FILE SWIF_DIR SHARED_TYPES MAPPING PROJECT_PATH
#       CODE_DOMAIN FREEZE_MODE BUILD_ROUTE BUILD_PLATFORM MAP_GLOB（stderr 一行摘要向用户复述）
```

**gate（前置门控）** —— 本步开始前确认**所需输入**就绪；缺任 → 停步，不得自报完成：

```bash
BATCH=$(python3 project/traceability/mounts/scripts/coding_batch.py current-batch --root . | tr -d '\r')
INDEX=project/tasks/coding-$BATCH/coding-plan-index.md
[ -n "$BATCH" ] && [ -f "$INDEX" ] || { echo "gate: 无编码批次 / INDEX 缺失——先跑 /yxspec-swe-coding-plan"; exit 1; }
TE=$(python3 project/traceability/mounts/scripts/track_env.py --index "$INDEX") || exit $?; eval "$TE"
[ -n "$REGISTRY" ] || { echo "gate: 输入缺失 $SDIR/sw-contract-registry-*.json（轨=$TRACK）"; exit 1; }
for p in "$REGISTRY" "$ARCH_FILE" "$SRS_FILE" "$PROJECT_PATH"; do
  [ -e "$p" ] || { echo "gate: 输入缺失 $p（轨=${TRACK:-单轨}）"; exit 1; }
done
echo "gate: 输入就绪（4 项，batch=$BATCH 轨=${TRACK:-单轨} 工程=$PROJECT_PATH 域=$CODE_DOMAIN freeze=$FREEZE_MODE）"
```

**策略：interface-freeze（零阻塞门槛 + 接口冻结 + new 模块全局集成）** —— 批次反查定位 `$BDIR` → ① 零阻塞 gate_check → ② 读 INDEX 全局配置 → ③ 定工程路径 → ④ `.arch_modules.json` 自愈 + registry 一致性校验 → ⑤ freeze-interfaces（按编码域分流）→ ⑥ 子模块提交 stub 骨架。Gate Check 字段处置 / registry 漂移零阻塞处置 / freeze-interfaces 分流与防护（IF-MOD 合法缺失分流 / stub 三重防护 / uf_candidates 处置）规则单源见 `project/traceability/mounts/rules/freeze-rules.md`。

**包内依赖（LD-037 自包含，随包 vendored 于 `scripts/`，运行期经 `project/traceability/mounts/scripts/` 挂载）**：`gate_check.py`（原宿主 `coding-gate-reconcile`，零阻塞模式；内部 subprocess 调同目录 `pipeline_state.py` 并 import 同目录 `plan_io`）、`transition.py`（原宿主 `coding-state-transition`，冲突模块 blocked 隔离）、`submodule_commit.py`（原宿主 `submodule-aware-commit`，stub 子模块内提交）、`track_env.py`、`helpers/` 包——**不再向工作区根 `.claude/` 铺设任何宿主件**（旧正文的铺设循环为空循环体 bash 语法错误，且 `cp`/`rm -rf` 经 mounts 符号链接会直接改写/删除包内文件）；`yxspec-upstream-feedback`（UF 候选闭环，收尾报告步汇总生成候选命令）走 link_skills 挂载（dist 包技能，天然在位）。

**① 批次定位 + 零阻塞门槛**（rc=2 停步——INDEX/registry 缺失即停步原因；批次为权威不回退 legacy 目录，防陈旧残留骗过）：

```bash
for p in gate_check.py transition.py submodule_commit.py pipeline_state.py plan_io.py coding_batch.py track_env.py helpers/__init__.py helpers/subprocess.py; do
  [ -e "project/traceability/mounts/scripts/$p" ] || { echo "包内依赖缺失: project/traceability/mounts/scripts/$p（mounts 未挂到本包？先跑 inject.py --stage swe-coding-do）"; exit 1; }
done
BATCH=$(python3 project/traceability/mounts/scripts/coding_batch.py current-batch --root . | tr -d '\r')
TE=$(python3 project/traceability/mounts/scripts/track_env.py --index "project/tasks/coding-$BATCH/coding-plan-index.md") || exit $?; eval "$TE"
GATE=$(python3 project/traceability/mounts/scripts/freeze-interface-freeze.py --coding-batch project/traceability/mounts/scripts/coding_batch.py \
  --tasks-root project/tasks --registry-glob "$SDIR/sw-contract-registry-*.json" --json) || exit $?
BATCH=$(echo "$GATE" | python3 -c "import sys,json;print(json.load(sys.stdin)['batch'])" | tr -d '\r')
BDIR=project/tasks/coding-$BATCH
INDEX=$BDIR/coding-plan-index.md
PLAN_DIR=$BDIR/plan
DO_DIR=$BDIR/do
SPAWN=$DO_DIR/.spawn
mkdir -p "$SPAWN"
```

委托 gate_check（零阻塞模式默认不传 `--enforce-resolution`/`--enforce-review`；用户传 `--module=MODxxx` 时加 `--module=MODxxx`，`--all` 时省略即等价）。子模块就绪检查**只看本批次 `project_path` 所在/所含子模块**（如MPU 轨不因 `project/source/mpu/sdk` 未检出而被拦）：

```bash
BATCH=$(python3 project/traceability/mounts/scripts/coding_batch.py current-batch --root . | tr -d '\r')
INDEX=project/tasks/coding-$BATCH/coding-plan-index.md; SPAWN=project/tasks/coding-$BATCH/do/.spawn
python3 project/traceability/mounts/scripts/gate_check.py --command do --index-file "$INDEX" --json > "$SPAWN/do_gate.json"
```

读 `do_gate.json`（字段处置表见 freeze-rules.md「Gate Check 字段处置」）：`status=block`（仅门槛：INDEX 缺失 / planned==0 / submodule 未就绪）→ 报告 + 停步（输入物不齐强行继续=臆造）；`status=pass` → 提取 `project_path` / `modules_by_status` 继续；`unresolved_blocking` 非空也不阻断（收集进执行期问题记录落 UF 候选）；`error_type` 含 `script_error` → 展示 `script_errors[]` 落 UF 候选降级继续。do 不做审查门控（`review_gate=null`，硬审查门控在编码后 verify 阶段）。

**② 读 INDEX 全局配置**（spec_id / arch_file / srs_file / project_path，所有 MOD 共享）——`track_env --index` 已把四项导出为 `$SPEC_ID` / `$ARCH_FILE` / `$SRS_FILE` / `$PROJECT_PATH`（取自 INDEX frontmatter）；任一缺失/文件不存在 → 报错停步，提示重新执行 `/yxspec-swe-coding-plan`。

**③ 定工程路径**：`effective_path` = 用户传入 `--path`（override_path），否则用 `$PROJECT_PATH`（= ① `do_gate.json` 的 `project_path` = INDEX frontmatter）；两者均缺失为硬错误（plan 阶段必须输出 project_path 字段）。：MPU 轨 `project/source/mpu/app`（C++，cpp-mpu 域）、MCU 轨 `project/source/mcu/app`（C，c-mcu 域）；C 工程 单轨 `project/source/app_src`。

**产物边界（全命令通用）**：仅写 `project/tasks/coding-<batch>/…` 与 `$PROJECT_PATH`（后者为源码子模块内提交，**不 bump 主仓子模块指针**）；不写工作区根裸目录。freeze 阶段产物：`$SPAWN/do_gate.json`、`$SPAWN/freeze_result.json`、`plan/.arch_modules.json`（+ `.arch_common.json`）、new 模块 stub（`FREEZE_MODE=full` 时，源码子模块内）。

**④ `.arch_modules.json` 自愈 + registry 一致性校验**（零阻塞处置规则见 freeze-rules.md「registry 漂移零阻塞处置」）：

```bash
BATCH=$(python3 project/traceability/mounts/scripts/coding_batch.py current-batch --root . | tr -d '\r')
INDEX=project/tasks/coding-$BATCH/coding-plan-index.md; PLAN_DIR=project/tasks/coding-$BATCH/plan
TE=$(python3 project/traceability/mounts/scripts/track_env.py --index "$INDEX") || exit $?; eval "$TE"
ARCH_MODULES_JSON="$PLAN_DIR/.arch_modules.json"
ARCH_COMMON_JSON="$PLAN_DIR/.arch_common.json"
if [ ! -f "$ARCH_MODULES_JSON" ]; then
  python3 project/traceability/mounts/scripts/scan_arch.py list-modules "$ARCH_FILE" \
    --module-action new,evolve --include-section14-coimpl \
    --mapping "$MAPPING" --pretty > "$ARCH_MODULES_JSON"
  [ -f "$MAPPING" ] && python3 project/traceability/mounts/scripts/scan_arch.py extract-common \
    "$ARCH_FILE" --spec "$SPEC_ID" --pretty --out "$ARCH_COMMON_JSON"
fi
python3 project/traceability/mounts/scripts/scan_arch.py registry-consistency-check \
  --registry "$REGISTRY" \
  --arch-modules "$ARCH_MODULES_JSON" \
  --swif-dir "$SWIF_DIR" --pretty
```

rc 语义：rc=0 → 一致进 ⑤；rc=2（registry 文件缺失）→ 门槛失败停步提示先跑 `/yxspec-swe-arch-if`；rc≠0（module_set 不一致 / ifmod_coverage 缺失）→ **零阻塞**：按 conflict type 解析冲突模块逐个隔离（`python3 project/traceability/mounts/scripts/transition.py --index-file "$INDEX" --module {module_id} --to blocked --extra-field "notes=registry 漂移 / IF-MOD 缺失，待 UF 闭环"`），落 UF 候选从本轮剔除，evolve/AL/未冲突模块继续 ⑤；仅当全部模块冲突（无可用输入）才门槛停步。`--swif-dir` 启用第三检查 `ifmod_coverage`（真上游缺口拦截；delta=none 模块天然不在必需集合）。

**⑤ freeze-interfaces（按编码域分流；FREEZE_RC 恒 0——质量必须解析 JSON 不靠 `$?`）**：freeze 的 stub 模板与全局集成锚点是 **C 模块框架口径**（`debug.h` / `INT32S` / `RTN_OK` / `MODULE_CREATE` / `app/app_main.c::load_app_modules` / `common/module_id_def.h`），只对 `CODE_DOMAIN=c-basic`（工程含 `base_module.h`，C 工程）适用。MPU（cpp-mpu，C++ Framework）与 MCU（c-mcu，`os_reg.c` 显式注册表 + `os_type.h`）上生成的 `.c` stub 不可编译、装配锚点也不存在——`FREEZE_MODE=skip` 时**不调 freeze-interfaces**，落一份 `skipped` 结果：接口由 coding-worker 按域文档直接落码（cpp-mpu / c-mcu 的模块注册与装配在 plan 的 M-X13「集成装配」task 内完成），跨模块新 API 的编码时序由 spawn 步依赖排序 + ⑦ 二波补码兜底：

```bash
BATCH=$(python3 project/traceability/mounts/scripts/coding_batch.py current-batch --root . | tr -d '\r')
INDEX=project/tasks/coding-$BATCH/coding-plan-index.md; PLAN_DIR=project/tasks/coding-$BATCH/plan; SPAWN=project/tasks/coding-$BATCH/do/.spawn
TE=$(python3 project/traceability/mounts/scripts/track_env.py --index "$INDEX") || exit $?; eval "$TE"
if [ "$FREEZE_MODE" = "full" ]; then
  python3 project/traceability/mounts/scripts/scan_arch.py freeze-interfaces \
    --modules-json "$PLAN_DIR/.arch_modules.json" \
    --swif-dir "$SWIF_DIR" \
    --source-root "$PROJECT_PATH" \
    --spec-id "$SPEC_ID" \
    --plan-dir "$PLAN_DIR" \
    --pretty > "$SPAWN/freeze_result.json"
else
  python3 -c "import json,sys;json.dump({'skipped':True,'code_domain':sys.argv[1],'track':sys.argv[2],'reason':'freeze stub 模板为 C 模块框架口径，'+sys.argv[1]+' 域不适用；接口由 coding-worker 按域文档落码，装配走 M-X13 集成装配 task','summary':{'errors':0,'generated_full':0,'generated_skeleton':0,'module_id_appended':0,'assembly_registered':0,'assembly_failed':0,'evolve_noop':0,'skipped_coded':0},'results':[],'unresolved_types':[],'uf_candidates':[]},open(sys.argv[3],'w',encoding='utf-8'),ensure_ascii=False,indent=2)" \
    "$CODE_DOMAIN" "$TRACK" "$SPAWN/freeze_result.json"
  echo "freeze: 跳过（域=$CODE_DOMAIN，轨=$TRACK）——已落 skipped 结果"
fi
```

读 `freeze_result.json`（分流细则见 freeze-rules.md「freeze-interfaces 分流与防护」）：`skipped=true` → 向用户复述「本轨不做接口冻结」并直接进 ⑥（无 stub 可提交即跳过）；否则 `summary.errors>0` 或 `unresolved_types` 非空 → 展示 warning 但不阻断（交 MOD worker / upstream-feedback）；展示 `generated_full` / `generated_skeleton` / `module_id_appended` / `assembly_registered` / `evolve_noop`（含 `evolve_noop_no_ifmod` 子口径）统计；**`summary.assembly_failed>0` 必读**：该模块的 REG_*_MODULE 没落进装配函数（锚点找不到/装配文件不在），固件**不会装配它**——这不是可延后的 warning，逐条查 `results[].integration.assembly.status`，落 UF 候选或当轮修正（本步不停步，但不得当作通过）；`uf_candidates[]` 每条含 type/reason/defined_in/severity，收集到执行期问题记录。状态语义：`generated_full`=有 IF-MOD 的 new 模块全量生成；`generated_skeleton`=delta=none 的 new 模块骨架自举（从 plan source_files 解析路径）；`evolve_noop`(reason=no_ifmod_delta_none)=delta=none 的 evolve 模块合法缺失 IF-MOD；`skipped_coded`=.c 已存在防覆盖。真上游缺口（有接口增量但 IF-MOD 丢）由 ④ `ifmod_coverage` 门禁拦截，不会到此。

**⑥ 提交 new 模块 stub 骨架**（仅 `FREEZE_MODE=full` 且有 stub 产出；stub 落 `$PROJECT_PATH` 源码子模块内，**子模块内提交不更新主仓指针**；文件清单取 `freeze_result.json` 的 `results[]` 产出路径，禁止手抄）：

```bash
python3 project/traceability/mounts/scripts/submodule_commit.py \
  --files "<freeze_result.json results[] 的 stub 产出：<module>_if.h、<module>.c、module_id_def.h、app_main.c 等，相对工作区根>" \
  --prefix Added \
  --message-body "接口冻结 stub 骨架 + new 模块全局集成（module_id宏/装配序/MODULE_CREATE）" \
  --json
```

**收尾自检**（post 判据，rc≠0 本步未完成）：`do_gate.json` status=pass；`freeze_result.json` 落盘且可解析；`.arch_modules.json` 就位；blocked 隔离模块 notes 含隔离原因：

```bash
BATCH=$(python3 project/traceability/mounts/scripts/coding_batch.py current-batch --root . | tr -d '\r')
SPAWN=project/tasks/coding-$BATCH/do/.spawn
python3 - "$SPAWN" <<'PY'
import json, sys
from pathlib import Path
spawn = Path(sys.argv[1])
problems = []
gate = spawn / "do_gate.json"
if not gate.is_file():
    problems.append("do_gate.json 未落盘")
else:
    try:
        if json.loads(gate.read_text(encoding="utf-8")).get("status") != "pass":
            problems.append("do_gate.json status != pass")
    except (OSError, ValueError) as e:
        problems.append(f"do_gate.json 解析失败: {e}")
fr = spawn / "freeze_result.json"
if not fr.is_file():
    problems.append("freeze_result.json 未落盘")
else:
    try:
        json.loads(fr.read_text(encoding="utf-8"))
    except (OSError, ValueError) as e:
        problems.append(f"freeze_result.json 解析失败: {e}")
print("freeze 自检失败: " + "; ".join(problems) if problems else "freeze 自检通过: gate=pass + freeze_result 落盘")
sys.exit(1 if problems else 0)
PY
```

> 幂等：`freeze_result.json` 已存在（① reenter=true）→ 重入自跳 ④⑤⑥（freeze-interfaces 自身幂等：stub 已存在跳过、宏/装配已存在跳过）；强制重冻结删 `freeze_result.json` 重跑本步即可。调度形态说明：旧仓三阶段为编排命令事件驱动串联，本步为 inject 步进机轮询式一次一步——对产物与状态权威无影响。

**失败埋点（on-failure 协议）** —— 本步**任何失败先记 fault 再停步**（不记就停 = 丢现场；severity/字段纪律与可选参数见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/fault-capture.py record --trace-root project/traceability --stage swe-coding-do \
  --node freeze --phase <gate|execute|post|dispatch|other> \
  --category <gate_missing_input|exec_error|post_missing_output|contract_mismatch|env_dep|prose_ambiguity|other> \
  --rc <失败命令退出码，机械抄> --repro "<可重放的失败命令行，机械抄>" \
  --evidence "<错误输出头几行/缺失路径，机械抄>"
```

> 本步收尾（台账/快照/埋点）按总纲「## 步协议」执行，收尾命令在同一轮响应中一并提交；未按协议收尾 = 本步未完成。
