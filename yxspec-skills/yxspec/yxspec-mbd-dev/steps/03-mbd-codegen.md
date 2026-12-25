
> **本步原则**：产物真实性守门优先（fail-closed）：逐模块确认 mbd_model 切片产出来自 MATLAB MCP 真实建模+codegen（manifest.derived_from 指向任务书且 origin=matlab-mcp）；stub/mock/纯 XML 直写等**降级交付 → 停止**并向用户呈报，由用户决定（回退 model 阶段补齐 MCP 生产 / 接受降级并登记 UF）——RTE 契约表基于虚拟代码会掩盖真实接口漂移，不得静默收口。契约一致与追溯闭合是完成门槛：check_rte_contract 全过（每信号 extern + Task 原型）且 slices asset_tree 每 stage 产物存在（plan→model→codegen→wrapper→integration→verification 每步 derived_from 可回溯），任一缺即阻断。幂等：ASW_RTE.h 已是生成版（无 GENERATED-STUB 标记）→ 不重复覆盖；codegen_done.json 已在 → 本步可自跳（删该文件即重跑本步）。

## 会话台账（Step级）

**step 指标台账** —— post 通过后**必须**追加一行（append-only；停步也照记；字段纪律与可选参数见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/ledger-step.py --trace-root project/traceability --stage mbd-dev --node mbd-codegen \
  --action "<策略标识，<capability>/<impl>>" \
  --in <输入规模> --out <产出规模> --skipped <跳过数> --retry <重试数> --error <失败数> \
  --summary "<一句话 + 关键计数>"
```

**gate（前置门控）** —— 本步开始前确认**所需输入**就绪；缺任 → 停步，不得自报完成：

```bash
for p in project/source/app_src/mbd_gen project/tasks/mbd-dev/.spawn/rte_contract.json project/tasks/mbd-dev/.spawn/scope-derivation.json; do
  [ -e "$p" ] || { echo "gate: 输入缺失 $p"; exit 1; }
done
echo "gate: 输入就绪（3 项）"
```

**策略：rte-closure（阶段 3 · RTE 一致 + 追溯闭合）** —— ERT 生成代码已由阶段 2（MATLAB MCP Simulink Coder）真实产出，本阶段做 `check_rte_contract` 全过 + 追溯链（`derived_from`）闭合 + 写 MBD 子流程完成标记。结合机制（实证）：生成代码与手写 C 经 `ASW_RTE.h` extern 信号总线；周期任务 `Task_<模块>_<周期>ms()` 由手写 main 任务循环挂接（SW-ARCH §9.2）。门控规则正文在 `project/traceability/mounts/rules/mbd-gate-skill.md`——Gate Check 前必须加载。幂等：`project/tasks/mbd-dev/.spawn/codegen_done.json` 已在且契约一致 → 本步自跳；`ASW_RTE.h` 已是生成版（无 `GENERATED-STUB` 标记）→ 不重复覆盖。

## ⓪ 批次变量

```bash
BATCH=$(python3 project/traceability/mounts/scripts/coding_batch.py current-batch --root . | tr -d '\r')
ARCH=project/tasks/coding-$BATCH/plan/.arch_modules.json
```

## ① 前置门禁（rc=2 即停）

```bash
python3 project/traceability/mounts/scripts/mbd_gate.py --gate codegen --phase pre \
  --arch-modules "$ARCH" --plan-dir project/tasks/mbd-dev/plan --rte-contract project/tasks/mbd-dev/.spawn/rte_contract.json \
  --rte-file project/source/app_src/rte/ASW_RTE.h --gen-root project/source/app_src/mbd_gen \
  --sw-if-dir project/specs/sw-arch/sw-if --scope-rules project/config/mbd-scope-rules.yaml \
  --repo-root . --json
