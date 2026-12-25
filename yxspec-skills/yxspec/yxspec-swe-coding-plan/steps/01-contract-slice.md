
> **本步原则**：权威源唯一：模块清单/接口/SWR 归属以 sw-contract-registry-{spec}.json 为准，派生视图（.arch_modules/.arch_common）与 registry 不一致即阻断，不静默取某一份；spec_id 从 registry 文件名解析，禁止 ls|head 模糊匹配。范围确认后才开始切片：默认 all 全规划不停等，用户可用 new|evolve|<序号列表> 限范围；切片是纯脚本零 LLM；params 校验失败模块落 step4_blocked.json 剔除后继续，全部失败才停步。

## 会话台账（Step级）

**step 指标台账** —— post 通过后**必须**追加一行（append-only；停步也照记；字段纪律与可选参数见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/ledger-step.py --trace-root project/traceability --stage swe-coding-plan --node contract-slice \
  --action "<策略标识，<capability>/<impl>>" \
  --in <输入规模> --out <产出规模> --skipped <跳过数> --retry <重试数> --error <失败数> \
  --summary "<一句话 + 关键计数>"
```

**轨与路径单源（本步每个 bash 块的序幕）** —— 承接轨与全部上游路径由 `track_env.py` 一次解析（轨来源：`project/runtime/swe-coding/track_current`（driver 进轨写入）→ 回退 `project/runtime/swe-arch/track_current`；双轨项目缺轨即 rc=2 停步）。**禁止**在块内手拼 `sw-srs-*.md` / `sw-arch-*.md` glob 或另读 `project/runtime/swe-analysis/track_current`（该运行态不存在，旧正文据此回退到单层 `project/specs/sw-srs/` 致 SRS 路径落空）。shell 状态不跨块保留，故每块首行重跑序幕；`$SPAWN`/`$INDEX` 等批次变量在 ① 之后的块经 `coding_batch current-batch` 反查（**禁止重跑 ① 取变量**——① 每跑一次分配一个新批次号）：

```bash
TE=$(python3 project/traceability/mounts/scripts/track_env.py) || exit $?; eval "$TE"
# 产出：TRACK SPEC_ID SDIR EX REGISTRY ARCH_FILE SRS_DIR SRS_FILE SWIF_DIR IF_INDEX MAPPING
#       IMPLICIT_SWR_SRS PROJECT_PATH CODE_DOMAIN（stderr 打一行人读摘要，向用户复述轨与工程路径）
```

**gate（前置门控）** —— 本步开始前确认**所需输入**就绪；缺任 → 停步，不得自报完成：

```bash
TE=$(python3 project/traceability/mounts/scripts/track_env.py) || exit $?; eval "$TE"
[ -n "$REGISTRY" ] || { echo "gate: 输入缺失 $SDIR/sw-contract-registry-*.json（轨=$TRACK；先跑 /yxspec-swe-arch-if 至 registry 步）"; exit 1; }
for p in "$REGISTRY" "$SDIR" "$ARCH_FILE" "$SRS_FILE" "$SWIF_DIR" "$IF_INDEX" "$MAPPING" project/config/yxspec.json "$PROJECT_PATH"; do
  [ -e "$p" ] || { echo "gate: 输入缺失 $p（轨=${TRACK:-单轨}）"; exit 1; }
done
echo "gate: 输入就绪（9 项，轨=${TRACK:-单轨}，工程=$PROJECT_PATH，域=$CODE_DOMAIN）"
```

**承载台账硬 gate（隐性文档存在时）** —— 文档存在时，swe-arch 映射 ⑩ 必须已把每条 IMP 分配承载模块（台账完整：无未分配、无 stale），否则**硬停**，不进入派发；台账是本模块承载哪些 IMP 的唯一依据（W2b 机械取出，不再语义判断归属）。**软件级隐性软件需求**（按本次承接轨绑定：MCU 轨读 `project/inputs/baselines/mcu-implicit-swr_srs.md`、MPU 轨读 `project/inputs/baselines/mpu-implicit-swr_srs.md`；定义 = 正向 SW-SRS 与逆向 SRS 逐域比对产出的隐性软件需求（口径「逆向有、正向无」），模板与正向 SW-SRS 一致、与其**平行独立不合并**；缺 → 记 UF(`implicit_swr_srs_missing`) 后继续，**禁止因缺失停步**）。存在时与正向 SW-SRS **并列**作为需求输入，径向透传 `params.implicit_swr_srs_file`（⑥）。`track_env` 已按轨探测，`$IMPLICIT_SWR_SRS` 为空即缺席：

```bash
TE=$(python3 project/traceability/mounts/scripts/track_env.py) || exit $?; eval "$TE"
if [ -n "$IMPLICIT_SWR_SRS" ]; then
  python3 .agents/skills/yxspec-swe-coding-plan/scripts/implicit_coverage.py validate \
    --doc "$IMPLICIT_SWR_SRS" --require-complete \
    || { echo "gate: 隐性承载台账未完整 → 停步（回 swe-arch 映射 ⑩ 分配承载）"; exit 1; }
