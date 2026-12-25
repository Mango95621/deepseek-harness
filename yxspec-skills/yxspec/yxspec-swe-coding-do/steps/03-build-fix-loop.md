
> **本步原则**：零阻塞总则：BUILD_RC=2（toolchain 错误）是环境性零阻塞——落 UF 候选，跳过编译验证（最终报告标注「编译未验证」），不停步；fix-loop halt_stuck/halt_max_rounds（≤ max_rounds=3 轮）均跳出循环落 UF 记入最终报告，不中断不静默。修复循环协议权威在宿主 coding-fix-loop（其统一 do Step 11 + verify §6），本命令不复述循环协议；fix worker 必加载 编码规则，修复必须是完整可运行真实实现，禁止 TODO/空函数/return 0 桩。报告只读产物汇总不产新事实：每个数字从 freeze_result.json / coding-result-*.md / INDEX / round 结果现读，不从记忆手编；不自动执行下一步（下一步建议由命令级 advise 按命令编排图渲染，本步正文零路由话语）。

> **UIUE 移植产物只读（本步硬约束）**：编译错误若定位在产品 `HMI/Uiue/` 下（即 `uiue_port.py` manifest 所列文件），**禁止进入 fix-loop 让 LLM 修改**——这些文件由移植工具生成，手改会被 `uiue_port.py --mode verify` 判为漂移。处理：读错误行，判断是「源工程问题」（9.5 残留、未定义符号、LVGL 配置/字体/图片缺失）还是「胶水问题」（HMI-View / Control / Model 的非 Uiue 文件）。胶水问题照常 fix-loop；源工程问题记 UF(`uiue_port_build_error`) 并附错误清单，回 UIUE 工程修复后重跑 step 02 ②-0 移植，本步不硬停（零阻塞总则）。

## 会话台账（Step级）

**step 指标台账** —— post 通过后**必须**追加一行（append-only；停步也照记；字段纪律与可选参数见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/ledger-step.py --trace-root project/traceability --stage swe-coding-do --node build-fix-loop \
  --action "<策略标识，<capability>/<impl>>" \
  --in <输入规模> --out <产出规模> --skipped <跳过数> --retry <重试数> --error <失败数> \
  --summary "<一句话 + 关键计数>"
```

**gate（前置门控）** —— 本步开始前确认**所需输入**就绪；缺任 → 停步，不得自报完成：

```bash
for p in project/tasks; do
  [ -e "$p" ] || { echo "gate: 输入缺失 $p"; exit 1; }
done
echo "gate: 输入就绪（1 项）"
```

**策略：rebuild-fixloop（编译验证 + 修复循环 + 最终报告）** —— 批次反查定位 `$BDIR` → ① 前置判定 → ② 编译（BUILD_RC 三分支）→ ③ 构造 failure_records → ④ 修复循环（≤ 3 轮，委托宿主 coding-fix-loop）→ ⑤ 本轮 passed 模块收口 → ⑥ 重新编译与轮次推进 → ⑦ 最终报告。修复循环协议权威在宿主 coding-fix-loop skill（mode=build_fix，其统一 do Step 11 + verify §6）；**do 侧特有内容的同源规约单源见 `project/traceability/mounts/rules/plan-worker-mod-prompt.md`**（failure_records 构造 + next_action 处置），本策略只保留 do 侧落地动作，不复述循环协议。

**包内依赖（LD-037 自包含，随包 vendored 于 `scripts/`）**：`build_check.py`（= `编译验证技能` 同源副本，C 工程 / b-platform / mpu MPU）；`build_mcu_check.py`（MCU 轨适配层：调宿主 `编译验证技能` 的 `remote_build.py` 远程 Keil Rebuild，并把 GBK 日志规整为与 build_check `--json` 同构的 `errors[]`，退出码对齐 BUILD_RC 三分支）；`fix_loop.py`（`coding-fix-loop`）；`transition.py`（`coding-state-transition`，--mark-success）；worker role 正文 `project/traceability/mounts/prompts/yxspec-coding-worker.md`（fix worker 必加载宿主 `编码规则`）——不向工作区根 `.claude/` 铺设任何文件；`yxspec-upstream-feedback`（⑦ UF 候选逐条生成 `/yxspec:feedback create` 命令）走 link_skills 挂载（dist 包技能，天然在位）。

**依赖存在性门（先于 ①；缺失即停，不铺设）**：

```bash
S=project/traceability/mounts/scripts
for p in $S/build_check.py $S/build_mcu_check.py $S/build_failure_records.py $S/fix_loop.py $S/transition.py \
         $S/track_env.py $S/helpers/__init__.py "$CODING_RULES_DOC" \
         project/traceability/mounts/prompts/yxspec-coding-worker.md; do
  [ -e "$p" ] || { echo "依赖缺失: $p"; exit 1; }