```

前置产物（缺一即停，回阶段 2 补齐）：`project/source/app_src/mbd_gen/<module>/` 生成代码（阶段 2 MCP 真实产物）+ `project/source/app_src/rte/ASW_RTE.h` + `project/tasks/mbd-dev/.spawn/rte_contract.json` 就绪。门禁内含：model post 复核 + **RTE 契约覆盖度**（每 mbd 模块 signals≥1 + sw-if 提取基线非空 + 无 fallback 标记）。

## ② 步骤 3.0 · 产物真实性守门（先于一切一致性校验）

逐模块确认 `mbd_model` 切片当前产出来自 MATLAB MCP 真实建模 + codegen：读 `project/source/app_src/mbd_gen/<module>/mbd_codegen_manifest.json` 的 `origin` 字段与 `derived_from`（须指向任务书且 `origin == "matlab-mcp"`）。

- **降级交付（stub / mock / 纯 XML 直写，即无 MCP 标记）→ 停止**，向用户呈报：RTE 契约表基于虚拟代码会掩盖真实接口漂移，由用户决定（回退 model 阶段补齐 MCP 生产 / 接受降级并登记 UF）；
- 判据工具（脚本消费，正文不重推口径）：`mbd_contract.manifest_origin`。

## ③ 步骤 3.1 · ASW_RTE.h 生成版替换或一致校验

- stub = `project/source/app_src/rte/ASW_RTE.h`（含 `GENERATED-STUB` 标记）；
- 生成代码落地后有 extern 全局变量 → **以生成代码实际声明为准重写**（去 `GENERATED-STUB`），或保留 stub 且 ⑤ 的 `check_rte_contract` 全过；
- 幂等：stub 已替换为生成版（无标记）→ 不重复覆盖（`gen_rte_stub --skip` 语义）；逃生/收尾：

  ```bash
  python3 project/traceability/mounts/scripts/gen_rte_stub.py --rte-contract project/tasks/mbd-dev/.spawn/rte_contract.json \
    --out-dir project/source/app_src/rte --json          # 生成/跳过（已为生成版即 skipped_generated）
  python3 project/traceability/mounts/scripts/gen_rte_stub.py --finalize --out-dir project/source/app_src/rte --json
                                                          # 就地声明收尾（只插 FINALIZED-GENERATED 标记，不重渲染内容）
  ```

  `--force` 会覆盖生成版并先备份 `.bak.<ts>`（会打印将丢失行数）——**非人工确认不得使用**。

## ④ 步骤 3.2 · 契约一致性 + 追溯链闭合（fail-closed）

```bash
python3 project/traceability/mounts/scripts/check_mbd_ready.py --arch-modules "$ARCH" \
  --gen-root project/source/app_src/mbd_gen --rte-contract project/tasks/mbd-dev/.spawn/rte_contract.json \
  --rte-file project/source/app_src/rte/ASW_RTE.h --repo-root . --json
```

- rc=0 且 `generated_ok` / `rte_ok` / `slices_ok` 均 true → 追溯链闭合（plan→model→codegen→wrapper→integration→verification 每步 `derived_from` 可回溯，slices asset_tree 每 stage 产物存在）；
- 任一缺 → **阻断（fail-closed）**，回对应阶段补齐；`missing[]` 逐项复述给用户；
- 无 mbd 模块（纯 C 轨）→ 本命令以 no-op rc=0 收口（不阻断 C 轨）。

**附加交付证据（可选增强，非门禁）**：MBD 模块的五态真实聚合与证据防陈旧核验：

```bash
python3 project/traceability/mounts/scripts/verify_pc_mbd.py --arch-modules "$ARCH" --phase report \
  --repo-root . --out project/tasks/mbd-dev/.spawn/mbd-five-state.json --json