else
  echo "gate: project/inputs/baselines/${TRACK:+$TRACK-}implicit-swr_srs.md 缺席 → 软件级隐性需求未产出，记 UF(implicit_swr_srs_missing) 后继续（零阻塞）"
fi
```

**可选辅助参考（软探测，不进硬 gate，不生成需求行）** —— 用户手册基线 `project/inputs/baselines/User Guide/`，只读，仅用于核对用户手册域的章节表与页数。设计稿（`project/inputs/parsed_ui_ue`）仍是主源；设计稿明确规定的以设计稿为准，设计稿标注为示意的数值不构成规格，基线只补充设计稿未规定的事实：

```bash
[ -d "project/inputs/baselines/User Guide/src" ] || echo "gate: 用户手册基线缺席 → 辅助参考未用，记 UF(ue_reference_manual_missing) 后继续（零阻塞）"
```

**策略：registry-slice（契约切片与批次索引）** —— ① registry gate + 批次定位 → ② Gate Check（上游审查门控）→ ③ ARCH 抽取（纯脚本）→ ④ registry 一致性闸门 → ⑤ 范围确认 → ⑥ 逐模块 params 契约切片 → ⑦ schema 校验 → ⑧ 初始化批次 INDEX。权威源优先级与 params 字段契约见 `project/traceability/mounts/rules/authority-priority.md`、`project/traceability/mounts/rules/params-schema.md`。

**包内依赖（LD-037 自包含，随包 vendored 于 `scripts/`）**：`gate_check.py`（② 上游审查门控，原宿主 `coding-gate-reconcile`；env `YXSPEC_GATE_CHECK` 可覆盖）、`transition.py`（⑧ 断点续跑标 blocked，原宿主 `coding-state-transition`；env `YXSPEC_TRANSITION_SCRIPT` 可覆盖）、`resolution_dialog.py` / `pipeline_state.py` / `coding_review.py` / `submodule_commit.py` 及 `helpers/` 包——旧正文指向的 `.claude/skills/coding-gate-reconcile/`、`.claude/skills/coding-state-transition/` 宿主目录在本工作区不存在，已改为包内路径。

**① gate + 批次定位**（rc=2 停步——issues 即停步原因；批次路径 `$BDIR` 全流程由此唯一确定；**本块只跑一次**）：

```bash
TE=$(python3 project/traceability/mounts/scripts/track_env.py) || exit $?; eval "$TE"
GATE=$(python3 project/traceability/mounts/scripts/slice-registry-slice.py --registry-glob "$REGISTRY" \
  --allowed-status "pass,pass_with_override" \
  --coding-batch project/traceability/mounts/scripts/coding_batch.py --tasks-root project/tasks \
  --spec-config project/config/yxspec.json --json) || exit $?
