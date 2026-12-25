
> **本步原则**：❄ 冻结点必须主会话执行：展示契约摘要后等用户确认，禁止委派 subagent 代确认、禁止自动跳过；依赖条目须有证据（*_if.h/源码调用/message_bus），无证据候选必须逐条请用户处置（采纳→补证据 / 驳回→丢弃记原因），不得以「待确认」带入 docgen；分层违规（LAYER_ORDER caller>=callee 不成立）跳过该条 + layer_violation_skipped=true + UF + continue（零阻塞）。未盖章不得进入下一步。

## 会话台账（Step级）

**step 指标台账** —— post 通过后**必须**追加一行（append-only；停步也照记；字段纪律与可选参数见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/ledger-step.py --trace-root project/traceability --stage swe-arch --node contract \
  --action "<策略标识，<capability>/<impl>>" \
  --in <输入规模> --out <产出规模> --skipped <跳过数> --retry <重试数> --error <失败数> \
  --summary "<一句话 + 关键计数>"
```

**gate（前置门控）** —— 本步开始前确认**所需输入**就绪；缺任 → 停步，不得自报完成：

```bash
TRACK="$(cat project/runtime/swe-arch/track_current 2>/dev/null || true)"
EX="project/inputs/extracted/swe-arch${TRACK:+/$TRACK}"
ARCH="project/specs/sw-arch${TRACK:+/$TRACK}/sw-arch-<spec_id>${TRACK:+-$TRACK}.md"
for p in $EX/mod-swr-mapping.json $EX/sw-arch-framework-preview.md $EX/baseline-modules.json $EX/code-module-inventory.json; do
  [ -e "$p" ] || { echo "gate: 输入缺失 $p"; exit 1; }
done
echo "gate: 输入就绪（4 项）"
```

**策略：cross-module（❄ 冻结点二：cross_module_contract 填充与契约冻结，BLOCKING）** —— 前置门禁 →
契约分析填充 → ARCH-R1 分层校验 → 契约摘要展示 + 用户确认 → 盖章。数据 schema 与分析步骤（继承基线 /
new·evolve 依赖证据 / DSC / 消息总线 / 状态机 / 架构特性）见 `project/traceability/mounts/rules/contract-schema.md`；
分层约束与违规处置（ARCH-B5 零阻塞）见 `project/traceability/mounts/rules/layer-constraint.md`。**本步必须主会话执行**
（见本步原则）。

**① 前置门禁**（确定性脚本，rc≠0 停步——含旧 gate_arch --gate contract 判定）：

```bash
TRACK="$(cat project/runtime/swe-arch/track_current 2>/dev/null || true)"
EX="project/inputs/extracted/swe-arch${TRACK:+/$TRACK}"
ARCH="project/specs/sw-arch${TRACK:+/$TRACK}/sw-arch-<spec_id>${TRACK:+-$TRACK}.md"
python3 .agents/skills/yxspec-swe-arch/scripts/contract-cross-module.py --mode entry --mapping $EX/mod-swr-mapping.json \
  --preview $EX/sw-arch-framework-preview.md \
  --if-contract $EX/sw-arch-if-contract.json \
  --layer-order APP:3,SRV:2,HAL:1,DRV:1,HAL_DRV:1,BSP:0 --json
```

rc=2（❄ 冻结点一未过）→ 停步回 freeze 步。

**② 填充 cross_module_contract（写入 mapping）**——`project/inputs/extracted/swe-arch/user-constraints.json` 存在则先 Read，
分析 new/evolve 依赖/DSC/消息时逐条核对，冲突候选标红进冻结点。按 `contract-schema.md` 步骤执行：

1. **继承基线**：Read 基线 SW-ARCH §7~§8 提取依赖/DSC/消息/状态机；retain 模块间依赖直接继承。
   **证据缓存加速**：`project/inputs/extracted/swe-arch/contract-evidence-cache.json`（freeze 步 ⑤ 等待期后台预抽）存在且
   `mapping_fingerprint` 与当前 mapping 匹配时**直接采用** `baseline_sections + module_apis +
   message_bus_evidence`；指纹失配 → 仅对受影响模块**增量重抽**；文件缺席（预抽失败/无基线）→ 本步按
   **完整抽取**执行（读基线 §7~§8 + Glob 模块源码现抽），零阻塞、不落 UF。
2. **new/evolve 依赖**：Glob 模块源码目录 `*_if.h`/`.h` 提取 API；新依赖须有 `*_if.h`/源码调用或
   message_bus 证据才入 `dependencies[]`；**无证据候选必须本步内向用户逐条确认处置**（采纳→补证据后入；
   驳回→丢弃记原因），不得「待确认」带入 docgen。基线继承依赖不受此证据约束。
3. **DSC**：new/evolve 是否需模块间共享数据，每条指定 writer + readers（MOD-ID）。
4. **消息总线**：type=MSG 依赖渲染为消息总线条目；状态机基线逐字继承，业务特定手动补。
5. **架构特性**：基于 catalog + 契约推导（按项目适用项），禁照搬其他项目。

**③ ARCH-R1 依赖分层校验**（ARCH-B5 零阻塞）：

```bash
TRACK="$(cat project/runtime/swe-arch/track_current 2>/dev/null || true)"
EX="project/inputs/extracted/swe-arch${TRACK:+/$TRACK}"
ARCH="project/specs/sw-arch${TRACK:+/$TRACK}/sw-arch-<spec_id>${TRACK:+-$TRACK}.md"
python3 .agents/skills/yxspec-swe-arch/scripts/contract-cross-module.py --mode layer --mapping $EX/mod-swr-mapping.json \
  --preview $EX/sw-arch-framework-preview.md \
  --if-contract $EX/sw-arch-if-contract.json \
  --layer-order APP:3,SRV:2,HAL:1,DRV:1,HAL_DRV:1,BSP:0 --json
