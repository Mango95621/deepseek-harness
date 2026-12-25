
> **本步原则**：引擎唯一权威：渲染/检测/偏差/补丁与收敛判定全部由 `scripts/engine/` 脚本裁决，本步只按参数调引擎、核对收敛、写报告与摘要，不自造测量逻辑。门控改码：`--apply` 必给 `--iters` 上限、收敛即停；改码范围**只限 fix-map 登记文件的坐标行**，改前记 git 基线、改后以 `git diff --name-only` 审计夹带（发现越界即 stop-and-report）；未开 `--fix` 时只报告、`--apply` 不生效。不静默降级：适配器缺失/未实现必需函数、`lvgl` 通道无 `autotune_dump`、spec 缺失一律 rc=2 停步并逐条报缺什么，禁止带病出结论。精度诚实：`auto` 有 dump 走 lvgl（权威坐标），像素通道文本元素质心受字号偏移，只作存在性/粗位置——结论里必须标注所用通道。rc=1（未收敛）**不是停步**：报告/偏差/补丁已落盘，按结论人工核；rc=2/3 才停步上报、不得 `--next`。

## 会话台账（Step级）

**step 指标台账** —— post 通过后**必须**追加一行（append-only；停步也照记；字段纪律与可选参数见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/ledger-step.py --trace-root project/traceability --stage ui-autotune --node autotune-loop \
  --action "<策略标识，<capability>/<impl>>" \
  --in <输入规模> --out <产出规模> --skipped <跳过数> --retry <重试数> --error <失败数> \
  --summary "<一句话 + 关键计数>"
```

**gate（前置门控）** —— 本步开始前确认**所需输入**就绪；缺任 → 停步，不得自报完成：

```bash
for p in project/inputs/ui-autotune; do
  [ -e "$p" ] || { echo "gate: 输入缺失 $p"; exit 1; }
done
echo "gate: 输入就绪（1 项）"
```

**策略：closed-loop（UI 位置调优闭环，autotune）** —— 引擎唯一权威：`project/traceability/mounts/references/autotune-engine.md`（流水线六步 / 子命令 / spec schema / 适配器契约 / 已知限制）+ `project/traceability/mounts/scripts/`（4 个脚本随本 cell 自包含）。源 `ui_pos_loop.sh`（bash 闭环编排器）逐逻辑搬运为本 cell 的 `scripts/run.py`（本仓运行环境无 bash；逐段对账表见 run.py docstring），另收编源 Worker Step 1/4/5 的预检、改动审计与摘要。**本策略只按参数调引擎、核对收敛、写报告与摘要——不自造测量/补丁逻辑。**

```bash
python3 project/traceability/mounts/scripts/autotune-closed-loop.py --root . \
  --spec-file "project/inputs/ui-autotune/spec.json" --fixmap-file "project/inputs/ui-autotune/fixmap.yaml" \
  --out-dir project/inputs/ui-autotune \
  --runtime-dir project/traceability/invocations/ui-autotune --report project/inputs/ui-autotune/ui-autotune-report.md \
  --summary project/inputs/ui-autotune/run-summary.json \
  --screen "<目标屏 key；本轮非闭环调用留空>" --adapter "<root>/scripts/ui_autotune_adapter.sh" \
  --adapter-shell bash \
  --detect <auto|pixel|lvgl> --iters <最大迭代> --tol <容差 px> \
  [--fix] [--apply] --coding-guide "<编码规则文档>" --json