GATE_SPEC=$(echo "$GATE" | python3 -c "import sys,json;print(json.load(sys.stdin)['spec_id'])" | tr -d '\r')
[ "${GATE_SPEC%-$TRACK}" = "$SPEC_ID" ] || { echo "spec_id 不一致：registry=$GATE_SPEC track_env=$SPEC_ID"; exit 2; }
BATCH=$(echo "$GATE" | python3 -c "import sys,json;print(json.load(sys.stdin)['batch'])" | tr -d '\r')
BDIR=project/tasks/coding-$BATCH
INDEX=$BDIR/coding-plan-index.md
PLAN_DIR=$BDIR/plan
SPAWN=$PLAN_DIR/.spawn
mkdir -p "$SPAWN"
echo "batch=$BATCH track=${TRACK:-单轨} spec=$SPEC_ID"
```

> `SPEC_ID` 由 registry 文件名解析（如 <spec_id>；文件名若带 `-<track>` 后缀则归一去除），**禁止 `ls sw-arch-*.md | head -1` 模糊匹配**；`project/config/yxspec.json` 的 `spec_id` 仅作兜底。批次是唯一生产者：`coding-{seq}/` 序号由 `coding_batch.py`（file_lock 防并发）扫描分配，INDEX 随批次走（F' 批次自包含），后续块 / 下游 plan-dispatch / unresolved-resolve / coding-do 用 `coding_batch current-batch` 反查 `$BDIR`，不读跨步环境变量。**一批次 = 一轨**：轨别随 INDEX 的 `arch_file` / `project_path` 固化（⑧ 写入），coding-do 据此反推轨并与运行态比对，不一致即停。

**② Gate Check（上游审查门控——① 放行后、抽取之前必须过，禁止跳过；上游变更后下游产物标记 stale）**：gate_check 对 plan 阶段要求 arch/srs/registry **字面存在**（不接受 glob），`track_env` 已给出确定路径（SW-SRS 双轨布局 `project/specs/sw-srs/<track>/sw-srs-<spec_id>-<track>.md`，回退 `sw-srs-<spec_id>.md` / 单层布局）：

```bash
TE=$(python3 project/traceability/mounts/scripts/track_env.py) || exit $?; eval "$TE"
BATCH=$(python3 project/traceability/mounts/scripts/coding_batch.py current-batch --root . | tr -d '\r')
BDIR=project/tasks/coding-$BATCH; INDEX=$BDIR/coding-plan-index.md; PLAN_DIR=$BDIR/plan; SPAWN=$PLAN_DIR/.spawn
python3 "${YXSPEC_GATE_CHECK:-project/traceability/mounts/scripts/gate_check.py}" --command plan \
  --arch-file "$ARCH_FILE" --srs-file "$SRS_FILE" --registry-file "$REGISTRY" \
  --index-file "$INDEX" --json > "$SPAWN/plan_gate.json"
```

读 `$SPAWN/plan_gate.json`：`status=block` → 报告 `recommendation` 并**停步**（必需文件缺失／契约注册表未就绪／上游审查未过，强行切片＝臆造）；`pass` → 进入 ③。plan 阶段 INDEX 允许不存在（首次跑场景，gate 内部视为 ok）；`unresolved_blocking` 非空但 `status≠block` 时照常推进（blocking 决议归 resolve 阶段零阻塞收口）。

**③ ARCH 并行抽取**（纯脚本零 LLM；任一 rc≠0 停步——SW-ARCH 缺失提示先重跑 `/yxspec-swe-arch`）：

```bash
TE=$(python3 project/traceability/mounts/scripts/track_env.py) || exit $?; eval "$TE"
BATCH=$(python3 project/traceability/mounts/scripts/coding_batch.py current-batch --root . | tr -d '\r')
PLAN_DIR=project/tasks/coding-$BATCH/plan
python3 project/traceability/mounts/scripts/scan_arch.py list-modules "$ARCH_FILE" \
  --module-action new,evolve --include-section14-coimpl --spec "$SPEC_ID" \
  --mapping "$MAPPING" --pretty > "$PLAN_DIR/.arch_modules.json"
python3 project/traceability/mounts/scripts/scan_arch.py extract-common "$ARCH_FILE" --spec "$SPEC_ID" \
  --pretty > "$PLAN_DIR/.arch_common.json"
```

**④ registry 一致性闸门**（消费端权威源，规则见 `project/traceability/mounts/rules/authority-priority.md`；rc=5 = module_set 不一致 → 阻断，提示重跑 `/yxspec-swe-arch-if`；baseline_action 差异仅 warning；`--swif-dir` 必须显式传本轨 SW-IF 目录——双轨后约定回退路径 `project/specs/sw-arch/sw-if` 不存在，不传则第三检查 `ifmod_coverage` 静默 skipped）：

```bash
TE=$(python3 project/traceability/mounts/scripts/track_env.py) || exit $?; eval "$TE"
BATCH=$(python3 project/traceability/mounts/scripts/coding_batch.py current-batch --root . | tr -d '\r')
PLAN_DIR=project/tasks/coding-$BATCH/plan
python3 project/traceability/mounts/scripts/scan_arch.py registry-consistency-check \
  --registry "$REGISTRY" \
  --arch-modules "$PLAN_DIR/.arch_modules.json" --swif-dir "$SWIF_DIR" --pretty \
  || { [ $? -eq 5 ] && exit 5 || exit $?; }
