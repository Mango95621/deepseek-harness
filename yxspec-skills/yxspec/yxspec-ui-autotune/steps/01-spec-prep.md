
> **本步原则**：引擎唯一权威（只按通道调宿主工具 `yxspec_autotune_ui_pos_spec` 与 `yxspec_autotune_ui_pos_detect` 的 `discover` 通道，并逐条复述引擎结论；不自造位置测量或规范化逻辑）。零臆造：`scan-code` 通道只产候选——元素→宏映射须经人工确认后才写 fixmap.yaml（宏名/行号以源文件现读为准，禁止猜行号）。只读用户输入（位置笔记 / 手写 spec / 截图 / .c），产物幂等覆盖（spec.json 重算重写，同输入同输出）。

## 会话台账（Step级）

**step 指标台账** —— post 通过后**必须**追加一行（append-only；停步也照记；字段纪律与可选参数见总纲 §步协议）：

```
yxspec_ledger_step { traceRoot: 'project/traceability', stage: 'ui-autotune', node: 'spec-prep', action: '<策略标识，<capability>/<impl>>', inputCount: <输入规模>, outputCount: <产出规模>, skipped: <跳过数>, retry: <重试数>, error: <失败数>, summary: '<一句话 + 关键计数>' }
```

**策略：multi-channel（规格与 fix-map 就绪，specgen）** —— 引擎唯一权威：`project/traceability/mounts/references/autotune-engine.md`（流水线 / spec schema `ui-autotune/spec@1` / 适配器契约 / 已知限制）；通道实现由宿主工具 `yxspec_autotune_ui_pos_spec` / `yxspec_autotune_ui_pos_detect` 提供。本策略只按通道调引擎并复述结论，**不自造位置测量或规范化逻辑**。

```
yxspec_autotune_specgen_multi_channel { root: '.', outDir: 'project/inputs/ui-autotune', runtimeDir: 'project/traceability/invocations/ui-autotune', specFile: 'project/inputs/ui-autotune/spec.json', fixmapFile: 'project/inputs/ui-autotune/fixmap.yaml', fixmapCandidates: 'project/inputs/ui-autotune/fixmap.candidates.yaml', discovered: 'project/inputs/ui-autotune/discovered.json', positionsMd: '<UE 位置笔记路径>', specIn: '<手写 spec 路径>', validateFile: '<待校 spec 路径>', codeFile: '<坐标宏 .c 路径>', shot: '<截图路径>', top: 30, json: true }
```

**五通道互斥，一次只走一个**：把用户本次调用给出的那一个通道参数填成其路径（未指定的通道整体留 `""`，宿主工具按空串判「未选」）；**五个全空 = 闭环调用**（本步复核 `project/inputs/ui-autotune/spec.json` 存在且 schema 合法——源「前置 Gate Check」第 2 项）。

| 通道 | 用户调用（源「用法」） | 宿主工具调用 | 产物 |
|---|---|---|---|
| `export-spec` | `--export-spec --positions-md UE_MAIN.md --out spec.json` | `yxspec_autotune_ui_pos_spec { positionsMd: '<UE md>' }` | `project/inputs/ui-autotune/spec.json` |
| `normalize` | `--json in.json --out spec.json`（手写 spec 校验/规范化） | `yxspec_autotune_ui_pos_spec { json: '<in.json>' }` | `project/inputs/ui-autotune/spec.json` |
| `validate` | `--validate spec.json` | `yxspec_autotune_ui_pos_spec { validate: '<spec.json>' }` | 无（仅结论） |
| `scan-code` | `--scan-code <file.c> --out fixmap.candidates.yaml` | `yxspec_autotune_ui_pos_spec { scanCode: '<file.c>', out: '<fixmap.candidates.yaml>' }` | `project/inputs/ui-autotune/fixmap.candidates.yaml` |
| `discover` | `--discover <shot.ppm>` | `yxspec_autotune_ui_pos_detect { discover: '<shot.ppm>', top: 30 }` | `project/inputs/ui-autotune/discovered.json` |
| （全空） | `<screen> --spec spec.json`（闭环调用） | `yxspec_autotune_ui_pos_spec { validate: '<spec.json>' }` | 无（复核 spec） |

**fix-map 就绪纪律（源 Worker Step 2，禁止臆造）**：spec 未声明 `fixmap`、或 fix-map 缺元素项时，用 `scan-code` 通道产候选 → **人工（或调用方）确认元素→宏映射后**才写 `project/inputs/ui-autotune/fixmap.yaml`（`macro: [X宏, Y宏]` 或 `mode: align`，schema 见 `project/traceability/mounts/references/autotune-engine.md`）。本策略**不自动臆造映射、不代写 fixmap.yaml**；宏名/行号以源文件现读为准。

**rc 语义**：`0` 通道成功（产物落盘 / 闭环复核通过）；`2` **硬阻塞停步**——通道冲突、通道输入不存在、或闭环调用而 `spec_file` 未就绪（缺什么报什么，先补规格通道）；`3` 宿主工具执行失败（spec schema 非法 / 宿主工具不可用）→ 停步上报，不得 `--next`。

**幂等**：同输入同输出（spec.json 重算重写、候选件覆盖）；本轮通道登记落 `project/traceability/invocations/ui-autotune/spec-prep.json`（留痕，不作为下游判据）。**复述结论（必做）**：把 JSON 输出的 `channel` / `counts` 逐条向用户复述（`elements` / `optional` / `candidate_macro_pairs` / `candidates`），抄进台账 `ledger/step record` 的计数与 decision 字段。

**post（后置门控）** —— 本步完成后确认**产出物**落盘；缺任 → 停步重做，不得自报完成：

```bash
for p in project/inputs/ui-autotune; do
  [ -e "$p" ] || { echo "post: 产物缺失 $p"; exit 1; }
done
echo "post: 产物就绪（1 项）"
```

**step 快照（全局回溯点）** —— post 通过后把**本步产物**单独提交并打快照 tag（幂等/非仓不停步；回溯用法见总纲 §步协议）：

```
yxspec_snapshot_checkpoint { traceRoot: 'project/traceability', stage: 'ui-autotune', node: 'spec-prep', outputs: ['project/inputs/ui-autotune'], repo: '', tag: true, tagPrefix: 'yxspec' }
```

**失败埋点（on-failure 协议）** —— 本步**任何失败先记 fault 再停步**（不记就停 = 丢现场；severity/字段纪律与可选参数见总纲 §步协议）：

```
yxspec_fault_record { traceRoot: 'project/traceability', stage: 'ui-autotune', node: 'spec-prep', phase: '<gate|execute|post|dispatch|other>', category: '<gate_missing_input|exec_error|post_missing_output|contract_mismatch|env_dep|prose_ambiguity|other>', rc: <失败命令退出码，机械抄>, repro: '<可重放的失败命令行，机械抄>', evidence: '<错误输出头几行/缺失路径，机械抄>' }
```

> 本步收尾（台账/快照/埋点）按总纲「## 步协议」执行，收尾命令在同一轮响应中一并提交；未按协议收尾 = 本步未完成。
```
```