# deps 的 caller/callee MOD-ID 必须在 catalog（越界即停步补齐）
python3 .agents/skills/yxspec-swe-arch/scripts/scan_arch.py mapping-validate \
  --mapping $EX/mod-swr-mapping.json --pretty
```

违规条目 → 跳过该依赖（不入 `cross_module_contract.dependencies[]`）+ 该依赖位记
`layer_violation_skipped=true` + UF(`layer_violation_skipped`) + continue；随后核验 deps 的 caller/callee
MOD-ID 均在 catalog（越界即停步补齐）。

**④ ❄ 契约冻结点（BLOCKING，本步完成前置）**——主会话向用户展示契约摘要：依赖条目数（API/MSG/CALLBACK
分组）+ 无证据候选处置 / DSC / 状态机 / 架构特性。用户「确认/OK/通过」→ 盖章；单项修改 → 改写后再确认。
**未盖章不得进入下一步（不得 --next）**。

**⑤ 契约冻结盖章**：

```bash
TRACK="$(cat project/runtime/swe-arch/track_current 2>/dev/null || true)"
EX="project/inputs/extracted/swe-arch${TRACK:+/$TRACK}"
ARCH="project/specs/sw-arch${TRACK:+/$TRACK}/sw-arch-<spec_id>${TRACK:+-$TRACK}.md"
python3 .agents/skills/yxspec-swe-arch/scripts/arch_freeze_stamp.py \
  --preview $EX/sw-arch-framework-preview.md --kind contract
```

写入 `contract_freeze_status: confirmed` + `contract_confirmed_at`（盖章脚本与 freeze 步同一原件
arch_freeze_stamp.py，各自 cell scripts/ops/ 留副本；双冻结标记落同一 preview 单源）。

**⑥ docgen 前置断言（swe-arch-run 遗产落点，本步收口 rc 语义）**——if-contract 契约文件由 docgen 步生成后，
其「可进入下游」断言收编在本 cell（双实现同语义：run.py `--mode assert` 与 vendored 原件）：

```bash
TRACK="$(cat project/runtime/swe-arch/track_current 2>/dev/null || true)"
EX="project/inputs/extracted/swe-arch${TRACK:+/$TRACK}"
ARCH="project/specs/sw-arch${TRACK:+/$TRACK}/sw-arch-<spec_id>${TRACK:+-$TRACK}.md"
python3 .agents/skills/yxspec-swe-arch/scripts/contract-cross-module.py --mode assert --mapping $EX/mod-swr-mapping.json \
  --preview $EX/sw-arch-framework-preview.md \
  --if-contract $EX/sw-arch-if-contract.json \
  --layer-order APP:3,SRV:2,HAL:1,DRV:1,HAL_DRV:1,BSP:0
# 或等价：python3 .agents/skills/yxspec-swe-arch/scripts/if_contract_assert.py --contract <if-contract 路径>
```

断言：`freeze.confirmed == True` + modules 非空 + cross_module_contract 存在。docgen 步正文以本断言 rc=0
为前置；rc=1/rc=2 → 停步回 contract/docgen 修复。旧 swe-arch-run 命令不迁整命令，该断言即其唯一遗产落点。

> 幂等：preview 已含 `contract_freeze_status: confirmed` → 重入本步自跳（① rc=0 + ⑤ 已盖章），直接
> `--next`；mapping 增量变更 → 重走 ②~⑤（证据缓存按指纹失配增量重抽，见 ②-1）。

**失败埋点（on-failure 协议）** —— 本步**任何失败先记 fault 再停步**（不记就停 = 丢现场；severity/字段纪律与可选参数见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/fault-capture.py record --trace-root project/traceability --stage swe-arch \
  --node contract --phase <gate|execute|post|dispatch|other> \
  --category <gate_missing_input|exec_error|post_missing_output|contract_mismatch|env_dep|prose_ambiguity|other> \
  --rc <失败命令退出码，机械抄> --repro "<可重放的失败命令行，机械抄>" \
  --evidence "<错误输出头几行/缺失路径，机械抄>"
```

> 本步收尾（台账/快照/埋点）按总纲「## 步协议」执行，收尾命令在同一轮响应中一并提交；未按协议收尾 = 本步未完成。
