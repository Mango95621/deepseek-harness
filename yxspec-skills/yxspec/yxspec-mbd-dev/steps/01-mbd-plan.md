
> **本步原则**：权威源唯一：.arch_modules.json 的 mode/slices 是模块清单与接口契约的机器权威，不从 SW-ARCH/SW-IF 人读文档重推；任务书 frontmatter 是 rte_contract.json 的唯一结构化源。建模范围正文每一条 ↔ scope_items 一一对应（无孤儿条目），三方一致性自检不过即本阶段 fail——禁止带病进入阶段 2。rte-signal-map 缺失/损坏 → fail-closed（抛出即停，不静默回退启发式）。落盘幂等：重跑覆盖重生成，不追加；无 mbd 模块 → 本步报告 no-op 收口（后续步按空模块集自跳）。

## 会话台账（Step级）

**step 指标台账** —— post 通过后**必须**追加一行（append-only；停步也照记；字段纪律与可选参数见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/ledger-step.py --trace-root project/traceability --stage mbd-dev --node mbd-plan \
  --action "<策略标识，<capability>/<impl>>" \
  --in <输入规模> --out <产出规模> --skipped <跳过数> --retry <重试数> --error <失败数> \
  --summary "<一句话 + 关键计数>"
```

**gate（前置门控）** —— 本步开始前确认**所需输入**就绪；缺任 → 停步，不得自报完成：

```bash
for p in project/specs/mbd-swe/rte-signal-map.json project/specs/sw-arch/sw-if; do
  [ -e "$p" ] || { echo "gate: 输入缺失 $p"; exit 1; }
done
echo "gate: 输入就绪（2 项）"
```

**策略：from-arch（阶段 1 · 建模任务书 + RTE 契约）** —— 权威源唯一：`.arch_modules.json` 的 mode / slices 是模块清单与接口契约的机器权威，**不从 SW-ARCH/SW-IF 人读文档重推**；任务书 frontmatter 是 `rte_contract.json` 的**唯一结构化源**。产物 = 每 mbd 模块一份任务书（`project/tasks/mbd-dev/plan/MOD-<nnn>-<domain>.md`）+ 聚合 `project/tasks/mbd-dev/.spawn/rte_contract.json`。**幂等**：重跑覆盖重生成、不追加；任务书已齐且契约已聚合时本步可自跳（删任务书或契约即重跑本步）。

## ① 前置门禁 + 批次变量（先跑；rc=2 即停）

> **Gate Check 前必须加载门控规则正文**：`project/traceability/mounts/rules/mbd-gate-skill.md`（L1~L5 五层闭环门控项 / 三重防幻觉锁止 / 切片收敛 / 量化门槛 / 实施核对清单 7.1~7.9）。需求条目化与绑定锚点口径见 `project/traceability/mounts/rules/mbd-req-skill.md`（任务书 `swr` 字段与 `scope_items[].swr` 的取值依据）。

```bash
BATCH=$(python3 project/traceability/mounts/scripts/coding_batch.py current-batch --root . | tr -d '\r')
BDIR=project/tasks/coding-$BATCH
ARCH=$BDIR/plan/.arch_modules.json
SPEC_ID=$(python3 project/traceability/mounts/scripts/plan_io.py read-index $BDIR/coding-plan-index.md --field spec_id)

python3 project/traceability/mounts/scripts/mbd_gate.py --gate plan --phase pre \
  --arch-modules "$ARCH" --plan-dir project/tasks/mbd-dev/plan \
  --rte-contract project/tasks/mbd-dev/.spawn/rte_contract.json --rte-file project/source/app_src/rte/ASW_RTE.h \
  --gen-root project/source/app_src/mbd_gen --sw-if-dir project/specs/sw-arch/sw-if \
  --skill-load project/tasks/mbd-dev/.spawn/skill-load.json --scope-rules project/config/mbd-scope-rules.yaml \
  --json
