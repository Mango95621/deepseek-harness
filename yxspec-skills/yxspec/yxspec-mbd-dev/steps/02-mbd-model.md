
> **本步原则**：规范先行：建模前必须经 Read 加载 mbd-modeling-skill / mbd-arch-skill / mbd-naming-skill / mbd-check-rules 正文（系统提示里的描述行不算加载），未加载不得进入建模；每次执行均须重新加载，不得以「已掌握/历史会话已加载」为由省略。建模前预检（R7 强制）：逐条核对 scope_items 在信号契约与 FixedStep 时基下可表达——发现范围要求超出契约表达能力或任务书内部矛盾，立即停止建模并走上游反馈（根因在上游任务书），禁止窄口径静默消化。零静默降级：MATLAB 会话不可用（MCP attach 失败/崩溃）、Stateflow 原生断言、断言绕行探地失败，一律停止呈报用户交其决定——不得静默回退 mock / XML 直写。存储类配置（F1-G2 强制）：按 rte_contract 每信号 storage_class 做 coder mapping（IN=ImportedExtern / OUT=ExportedGlobal），不配置会让 ERT 落 ExtU/ExtY 结构体、wrapper 通路断裂且编译不报错（历史事故 P0）。布局只落网格基线即可——精修由本命令末步（codegen 后旁路）派发布局 agent 执行；本步产出的 slx 即 ERT codegen 唯一权威，定版后不再改动（布局优化不回写本文件）。

## 会话台账（Step级）

**step 指标台账** —— post 通过后**必须**追加一行（append-only；停步也照记；字段纪律与可选参数见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/ledger-step.py --trace-root project/traceability --stage mbd-dev --node mbd-model \
  --action "<策略标识，<capability>/<impl>>" \
  --in <输入规模> --out <产出规模> --skipped <跳过数> --retry <重试数> --error <失败数> \
  --summary "<一句话 + 关键计数>"
```

**gate（前置门控）** —— 本步开始前确认**所需输入**就绪；缺任 → 停步，不得自报完成：

```bash
for p in project/tasks/mbd-dev/plan project/tasks/mbd-dev/.spawn/rte_contract.json; do
  [ -e "$p" ] || { echo "gate: 输入缺失 $p"; exit 1; }
done
echo "gate: 输入就绪（2 项）"
```

**策略：matlab-mcp（阶段 2 · MATLAB MCP 真实建模 + ERT codegen + 校核）** —— 产物相对本仓 `project/source/app_src/mbd_gen/<module>/`：`<model>.slx`（真实 MATLAB 建模）+ ERT 生成代码（.c/.h/rtwtypes.h）+ `mbd_codegen_manifest.json` + `mbd-model-check-report.md`。建模规格源 = 建模任务书（`rte_signals` / `tasks` / `scope_items` / `swrs_primary`）与 SW-SRS/SW-ARCH 契约——状态机语义/数量/迁移条件/时序**以任务书与需求契约为准，不依赖规格 yaml 文件**。门控规则正文（L1~L5 五层闭环 / 三重防幻觉锁止 / 切片收敛 / 量化门槛 / 核对清单 7.1~7.9）在 `project/traceability/mounts/rules/mbd-gate-skill.md`，需求条目绑定口径在 `project/traceability/mounts/rules/mbd-req-skill.md`——**Gate Check 前必须加载**。幂等：逐模块按产物自跳（`project/source/app_src/mbd_gen/<module>/mbd_codegen_manifest.json` 声明文件齐备 → 该模块已完成，不重算）；删该模块产物即重跑该模块。

## ⓪ 批次变量（本步 Bash 的前置取值，先跑）

```bash
BATCH=$(python3 project/traceability/mounts/scripts/coding_batch.py current-batch --root . | tr -d '\r')
BDIR=project/tasks/coding-$BATCH
ARCH=$BDIR/plan/.arch_modules.json
```

> 执行环境纪律：**Bash 中禁止 heredoc 内嵌多行 Python**（引号/f-string/中文/yaml 混合易触发 shell 转义冲突）——需多行脚本时统一用 Write 落 `project/tasks/mbd-dev/.spawn/_tmp_*.py` 再执行，用后删除（不纳入版本控制）。下面是本步唯一需要落盘的小 JSON，直接用 Write 工具写，不经 Bash。

## ① 规范强制加载 + 加载证据落盘（未加载不得建模）

按本步 md 顶部的规范清单，**逐份用 Read 加载正文**（系统提示里的描述行不算加载）；加载成功后用 **Write 工具**落证据文件 `project/tasks/mbd-dev/.spawn/skill-load.json`（schema `yxspec.mbd-skill-load/v1`，`skills[]` 按 `mbd-modeling-skill,mbd-naming-skill,mbd-arch-skill,mbd-check-rules` 顺序，`loaded_at` 为当前时间）：

```json
{"schema": "yxspec.mbd-skill-load/v1",
 "skills": ["mbd-modeling-skill", "mbd-naming-skill", "mbd-arch-skill", "mbd-check-rules"],
 "loaded_at": "YYYY-MM-DD HH:mm:ss"}