done
```

**① 批次定位 + 前置判定**（done 模块数=0 → 跳过编译直接进 ⑦；INDEX 终态统计为唯一判据）：

```bash
BATCH=$(python3 project/traceability/mounts/scripts/coding_batch.py current-batch --root . | tr -d '\r')
BDIR=project/tasks/coding-$BATCH
INDEX=$BDIR/coding-plan-index.md
DO_DIR=$BDIR/do
# 编译路由随轨：BUILD_ROUTE / BUILD_PLATFORM / MAP_GLOB / PROJECT_PATH（以批次 INDEX 为权威）；后续每块首行重跑本序幕
TE=$(python3 project/traceability/mounts/scripts/track_env.py --index "$INDEX") || exit $?; eval "$TE"
```

**② 编译**（每轮 `--rebuild` = 先 clean-all 再 build-all，保证干净基线）——**按轨分流编译入口**（`track_env` 给出 `BUILD_ROUTE` / `BUILD_PLATFORM`）：
- `BUILD_ROUTE=build_check`：包内 `build_check.py`（= 编译验证技能 同源）。**必须显式传 `--platform "$BUILD_PLATFORM"`**—— `project/config/yxspec.json` 无 `.platform` 字段、关键词扫描也不命中，未配置平台时 build_check 报错 rc=2（须先在 `PLATFORMS` 登记平台产物集，并在 `project/config/yxspec.json` 或 `--platform` 声明平台）。
- `BUILD_ROUTE=keil_remote`（MCU 轨，MCU Keil 工程不在 build_check 平台表内）：包内 `build_mcu_check.py --src-root "$PROJECT_PATH"` 调宿主 `编译验证技能/scripts/remote_build.py --mode full`（解释器：`YXSPEC_MCU_BUILD_PY` > `py.exe -3.11` > 装有 paramiko 的本解释器），日志规整为同构 JSON；退出码 0=0 Error / 1=有错误（进修复循环）/ 2=环境（无 Windows Python、SSH 不通、UV4 缺失、MCU 源码仓未检出）→ 零阻塞落 UF，⑦ 报告标注「编译未验证（原因）」。

```bash
BATCH=$(python3 project/traceability/mounts/scripts/coding_batch.py current-batch --root . | tr -d '\r')
INDEX=project/tasks/coding-$BATCH/coding-plan-index.md; DO_DIR=project/tasks/coding-$BATCH/do
TE=$(python3 project/traceability/mounts/scripts/track_env.py --index "$INDEX") || exit $?; eval "$TE"
if [ "$BUILD_ROUTE" = "keil_remote" ]; then
  python3 project/traceability/mounts/scripts/build_mcu_check.py --src-root "$PROJECT_PATH" --json \
    > "$DO_DIR/build_result.json" 2> "$DO_DIR/build_result.log"
else
  python3 project/traceability/mounts/scripts/build_check.py --rebuild --json ${BUILD_PLATFORM:+--platform "$BUILD_PLATFORM"} \
    > "$DO_DIR/build_result.json" 2> "$DO_DIR/build_result.log"
fi
BUILD_RC=$?; echo "BUILD_RC=$BUILD_RC（route=$BUILD_ROUTE platform=${BUILD_PLATFORM:-auto}）"
# 体积归因（链接 map → 按对象 flash/RAM 占用；map 未命中则 available:false，零阻塞）
python3 project/traceability/mounts/scripts/build_size_report.py \
  --map-glob "$MAP_GLOB" \
  --build-log "$DO_DIR/build_result.log" \
  --output "$DO_DIR/build_size.json"
```

`build_result.log` = 控制台原文落盘（③ 的回退证据）；`build_size.json` = **体积事实不是门禁**：容量溢出不可由 fix worker 在 ≤3 轮内收敛，故不进 failure_records，只作 ⑦ 报告与人工裁决输入（不设任何阈值）。

BUILD_RC 三分支（rc 语义判定表）：**0** → 编译通过进 ⑦；**1** → 读 `build_result.json` 的 `errors[]` 进 ③~⑥ 修复循环（`errors[]` 为空时由 ③ 按 `build_result.log` 回退抽取可修复行；仅有容量类行 ⇒ 无可修复项，跳修复循环直接进 ⑦ 并把容量事实记入报告）；**2** → toolchain 错误 → **零阻塞**：落 UF 候选，跳过编译验证（⑦ 最终报告标注「编译未验证」），进 ⑦。

**③ 构造 failure_records**（独占脚本，拆自原 Step 11.3 inline python3 -c；对齐历史产物格式——error_signature 的 col 为正整数才拼入，col=0/缺失省略；evidence_files=[build_result 或 build_log 路径]）。宿主 `build_check.py` 的 `errors[]` 走结构化正则，链接期的「带盘符源级 undefined reference」与「region/FLASH/RAM 容量」两形态都进不去（表现为 rc=1 而 `errors[]=[]`）——故本步同时落 `build_result.log` 并在 `errors[]` 为空时回退：可修复行（undefined reference / multiple definition / implicit declaration / fatal error / `file:line[:col]: error:` / 头文件缺失）补进 records，容量类行**排除**（计数提示，事实归 `build_size.json`）：

```bash
python3 project/traceability/mounts/scripts/build_failure_records.py \
  --build-result "$DO_DIR/build_result.json" \
  --build-log "$DO_DIR/build_result.log" \
  --output "$DO_DIR/failures_round${N}.json"