```

- `--gate plan --phase pre` 对「空目录首次执行」放行（否则会自锁）；**post 相**在 ④ 之后复核（任务书齐全 + scope 可表达性）。
- 缺 `.arch_modules.json` / 缺批次 INDEX → `mbd_gate` 以 rc=2 阻断，提示**先完成 swe-coding-plan**（本命令不代跑上游）。
- `SPEC_ID` 唯一来源 = 当前批次 INDEX frontmatter（`plan_io read-index --field spec_id`）；**禁止从文件名 glob 推断、禁止硬编码 legacy 固定路径**（旧批次/多批次场景会读错）。

## ② MBD 模块清单（1.1）

从 `$ARCH` 取 `mode==mbd` 的模块（`mbd_contract.mbd_modules_from_arch`；供脚本消费，不在正文重推口径）。

- **无 mbd 模块 → 报告 no-op 收口**：本步直接收口并在报告中写明「无 MBD 模块（纯 C 轨）」，后续步按空模块集自跳（`mbd_gate`/`check_mbd_ready` 对空模块集均 no-op rc=0）。
- 有 mbd 模块 → 逐模块走 ③ ④。

## ③ 逐模块建模任务书（1.2 + 1.2a scope_items 行为分工契约，R2 强制）

对每 mbd 模块，从 slices 取其功能域（含 swrs / derived_from / asset_tree），产出 `project/tasks/mbd-dev/plan/MOD-<nnn>-<domain>.md`。frontmatter 为 rte_contract.json 唯一结构化源，字段：
`module_id / module_name / spec_id / slice_id / period_ms / rte_signals[{name,ctype,dims}] / tasks[{period_ms}] / derived_from[] / scope_items[]`。

> **禁止硬编码本机路径**：asset_tree 一律本仓相对路径；**禁止通配符目录**。

### 3a. scope_items 行为分工契约（frontmatter 必含；建模范围正文每一条 ↔ scope_items 一一对应，无孤儿条目）

```yaml
scope_items:
  - {swr: SWR-FUN-0095, item: 故障双频闪烁时序, in_model: true,
     model_element: timer, wrapper_note: ""}
  - {swr: SWR-FUN-0201, item: 配置 NVM 读写, in_model: false,
     model_element: none, wrapper_note: "nvm_* 经 wrapper"}
```

字段硬规则（本步自检 + `gen_rte_contract` fail-closed 共同把守）：

- `model_element` 枚举：`state / transition / timer / port / subsystem / none`；`in_model: true` 时不得为 `none`，`in_model: false` 时必须为 `none` 且 `wrapper_note` 非空。
- **三方一致性（违反即本阶段 fail，禁止带病进阶段 2）**：
  1. 建模范围正文条目数 == scope_items 数（逐条映射）；
  2. `in_model: true` 且 model_element 为 `port/timer` 类的项，所需 RTE 信号须在 `rte_signals` 中存在（端口可表达性）；`timer` 类项要求 `tasks[].period_ms` 已定义（时基可表达）；
  3. `in_model: false` 的项其执行职责必须落在 wrapper 边界小节中，正文不得出现与 wrapper 边界相抵的表述（历史矛盾样例 MOD-003：「时序状态全部由模型生成」vs「wrapper 推进 15s 计时」——两节必须二选一收敛）。
- 信号契约表达不了的范围项（如要求 36 场景而端口值域不够）→ **不得写 in_model: true**；须先扩 rte-signal-map / 信号契约，或将该项划 wrapper（`in_model: false` + `wrapper_note`）。

## ④ 聚合 rte_contract（1.3；确定性收口，R3 §7 fail-closed）

```bash
python3 project/traceability/mounts/scripts/gen_rte_contract.py --arch-modules "$ARCH" \
  --plan-dir project/tasks/mbd-dev/plan --out project/tasks/mbd-dev/.spawn/rte_contract.json --spec-id "$SPEC_ID" \
  --signal-map project/specs/mbd-swe/rte-signal-map.json --sw-if-dir project/specs/sw-arch/sw-if \
  --registry-glob "project/specs/sw-arch/sw-contract-registry-*.json"