```

- **每次执行均须重新加载**（不得以「已掌握 / 历史会话已加载」为由省略）；加载即 Read 调用记录（软宣言，无机器门禁——执行者自查）。
- 证据文件缺失/损坏/缺项 → ② 的 pre-model 门禁 rc=2（fail-closed）；同会话已存在且 `skills[]` 匹配 → 复用不重载。
- 布局/命名以加载后的规则为准；**任何简化/偏离必须在 ⑧ 报告登记**（避免「先生成再修」式偏离失察）。

## ② 前置门禁（rc=2 即停）

```bash
python3 project/traceability/mounts/scripts/mbd_gate.py --gate model --phase pre \
  --arch-modules "$ARCH" --plan-dir project/tasks/mbd-dev/plan --rte-contract project/tasks/mbd-dev/.spawn/rte_contract.json \
  --rte-file project/source/app_src/rte/ASW_RTE.h --gen-root project/source/app_src/mbd_gen \
  --sw-if-dir project/specs/sw-arch/sw-if --skill-load project/tasks/mbd-dev/.spawn/skill-load.json \
  --scope-rules project/config/mbd-scope-rules.yaml --json
```

门禁内含 5 项（全过才可进 ③）：任务书目录 + 每 mbd 模块任务书就绪 → `rte_contract.json` 就绪且 schema 为 v2（v1 旧契约阻断）→ **RTE 契约覆盖度**（每 mbd 模块 signals≥1 + sw-if 提取基线非空 + 无 `contract_src=fallback` 标记）→ **scope 可表达性门**（规则包外置，R4/R6）→ **skill 加载证据门**。任一不过 → 停步并按失败原因回上游修复（任务书/契约问题回阶段 1；缺件回 swe-coding-plan）。

> `false` 为显式逃生（旧 `--skip-skill-check` 的布尔显式默认，交付不建议开）：仅调试/兼容时置 `true` 跳过 skill 加载证据门，其余四项仍全查。

## ③ MATLAB 环境探测（fail-closed）

```text
mcp__matlab__detect_matlab_toolboxes
```

- R2025b + **Simulink / Stateflow / Simulink Coder / Embedded Coder** 均须就绪；
- 会话 attach 失败 / 探测异常 → **停止**，向用户呈报（MATLAB 不可用属外部依赖问题，由用户决定启用/修复环境）——**不得**回退 mock 或 XML 直写；
- MATLAB 落盘调用互斥：本步的 ModelAdvisor 校核等落盘调用前后必须走全机互斥锁 `project/traceability/mounts/scripts/matlab_lock.py`（`matlab_locked()` 上下文或 `probe` 自检）；锁不可得时如实标 BLOCKED 排队重试，**禁止无锁裸跑**（与 verify_layout / audit_model / run_mil_batch 同一把锁）。

## ④ Stateflow 原生断言绕行探地实验（UF-20260901-006；每批次建模前先做）

已知边界（实测）：输入端口 ≥5 → sim/codegen 前置触发原生断言 `object[id] != nullptr`；2 输入控制组通过；与动作复杂度无关。待办绕行方向：**输入打包为单端口（vector/bus）**。每批次建模前先探地证实：

1. 控制组：2 输入端口小 chart（已知 pass 基线）→ `sim()` 通过；
2. 实验组：与目标模块同输入数打包为单端口 vector/bus → `sim()` 及 codegen 前置（`slbuild`）验证；
3. 结论：绕行有效 → 按打包布局建模；**断言仍触发** → **停止**，向用户呈报证据（实验矩阵 + 完整报错栈），交用户决定（升级 MATLAB / 采用其它绕行 / 接受「LOAD+结构核验」交付标准）——**不得静默降级**。

## ⑤ 逐模块真实建模（MATLAB MCP）

对每 mbd 模块 `<module>`（`module_name`），按建模任务书与需求契约：

1. 读任务书（`rte_signals` / `tasks` / **`scope_items`** / `swrs_primary`）与 SW-SRS/SW-ARCH 契约——语义/数量/迁移条件/时序均以任务书与需求契约为准。
2. **建模前预检（R7 强制）**：逐条核对 scope_items —— ① `in_model: true` 项在信号契约（rte_signals 端口/值域）与 FixedStep 时基下**可表达**；② 发现「范围要求超出契约表达能力」（如场景时序引擎要求 N 场景而端口值域不够、要求计时逻辑但无周期定义）或任务书内部矛盾（建模范围 vs wrapper 边界两节冲突）→ **立即停止建模，走上游反馈上报**（根因在上游任务书）并呈报用户裁决；**禁止窄口径静默消化**（历史教训：MOD-003~006 时序类范围项全部未进模型且无任何上报，校核报告仍写「1:1」——该口径已废除）。
3. 用 MATLAB API（脚本文件 `project/tasks/mbd-dev/workbench/gen_<model>.m` 或 MCP 逐命令）真实建模：`new_system` → 子系统/Stateflow chart → 输入输出端口 → 布局/命名按已加载的建模/命名/架构规范硬约束（网格布局、信号流 L→R、MAB 规范）。**布局只落网格基线即可**——精修由本命令末步（codegen 后旁路）派发布局 agent 执行；本步产出的 slx 即 ERT codegen 唯一权威，**定版后不再改动**（布局优化不回写本文件）。`scope_items` 中 `in_model: true` 的项逐条落模型元素（state/transition/timer/port），**时序类项必须真实落 Stateflow 计时算子（after/Duration/计数状态）**，不得只建状态拓扑而把时序留给 wrapper。
4. 输入打包：若断言绕行生效（④），输入经 vector/bus 单端口进 chart 后解包；输出按 RTE 契约。
5. `save_system` 落 `project/source/app_src/mbd_gen/<module>/<model>.slx`；MATLAB 内 `sltest`/`sim` + 结构核验（状态数/迁移数/数据数：**以 scope_items 逐项推导的预期结构为核对基准**，防止建模漂移；历史硬编码基线仅作参考不再作权威）。
6. **存储类配置（F1-G2 强制）**：按 rte_contract 每信号的 `storage_class` 字段执行 coder mapping 配置——

   ```matlab
   coder.mapping.utils.create(m);
   cm = coder.mapping.api.get(m);
   setDataDefault(cm,'Inports','StorageClass','ImportedExtern');
   setDataDefault(cm,'Outports','StorageClass','ExportedGlobal');
   ```

   默认值以契约字段为准：IN=ImportedExtern / OUT=ExportedGlobal → 生成裸全局符号，wrapper 桥接面稳定；不配置则 ERT 落 `ExtU/ExtY` 结构体，wrapper 数据通路断裂且编译不报错（历史事故 P0）。配置结果由 ⑨ 的符号桥接门（`check_port_bridge`）兜底验证。
7. **assertion / crash 触发** → 停止呈报（同 ④）。

## ⑥ ERT codegen（Simulink Coder）

- 模型配置：ERT 系统目标文件 + FixedStep（任务书 `period_ms`）+ 生成代码落点 `project/source/app_src/mbd_gen/<module>/`；
- `slbuild`（或 codegen 前置链）产 `model_c` / `model_h` / `rtwtypes.h`；
- codegen 触发 slsf 断言 → 停止呈报（同 ④）。

## ⑦ manifest 声明（R3 契约）

产 `project/source/app_src/mbd_gen/<module>/mbd_codegen_manifest.json`：

```json
{"model": "<model>.slx", "model_c": "...", "model_h": "...", "rtwtypes_h": "rtwtypes.h",
 "wrapper_c": "<module>_mbd_wrapper.c",
 "origin": "matlab-mcp",
 "derived_from": ["<yaml 相对路径>/…任务书…"]}