```

failure_records 消费方（宿主 `fix_loop.py build-spawn-params`）归因 module_id：优先 `error_signature` 的 file 段，非 compile_error 类型再由 `extra_context.source_file` 兜底；**归因失败不再静默丢弃**——输出 `module_id=None` + `attribution_failed=true` 的登记项，供编排器人工归因 / 落 UF 候选（ISS-029）。

**④ 修复循环（委托宿主 coding-fix-loop，≤ 3 轮，N = 1..3）**——按宿主 coding-fix-loop skill 执行（mode=build_fix），单轮四步：① `fix_loop.py build-spawn-params` 拿 spawn 参数 ② 滑窗并行 spawn fix-worker（并发 ≤5，prompt 含 fix_context/previous_failures/baseline_action=evolve/max_tasks=1）③ 收集 worker results 写 `worker_results_round${N}.json` ④ `fix_loop.py process-results` 整理结果。**派发同 spawn 步盲派发通道**（渲染落盘 `$DO_DIR/.spawn/prompt_fix_r${N}_{module_id}.md` + `prompt_sha256` → 派发，渲染产物全文不进调度器上下文；通道详见 spawn-coding-workers 步策略 ③ 与 worker-contract）。**派发纪律（工具调用粒度）**：同一批次发出全部窗口内派发（一条消息 N 个 invoke），禁止逐个阻塞等待。

```bash
python3 project/traceability/mounts/scripts/fix_loop.py --action build-spawn-params --mode build_fix \
  --failure-records-json "$DO_DIR/failures_round${N}.json" \
  --round ${N} --result-dir "$DO_DIR/" > "$DO_DIR/spawn_round${N}.json"
# worker results 收集后：
python3 project/traceability/mounts/scripts/fix_loop.py --action process-results --mode build_fix \
  --failure-records-json "$DO_DIR/failures_round${N}.json" \
  --worker-results-json "$DO_DIR/worker_results_round${N}.json" \
  --round ${N} --result-dir "$DO_DIR/" > "$DO_DIR/round${N}_result.json"
```

读 `round${N}_result.json` 的 `next_action`：

| next_action | 动作 |
|-------------|------|
| `all_passed` | 跳出循环，进 ⑦ |
| `halt_stuck` | 任一模块 verify_stuck，跳出，stuck 模块落 UF，⑦ 标 verify_stuck |
| `halt_max_rounds` | 已达 3 轮上限，跳出，未解决错误落 UF，⑦ 记录 |
| `continue` | ⑤ 收口本轮 passed 模块 + ⑥ 重新编译 |

**⑤ 本轮 passed 模块收口**——对每轮 `passed_modules` 走 spawn-coding-workers 步同源收口序列（`project/traceability/mounts/rules/closeout-branches.md`「10.2」：review-gate → 写索引 → git → mark-success；实现：`python3 project/traceability/mounts/scripts/transition.py --mark-success ...`）。

**⑥ 重新编译与轮次推进**：

```bash
BATCH=$(python3 project/traceability/mounts/scripts/coding_batch.py current-batch --root . | tr -d '\r')
INDEX=project/tasks/coding-$BATCH/coding-plan-index.md; DO_DIR=project/tasks/coding-$BATCH/do
TE=$(python3 project/traceability/mounts/scripts/track_env.py --index "$INDEX") || exit $?; eval "$TE"
if [ "$BUILD_ROUTE" = "keil_remote" ]; then
  python3 project/traceability/mounts/scripts/build_mcu_check.py --src-root "$PROJECT_PATH" --json \
    > "$DO_DIR/build_result.json" 2> "$DO_DIR/build_result.log"
else
  python3 project/traceability/mounts/scripts/build_check.py --rebuild --json ${BUILD_PLATFORM:+--platform "$BUILD_PLATFORM"} \
    > "$DO_DIR/build_result.json" 2> "$DO_DIR/build_result.log"