```

产 schema `yxspec.rte-contract/v1`（v2 含 scope 段）；是 `gen_rte_stub` / `check_rte_contract` / `check_mbd_scope` 的输入。幂等。成功行（`[gen_rte_contract] N modules / M signals → <out>`）即本步台账计数来源；rc≠0（ArchError/读写失败）→ 停步按 ④ 口径处置。

**路径协同（A① 单一权威）**：`project/tasks/mbd-dev/.spawn/rte_contract.json` 即 `project/tasks/mbd-dev/.spawn/rte_contract.json`（**固定目录，非批次目录**）——swe-coding-do-freeze 预生成同一份文件，本步幂等重生成**覆盖之**（重跑 swe-coding-plan 后契约可能更新，以本步为最终版）；全部校验点（`mbd_gate` / `check_mbd_ready` / `verify_pc_mbd`）默认值均指向此路径，**任何调用方禁止改传批次副本路径**。

**R3 口径（fail-closed，逐条判定，不留静默分支）**：

- `project/specs/mbd-swe/rte-signal-map.json` 是显式映射**主源**（interface_id→rte_name→model_port→wrapper setter/getter）；**存在但损坏 → raise**；
- **路径不存在 → raise**（不再静默回退旧启发式）；显式逃生仅经 `--allow-fallback`（本 cell 默认 `allow_fallback: false`，交付不建议开）：回退启发式且输出 `contract_src: "fallback"` 标记——`mbd_gate` 见标记即 rc=2，**不允许作为门禁通过依据**；
- 生成后自检：任一 mbd 模块 `signals==0` → raise（MBD 模块 RTE 契约不得为空——灯效等经 C 轨 API 输入的模块须在 signal-map 以 wrapper glue 信号显式声明）；
- 覆盖度门（`mbd_gate` pre-model / pre-codegen / post-codegen）：每 mbd 模块 signals≥1 + sw-if 提取基线非空（提取 0 → 阻断）；
- SW-IF 文档命名统一单 mod `sw-if-{spec}-if-mod-{nnn}.md`；双 mod 仅历史读侧兜底。

## ⑤ 完成条件与收口自检

- 每 mbd 模块一份任务书（frontmatter 含 `rte_signals` / `tasks` / **`scope_items`**）；
- 建模范围正文 ↔ scope_items 一一映射，三方一致性自检通过（3a）；
- `project/tasks/mbd-dev/.spawn/rte_contract.json` 聚合成功且 modules 非空（v2 含 scope 段）；`contract_src` 不得为 `fallback`；
- 复核门（post 相）：`python3 project/traceability/mounts/scripts/mbd_gate.py --gate plan --phase post --arch-modules "$ARCH" --plan-dir project/tasks/mbd-dev/plan --rte-contract project/tasks/mbd-dev/.spawn/rte_contract.json --rte-file project/source/app_src/rte/ASW_RTE.h --gen-root project/source/app_src/mbd_gen --sw-if-dir project/specs/sw-arch/sw-if --scope-rules project/config/mbd-scope-rules.yaml --json` → rc=0 才算本步完成；
- 判据不满足 → **停步重做本步**，不得 `--next`；失败计数与判断按台账口径记一行（计数抄本步命令的 `--json` 输出）。

**post（后置门控）** —— 本步完成后确认**产出物**落盘；缺任 → 停步重做，不得自报完成：

```bash
for p in project/tasks/mbd-dev/plan project/tasks/mbd-dev/.spawn/rte_contract.json; do
  [ -e "$p" ] || { echo "post: 产物缺失 $p"; exit 1; }
done
echo "post: 产物就绪（2 项）"
```

**step 快照（全局回溯点）** —— post 通过后把**本步产物**单独提交并打快照 tag（幂等/非仓不停步；回溯用法见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/snapshot-git-checkpoint.py --trace-root project/traceability --stage mbd-dev \
  --node mbd-plan --outputs "project/tasks/mbd-dev/plan project/tasks/mbd-dev/.spawn/rte_contract.json" --repo "" \
  --tag True --tag-prefix "yxspec"
```

**失败埋点（on-failure 协议）** —— 本步**任何失败先记 fault 再停步**（不记就停 = 丢现场；severity/字段纪律与可选参数见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/fault-capture.py record --trace-root project/traceability --stage mbd-dev \
  --node mbd-plan --phase <gate|execute|post|dispatch|other> \
  --category <gate_missing_input|exec_error|post_missing_output|contract_mismatch|env_dep|prose_ambiguity|other> \
  --rc <失败命令退出码，机械抄> --repro "<可重放的失败命令行，机械抄>" \
  --evidence "<错误输出头几行/缺失路径，机械抄>"
```

> 本步收尾（台账/快照/埋点）按总纲「## 步协议」执行，收尾命令在同一轮响应中一并提交；未按协议收尾 = 本步未完成。