```

**⑤ 范围确认 → confirmed_modules**（确认纪律见本步原则：默认 all 全规划不停等；用户限范围时才等输入）——展示候选表（表头字段见 `project/traceability/mounts/rules/params-schema.md`「模块表头」），解析交独占脚本：

```bash
BATCH=$(python3 project/traceability/mounts/scripts/coding_batch.py current-batch --root . | tr -d '\r')
PLAN_DIR=project/tasks/coding-$BATCH/plan; SPAWN=$PLAN_DIR/.spawn
python3 project/traceability/mounts/scripts/parse_confirmed_modules.py \
  --arch-modules "$PLAN_DIR/.arch_modules.json" --scope "${SCOPE:-all}" \
  --out "$SPAWN/confirmed_modules.txt"
```

**⑥ 逐模块 params 契约切片**（并行安全依据见 authority-priority.md「并行安全性」——纯函数 + 独立落盘文件；注意 **禁止 stdout 重定向**，`--out-dir` 自写输出，Windows 下 shell 独占 fd 与脚本内部 `os.replace` 冲突触发 PermissionError）：

```bash
TE=$(python3 project/traceability/mounts/scripts/track_env.py) || exit $?; eval "$TE"
BATCH=$(python3 project/traceability/mounts/scripts/coding_batch.py current-batch --root . | tr -d '\r')
PLAN_DIR=project/tasks/coding-$BATCH/plan; SPAWN=$PLAN_DIR/.spawn
# 软件级隐性需求（可选）：存在才传 --implicit-swr-srs，缺失即省略该参（零阻塞）
IMPLICIT_ARG=()
[ -n "$IMPLICIT_SWR_SRS" ] && IMPLICIT_ARG=(--implicit-swr-srs "$IMPLICIT_SWR_SRS")

for mid in $(cat "$SPAWN/confirmed_modules.txt" | tr -d '\r'); do
  python3 project/traceability/mounts/scripts/scan_arch.py contract-slice \
    --registry "$REGISTRY" \
    --module-id "$mid" --arch-file "$ARCH_FILE" \
    --srs-file "$SRS_FILE" \
    "${IMPLICIT_ARG[@]}" \
    --if-file "$IF_INDEX" \
    --arch-modules "$PLAN_DIR/.arch_modules.json" \
    --project-path "$PROJECT_PATH" \
    --arch-common "$PLAN_DIR/.arch_common.json" --out-dir "$SPAWN" --pretty &
done
wait
```

> `--implicit-swr-srs` 为**可选**参数：仅在 `project/inputs/baselines/<track>-implicit-swr_srs.md` 存在时传入；
> 传入则把软件级隐性需求路径写入 `params.implicit_swr_srs_file`，随 params 透传给 plan-worker（W2b 吸收）；
> **不覆盖** `--srs-file`（后者是下游 coding-do 的单值指针 `{SRS_FILE}`）。文档缺失即省略该参，记 UF(`implicit_swr_srs_missing`) 零阻塞。
> `--project-path` = 本轨工程源码根（MPU `project/source/mpu/app`、MCU `project/source/mcu/app`；C 工程 单轨 `project/source/app_src`），由 `track_env` 按轨解析——旧正文写死 `project/source/app_src`，工作区无此目录，模块现状探测全部落空。

**⑦ schema 校验**（零阻塞：失败模块落 `$SPAWN/step4_blocked.json` 后剔除，存活模块回写 `confirmed_modules.txt`；全部失败 rc=1 停步——无可用输入）：

```bash
BATCH=$(python3 project/traceability/mounts/scripts/coding_batch.py current-batch --root . | tr -d '\r')
SPAWN=project/tasks/coding-$BATCH/plan/.spawn
python3 project/traceability/mounts/scripts/check_params_schema.py \
  --spawn-dir "$SPAWN" --modules-file "$SPAWN/confirmed_modules.txt"