```

**用户参数**：`--screen` / `--detect` / `--iters` / `--tol` / `--fix` / `--apply` / `--adapter` 取自用户本次调用（未指定按 config 默认：`detect=auto`、`iters=3`、`tol=8`、不加 `--fix`/`--apply`）。`--screen` 留空 = 本轮为规格通道调用 → **本步自跳**（写报告 + `status=skipped` 摘要，rc=0；源「范围外步幂等自跳」先例 = sqt-script-gen mode-scope）。

**rc 语义**：`0` 收敛（或规格通道自跳）；`1` **完成但未收敛**——报告/偏差/补丁已落盘，**不是停步**，按结论人工核（源 loop.sh `exit 1` 同语义）；`2` **硬阻塞停步**（spec 缺失 / 适配器不存在或未实现必需函数 / `lvgl` 通道无 `autotune_dump` / `--iters < 1` / `--apply` 而编码规则源缺失 / 适配器加载器不可用）→ 逐条报缺什么，禁止带病出结论、不得 `--next`；`3` **引擎或适配器执行失败**（渲染 / 检测 / 偏差 / 修复 / 重编译非零退出）→ 停步上报。

**检测通道（精度诚实）**：`auto` = 适配器有 `autotune_dump` 走 `lvgl`（`[DUMP]` 权威坐标，驱动修复），否则 `pixel`；像素通道文本元素质心受字号影响，只作存在性/粗位置（`--tol` 需按字号放宽）。结论与台账必须标注本轮实际通道。

**收敛判定（照源口径）**：`SHIFTED == 0` 即停自动修复迭代；收敛 = `SHIFTED=0 且非 optional 的 MISSING=0 且 MISMATCH=0 且 DUP=0`（optional 元素缺失不阻断）。`MISMATCH`/`DUP`（身份/重影）与 `MISSING`（未接线）不是坐标问题——`fix` 只修 `SHIFTED`，存在即停迭代待人工核。**未收敛归因（逐条给结论）**：fix-map 缺失 / 宏非数字 / `align` 模式非唯一匹配 / 根因非坐标（`translate` 等）——先核对 fix-map 候选与实际坐标宏的对应关系，再谈改码。

**门控改码纪律（源「注意」② + Worker Step 1.5/4）**：`--fix` 开修复段（默认 dry-run 只出补丁，不碰文件）；`--apply` 才真正改码 + 调适配器 `autotune_build` 重编译 → 重渲染重检测 → 收敛即停。**必给 `--iters` 上限**（旧 `0`=不迭代的魔法值已剥除，`<1` 直接 rc=2，防空转）。改码范围**只限 fix-map 登记文件的坐标行**：`--apply` 前先记 `git diff --stat` 基线（`project/traceability/invocations/ui-autotune/git-baseline.txt`），改后以 `git diff --name-only` 与补丁登记文件对账，**发现夹带即 stop-and-report**（报告「改动与审计」节如实列基线 / 登记文件 / diff 清单 / 夹带判定）。改 `.c` 前必读工程编码规则（`工程编码规则文档`，宿主技能库按名加载；**缺失即 rc=2 BLOCK**，禁止凭记忆改码）——坐标宏不涉分层/类型/IPC，遵守其禁止事项与注释风格即可。

**fix-map 取用（源内部矛盾已裁决，登记见迁移报告）**：源 `ui_pos_loop.sh` 只认 `spec.fixmap`，而源 Worker Step 2 却要求用户「确认元素→宏映射后补 fixmap.yaml」——两处不自洽。本仓取法：`spec.fixmap` 优先，未声明时回落 `project/inputs/ui-autotune/fixmap.yaml`（显式默认，非魔法值），报告/摘要标注实际取用来源；两处都缺 → 补丁全跳过、迭代即停（**不误报「已修」**）。

**外部依赖（声明不搬）**：① 适配器 `<root>/scripts/ui_autotune_adapter.sh`（业务仓侧 bash 函数库：`autotune_snapshot <screen> <out.ppm>` 必需，`autotune_dump <screen> <out.log>` / `autotune_build` 可选——缺失时对应通道降级/跳过并如实记入报告；缺适配器一律 rc=2，不静默降级）；② `编码规则`（仅 `--apply` 强制）。本命令不代实现适配器、不搬移业务仓产物。

**产物与留痕**：报告 `project/inputs/ui-autotune/ui-autotune-report.md`（迭代记录 / 逐元素判定（OK→SHIFTED→MISSING→ID_MISMATCH→ID_DUP，带 Δ）/ 末次偏差全文 / 改动与审计 / 结论）、摘要 `project/inputs/ui-autotune/run-summary.json`（源 Worker「返回摘要」契约：`status` / `screen` / `detect` / `iters` / `result{ok,shifted,missing,mismatch,dup}` / `report` / `applied` / `pending_fix` / `stray_changes`）、留痕 `project/traceability/invocations/ui-autotune/`（`detected_<n>.json` / `deviations_<n>.{json,md}` / `patch_<n>.md` / `shot_<n>.ppm` / `dump_<n>.log` / `git-baseline.txt`）。**复述结论（必做）**：把「已收敛 / SHIFTED=N / MISSING=N / MISMATCH=N / DUP=N + 检测通道 + 报告路径」逐条向用户复述，并把 `--json` 计数抄进台账 `ledger/step record`（decision/signal 字段补未收敛归因）。

**幂等**：报告与摘要重算覆盖；留痕按迭代序号追加（append-only）；未收敛不写「已收敛」结论（宁停不假绿）。

**post（后置门控）** —— 本步完成后确认**产出物**落盘；缺任 → 停步重做，不得自报完成：

```bash
for p in project/inputs/ui-autotune/ui-autotune-report.md project/inputs/ui-autotune/run-summary.json project/traceability/invocations/ui-autotune; do
  [ -e "$p" ] || { echo "post: 产物缺失 $p"; exit 1; }
done
echo "post: 产物就绪（3 项）"
```

**step 快照（全局回溯点）** —— post 通过后把**本步产物**单独提交并打快照 tag（幂等/非仓不停步；回溯用法见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/snapshot-git-checkpoint.py --trace-root project/traceability --stage ui-autotune \
  --node autotune-loop --outputs "project/inputs/ui-autotune/ui-autotune-report.md project/inputs/ui-autotune/run-summary.json project/traceability/invocations/ui-autotune" --repo "" \
  --tag True --tag-prefix "yxspec"
```

**失败埋点（on-failure 协议）** —— 本步**任何失败先记 fault 再停步**（不记就停 = 丢现场；severity/字段纪律与可选参数见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/fault-capture.py record --trace-root project/traceability --stage ui-autotune \
  --node autotune-loop --phase <gate|execute|post|dispatch|other> \
  --category <gate_missing_input|exec_error|post_missing_output|contract_mismatch|env_dep|prose_ambiguity|other> \
  --rc <失败命令退出码，机械抄> --repro "<可重放的失败命令行，机械抄>" \
  --evidence "<错误输出头几行/缺失路径，机械抄>"
```

> 本步收尾（台账/快照/埋点）按总纲「## 步协议」执行，收尾命令在同一轮响应中一并提交；未按协议收尾 = 本步未完成。