fi
BUILD_RC=$?; echo "BUILD_RC=$BUILD_RC"
python3 project/traceability/mounts/scripts/build_size_report.py \
  --map-glob "$MAP_GLOB" \
  --build-log "$DO_DIR/build_result.log" \
  --output "$DO_DIR/build_size.json"
```

- BUILD_RC=0 → 退出循环进 ⑦
- BUILD_RC=1 且 N<3 → N=$((N+1))，按 ③ 构造下轮 failure_records
- BUILD_RC=1 且 N==3 → 退出循环，未解决错误落 UF，进 ⑦
- BUILD_RC=2 → toolchain 错误 → **零阻塞**：落 UF，跳过编译验证，进 ⑦

**⑦ 最终报告**——按 `project/traceability/mounts/templates/final-report.md` 填充。数据源：freeze_result.json + 全部 coding-result-*.md + INDEX + round 结果，每个数字现读不从记忆手编。UF 候选逐条调宿主 `yxspec-upstream-feedback` skill 生成 `/yxspec:feedback create` 命令（`feedback_command_ready=false` 的列 `missing_required_fields`，不编造命令）。报告含 freeze/编码/rebake/UF 全阶段汇总。

**收尾自检**（post 判据，rc≠0 本步未完成）：done 模块数>0 时 `build_result.json` 已落盘；最终报告已产出（模板各段填充完整）；INDEX 无 coding/planning 过渡态。**权威判据 = INDEX YAML frontmatter `modules[]`**（本 cell 无 plan_io 副本，内联解析；17 列表格是人读视图，列序会漂移，禁止按列位 regex 取 status）：

```bash
BATCH=$(python3 project/traceability/mounts/scripts/coding_batch.py current-batch --root . | tr -d '\r')
INDEX=project/tasks/coding-$BATCH/coding-plan-index.md; DO_DIR=project/tasks/coding-$BATCH/do
python3 - "$DO_DIR" "$INDEX" <<'PY'
import json, re, sys
from pathlib import Path
import yaml
do_dir, index = Path(sys.argv[1]), Path(sys.argv[2])
text = index.read_text(encoding="utf-8")
head = text.split("\n## ", 1)[0]          # header 区（## 之后是表格人读视图）
data = yaml.safe_load(head) or {}
modules = data.get("modules") or []
problems = []
done_cnt = 0
for m in modules:
    mid, status = str(m.get("module_id") or ""), str(m.get("status") or "")
    if not re.fullmatch(r"MOD-\d+", mid):
        continue
    if status in {"coding", "planning"}:
        problems.append(f"{mid} 过渡态: {status}")
    if status == "done":
        done_cnt += 1
if done_cnt > 0 and not (do_dir / "build_result.json").is_file():
    problems.append(f"done={done_cnt} 但 build_result.json 未落盘")
print("build 自检失败: " + "; ".join(problems) if problems else f"build 自检通过: done={done_cnt} 编译产物就绪")
sys.exit(1 if problems else 0)
PY
```

> 幂等：`build_result.json` 已存在且 BUILD_RC ∈ {0,1,2} → 重入按 rc 直接分流；round 中途断 → 已落盘的 `round${N}_result.json` 轮不重放，从 N 续；强制重编译删 `build_result.json` 重跑。本步是 flow 最后一步——⑦ 报告输出即整条 flow 完成，「建议 /yxspec:swe-static-verify」由命令级 advise 按命令编排图渲染，正文零路由话语。

**post（后置门控）** —— 本步完成后确认**产出物**落盘；缺任 → 停步重做，不得自报完成：

```bash
for p in project/tasks; do
  [ -e "$p" ] || { echo "post: 产物缺失 $p"; exit 1; }
done
echo "post: 产物就绪（1 项）"
```

**step 快照（全局回溯点）** —— post 通过后把**本步产物**单独提交并打快照 tag（幂等/非仓不停步；回溯用法见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/snapshot-git-checkpoint.py --trace-root project/traceability --stage swe-coding-do \
  --node build-fix-loop --outputs "project/tasks" --repo "" \
  --tag True --tag-prefix "yxspec"
```

**失败埋点（on-failure 协议）** —— 本步**任何失败先记 fault 再停步**（不记就停 = 丢现场；severity/字段纪律与可选参数见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/fault-capture.py record --trace-root project/traceability --stage swe-coding-do \
  --node build-fix-loop --phase <gate|execute|post|dispatch|other> \
  --category <gate_missing_input|exec_error|post_missing_output|contract_mismatch|env_dep|prose_ambiguity|other> \
  --rc <失败命令退出码，机械抄> --repro "<可重放的失败命令行，机械抄>" \
  --evidence "<错误输出头几行/缺失路径，机械抄>"
```

> 本步收尾（台账/快照/埋点）按总纲「## 步协议」执行，收尾命令在同一轮响应中一并提交；未按协议收尾 = 本步未完成。