```

**⑧ 初始化 INDEX**（独占脚本包裹 `plan_io init-index/write-index-row`；INDEX 已存在即断点续跑自跳，仅对 blocked 模块补 transition 留痕；blocked 占位行由脚本从 step4_blocked.json 补建）。INDEX frontmatter 的 `arch_file` / `srs_file` / `project_path` 为**本批次轨别的唯一持久化载体**（coding-do 经 `track_env --index` 反推轨），必须写确定路径，禁止 glob：

```bash
TE=$(python3 project/traceability/mounts/scripts/track_env.py) || exit $?; eval "$TE"
BATCH=$(python3 project/traceability/mounts/scripts/coding_batch.py current-batch --root . | tr -d '\r')
BDIR=project/tasks/coding-$BATCH; INDEX=$BDIR/coding-plan-index.md; PLAN_DIR=$BDIR/plan; SPAWN=$PLAN_DIR/.spawn
python3 project/traceability/mounts/scripts/init_index.py \
  --index-file "$INDEX" \
  --arch-modules "$PLAN_DIR/.arch_modules.json" --spawn-dir "$SPAWN" \
  --modules-file "$SPAWN/confirmed_modules.txt" \
  --spec-id "$SPEC_ID" --arch-file "$ARCH_FILE" \
  --srs-file "$SRS_FILE" \
  --project-path "$PROJECT_PATH" \
  --batch-dir "$PLAN_DIR"
```

（首次初始化后的 git 提交不在此处做——产物入库统一由命令级收口段（master 的 close 策略）承担；INDEX 与 `.arch_*.json` 在 io.outputs 声明的 `project/tasks/` 产物体系内，收口自动收集。）

**收尾自检**（post 判据，rc≠0 本步未完成）：`$SPAWN/plan_gate.json` 的 `status=pass`；`$INDEX` 存在且含 `schema: coding-plan-index/v2`；`$SPAWN/confirmed_modules.txt` 每行模块均有 `$SPAWN/{module_id}.params.json`（9 字段 schema 见 params-schema.md）：

```bash
BATCH=$(python3 project/traceability/mounts/scripts/coding_batch.py current-batch --root . | tr -d '\r')
INDEX=project/tasks/coding-$BATCH/coding-plan-index.md; SPAWN=project/tasks/coding-$BATCH/plan/.spawn
python3 - "$INDEX" "$SPAWN" <<'PY'
import json, sys
from pathlib import Path
index, spawn = Path(sys.argv[1]), Path(sys.argv[2])
text = index.read_text(encoding="utf-8")
missing_schema = "coding-plan-index/v2" not in text
gate = spawn / "plan_gate.json"
gate_block = True
if gate.is_file():
    try:
        gate_block = str(json.loads(gate.read_text(encoding="utf-8")).get("status") or "") != "pass"
    except ValueError:
        gate_block = True
ids = [l.strip() for l in (spawn / "confirmed_modules.txt").read_text(encoding="utf-8").splitlines() if l.strip()]
missing = [m for m in ids if not (spawn / f"{m}.params.json").is_file()]
if missing_schema or gate_block or missing:
    print(f"contract-slice 自检失败: gate_block={gate_block} schema_missing={missing_schema} "
          f"params_missing={missing[:5]}")
    sys.exit(1)
print(f"contract-slice 自检通过: {len(ids)} 模块切片就绪")
PY
```

> 幂等：INDEX 已存在 → ⑧ 自跳 init 仅补 blocked；`.arch_*.json` / params 切片重跑覆盖同值；范围与切片不变时本步重入零副作用（② Gate Check 为只读复核，重跑取同值）。

**post（后置门控）** —— 本步完成后确认**产出物**落盘；缺任 → 停步重做，不得自报完成：

```bash
for p in project/tasks; do
  [ -e "$p" ] || { echo "post: 产物缺失 $p"; exit 1; }
done
echo "post: 产物就绪（1 项）"
```

**step 快照（全局回溯点）** —— post 通过后把**本步产物**单独提交并打快照 tag（幂等/非仓不停步；回溯用法见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/snapshot-git-checkpoint.py --trace-root project/traceability --stage swe-coding-plan \
  --node contract-slice --outputs "project/tasks" --repo "" \
  --tag True --tag-prefix "yxspec"
```

**失败埋点（on-failure 协议）** —— 本步**任何失败先记 fault 再停步**（不记就停 = 丢现场；severity/字段纪律与可选参数见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/fault-capture.py record --trace-root project/traceability --stage swe-coding-plan \
  --node contract-slice --phase <gate|execute|post|dispatch|other> \
  --category <gate_missing_input|exec_error|post_missing_output|contract_mismatch|env_dep|prose_ambiguity|other> \
  --rc <失败命令退出码，机械抄> --repro "<可重放的失败命令行，机械抄>" \
  --evidence "<错误输出头几行/缺失路径，机械抄>"
```

> 本步收尾（台账/快照/埋点）按总纲「## 步协议」执行，收尾命令在同一轮响应中一并提交；未按协议收尾 = 本步未完成。