```

字段名与 `mbd_contract.load_codegen_manifest` 消费一致（`model_c`/`model_h`/`rtwtypes_h` 必声明且文件存在非空）。**`origin` 为 MCP 真实性链标记（本阶段唯一写入点）**：本阶段（MATLAB MCP 真实建模+codegen）产出必须写 `"origin": "matlab-mcp"`，供下游阶段（codegen 步产物真实性守门）消费；非 MCP 真实链（stub/mock/XML 直写降级）**不得填该值**（填了即造假）。

## ⑧ 校核报告（结构 + scope 推导 + MAB + RTE + wrapper 五节）

每模块产 `project/source/app_src/mbd_gen/<module>/mbd-model-check-report.md`：

1. **生成结构**：manifest + `model_c`/`model_h`/`rtwtypes_h` 存在性（`check_mbd_generated`）；
2. **scope 逐项推导表（R7 强制）**：引用 `check_mbd_scope.py` 输出的推导表 JSON（scope_items 逐条 → 模型元素证据：状态名/迁移条件/计时算子/端口符号），逐条给 pass/fail；**禁止无推导表写「任务书语义 1:1」类总结论**（历史教训：报告曾写「状态数 5｜灯光状态机+故障双频+刹车｜1:1」而实际 5 态中无故障双频——overstated 结论按证据失实处理）：

   ```bash
   # 主通道：先经 MATLAB 提取模型事实（project/tasks/mbd-dev/.spawn/<module>_scope_facts.json），再跑推导
   python3 project/traceability/mounts/scripts/check_mbd_scope.py --rte-contract project/tasks/mbd-dev/.spawn/rte_contract.json \
     --gen-root project/source/app_src/mbd_gen --mode facts-file --facts-dir project/tasks/mbd-dev/.spawn \
     --pattern-pack project/config/mbd-scope-codegen-patterns.json --out project/tasks/mbd-dev/.spawn/scope-derivation.json
   ```

3. **MAB 合规复核**（按 ① 加载的规则逐项打勾）：布局网格（100/60）、端口顺序、布线（无交叉/无斜线/反馈绕行）、块约束（Switch 上下分流/运算块≤2 输入）、变量命名构件表（`<模块名> <单位类型> <标识符>_<扩展说明>` 三段式核对）；偏离项列出 {项, 理由, 是否修正}，未修正的偏离登记为「已知偏离（待合规复核轮收敛）」；
4. **RTE 一致**：rte_contract 该模块信号在 ASW_RTE.h 对应 extern（`check_rte_contract`）；
5. **wrapper 集成**：`mbd_wrapper/*.c` 桥接 step() 与 RTE 信号；**并核对 `in_model=false` 的 scope 项在 wrapper 有对应承载、`in_model=true` 的项 wrapper 无重复实现**。

> MAB 复核偏离 → 定版前修正优先；暂不修正的必须显式登记，不得无痕跳过。**scope 推导任一项 fail → 结论不得为 pass（fail-closed）**。若某模块因断言阻塞未建 → 全链路报告「未完成（阻塞）」并呈报用户，**不**作通过结论。

## ⑨ 复核门与完成条件

```bash
python3 project/traceability/mounts/scripts/mbd_gate.py --gate model --phase post \
  --arch-modules "$ARCH" --plan-dir project/tasks/mbd-dev/plan --rte-contract project/tasks/mbd-dev/.spawn/rte_contract.json \
  --rte-file project/source/app_src/rte/ASW_RTE.h --gen-root project/source/app_src/mbd_gen \
  --sw-if-dir project/specs/sw-arch/sw-if --scope-rules project/config/mbd-scope-rules.yaml --json
```

- 每 mbd 模块：真实 `.slx` + ERT 生成结构 + manifest + 校核报告（生成结构 / **scope 推导表** / MAB 复核 / RTE 一致 / wrapper 集成 五节齐备，结论 pass 或已知偏离显式登记；scope 推导无 fail 项）；
- 建模漂移核验：结构计数与 scope_items 推导基准一致（状态/迁移/数据）；
- 建模前预检通过或矛盾已走停机上报（⑤-2）；
- MATLAB 阻塞（③~⑥ 任一）→ **停止呈报用户**，任务状态 blocked，**不静默降级**；
- 以上全过才 `--next`；失败计数与判断按台账口径记一行（模块数/signals 计数抄本步命令输出）。

**建模规范（本步强制前置加载：未加载不得建模；每次执行均须重新加载）**：

- `project/traceability/mounts/assets/skills/mbd-modeling-skill/SKILL.md` —— MAB 布局/布线/块约束
- `project/traceability/mounts/assets/skills/mbd-arch-skill/SKILL.md` —— 架构硬约束（接口=需求软件接口变量 / 布局布线规则）
- `project/traceability/mounts/assets/skills/mbd-naming-skill/SKILL.md` —— 变量命名构件表
- `project/traceability/mounts/assets/skills/mbd-check-rules/SKILL.md` —— MAB 规则清单（校核复用）

**post（后置门控）** —— 本步完成后确认**产出物**落盘；缺任 → 停步重做，不得自报完成：

```bash
for p in project/source/app_src/mbd_gen project/tasks/mbd-dev/.spawn/skill-load.json project/tasks/mbd-dev/.spawn/scope-derivation.json; do
  [ -e "$p" ] || { echo "post: 产物缺失 $p"; exit 1; }
done
echo "post: 产物就绪（3 项）"
```

**step 快照（全局回溯点）** —— post 通过后把**本步产物**单独提交并打快照 tag（幂等/非仓不停步；回溯用法见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/snapshot-git-checkpoint.py --trace-root project/traceability --stage mbd-dev \
  --node mbd-model --outputs "project/source/app_src/mbd_gen project/tasks/mbd-dev/.spawn/skill-load.json project/tasks/mbd-dev/.spawn/scope-derivation.json" --repo "" \
  --tag True --tag-prefix "yxspec"
```

**失败埋点（on-failure 协议）** —— 本步**任何失败先记 fault 再停步**（不记就停 = 丢现场；severity/字段纪律与可选参数见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/fault-capture.py record --trace-root project/traceability --stage mbd-dev \
  --node mbd-model --phase <gate|execute|post|dispatch|other> \
  --category <gate_missing_input|exec_error|post_missing_output|contract_mismatch|env_dep|prose_ambiguity|other> \
  --rc <失败命令退出码，机械抄> --repro "<可重放的失败命令行，机械抄>" \
  --evidence "<错误输出头几行/缺失路径，机械抄>"
```

> 本步收尾（台账/快照/埋点）按总纲「## 步协议」执行，收尾命令在同一轮响应中一并提交；未按协议收尾 = 本步未完成。