```

结论中 `evidence_valid=false` 的模块（输入指纹漂移）在 ⑥ 报告如实登记，不得写成 pass。

## ⑤ 步骤 3.3 · 子流程完成标记

用 Write 工具落 `project/tasks/mbd-dev/.spawn/codegen_done.json`（schema `yxspec.mbd-codegen-done/v1`）：

```json
{"schema": "yxspec.mbd-codegen-done/v1",
 "modules": ["<module_id>…"],
 "derived_from": ["project/tasks/mbd-dev/plan/MOD-<nnn>-<domain>.md"],
 "finished_at": "YYYY-MM-DD HH:mm:ss"}
```

该文件是**本命令对宿主的收口证据**：swe-coding-do spawn 编排器据此把 `slice_state.json` 该模块 `mbd_model` slice 置 `done`（evidence=codegen_done.json）——**本命令不自行写 slice_state**。

## ⑥ 复核门与完成条件

```bash
python3 project/traceability/mounts/scripts/mbd_gate.py --gate codegen --phase post \
  --arch-modules "$ARCH" --plan-dir project/tasks/mbd-dev/plan --rte-contract project/tasks/mbd-dev/.spawn/rte_contract.json \
  --rte-file project/source/app_src/rte/ASW_RTE.h --gen-root project/source/app_src/mbd_gen \
  --sw-if-dir project/specs/sw-arch/sw-if --scope-rules project/config/mbd-scope-rules.yaml \
  --repo-root . --json
```

post 相逐条复核（全过才算本步完成）：generated 完整（逐模块 manifest + `model_c`/`model_h`/`rtwtypes.h`）→ 覆盖度门二次复核 → scope 门二次复核（契约可能中途被降级改写）→ **F1-G3 符号桥接门**（`storage_class` 契约 vs 生成代码实际形态；历史事故 P0 防线）→ **F1-G4 构建图覆盖门**（model/wrapper/adapter 三件套必须进 ewp，编译清单缺员即阻断）→ `check_rte_contract` 一致 → wrapper / `ASW_RTE.c` / `<module>_rte_adapter.c` 逐模块存在性（R3 §8.3）。

完成条件：`check_rte_contract` 全过（每信号 extern + Task 原型）；追溯链闭合（slices asset_tree 每 stage 产物存在）；`project/tasks/mbd-dev/.spawn/codegen_done.json` 落盘；② 真实性守门通过（无降级交付）。任一不过 → **停步**，不得 `--next`。

**post（后置门控）** —— 本步完成后确认**产出物**落盘；缺任 → 停步重做，不得自报完成：

```bash
for p in project/source/app_src/rte/ASW_RTE.h project/tasks/mbd-dev/.spawn/codegen_done.json; do
  [ -e "$p" ] || { echo "post: 产物缺失 $p"; exit 1; }
done
echo "post: 产物就绪（2 项）"
```

**step 快照（全局回溯点）** —— post 通过后把**本步产物**单独提交并打快照 tag（幂等/非仓不停步；回溯用法见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/snapshot-git-checkpoint.py --trace-root project/traceability --stage mbd-dev \
  --node mbd-codegen --outputs "project/source/app_src/rte/ASW_RTE.h project/tasks/mbd-dev/.spawn/codegen_done.json" --repo "" \
  --tag True --tag-prefix "yxspec"
```

**失败埋点（on-failure 协议）** —— 本步**任何失败先记 fault 再停步**（不记就停 = 丢现场；severity/字段纪律与可选参数见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/fault-capture.py record --trace-root project/traceability --stage mbd-dev \
  --node mbd-codegen --phase <gate|execute|post|dispatch|other> \
  --category <gate_missing_input|exec_error|post_missing_output|contract_mismatch|env_dep|prose_ambiguity|other> \
  --rc <失败命令退出码，机械抄> --repro "<可重放的失败命令行，机械抄>" \
  --evidence "<错误输出头几行/缺失路径，机械抄>"
```

> 本步收尾（台账/快照/埋点）按总纲「## 步协议」执行，收尾命令在同一轮响应中一并提交；未按协议收尾 = 本步未完成。
