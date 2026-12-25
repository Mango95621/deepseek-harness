
> **本步原则**：**零引用原则（LD-014）**：target 的 SKILL.md / prompts 中禁止出现旧世界载体字面——`.claude/*` 路径、旧 slash 命名（`/yxspec:<name>`）、「旧入口作为 baseline」类迁移过程表述；下游尚未迁移的流程用**能力描述**，已完成 skill 化的流程括号附**实指 skill 名**；旧入口信息只活在审计档案里。target 不列 `SKILL_DIR`/`FRAMEWORK_ROOT`/`PROJECT_ROOT` 等安装布局缓存表，也不依赖审计记录。工作区绑定 = **单仓基线、宿主 cwd 即仓根**（package root 永不参与 workspace 推导）——旧 resolve_workspace.py 复制规则按映射总表删除；宿主显式调用由引擎 frontmatter 承载——旧 agents/openai.yaml 生成规则删除。resource 路径一律 package-relative；脚本用自身 realpath，不把当前安装路径写进业务逻辑。

## 会话台账（Step级）

**step 指标台账** —— post 通过后**必须**追加一行（append-only；停步也照记；字段纪律与可选参数见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/ledger-step.py --trace-root project/traceability --stage flow-migration --node controller-gen \
  --action "<策略标识，<capability>/<impl>>" \
  --in <输入规模> --out <产出规模> --skipped <跳过数> --retry <重试数> --error <失败数> \
  --summary "<一句话 + 关键计数>"
```

**gate（前置门控）** —— 本步开始前确认**所需输入**就绪；缺任 → 停步，不得自报完成：

```bash
for p in project/inputs/migration-records; do
  [ -e "$p" ] || { echo "gate: 输入缺失 $p"; exit 1; }
done
echo "gate: 输入就绪（1 项）"
```

**策略：generate（生成 user-only controller）** —— 从 `project/traceability/mounts/references/controller-template.md` 复制控制器骨架，按 source 账本（`component-map.md` / `behavior-ledger.md` / `data-flow.md`）填入**真实**阶段、产物、gate、状态与人工决策，写到 target `<steps/commands>/<stage>/SKILL.md`（`<stage>` = 本轮迁移的 flow 名）。

**逐项对应，不增不减**：source 中存在的阶段顺序、产物、gate、状态与人工决策，每一条都要有对应物；source 没有的控制语义一律不加（LD-010）。适配逐项对号 `project/traceability/mounts/references/carrier-adaptation.md` 白名单，对不上的项回 design-checkpoint 重议。决策表口径（含零引用原则 LD-014 的实指规则 LD-023/LD-025）见 `project/traceability/mounts/references/locked-decisions.md`。

target 的路径规则（照做，别自创）：

- `prompts/`、`scripts/`、`templates/` 等随包资源按**宿主实际加载的 package 位置**相对解析；脚本用自身 realpath，**不把安装路径写进业务逻辑**。
- **工作区绑定 = 单仓基线，宿主 cwd 即仓根**——不产出 workspace resolver、不写 marker 探测（旧 `resolve_workspace.py` 规则按映射总表删除）；package root 永远不参与 workspace 推导。
- source 有 worker dispatch 且 prompt 正文含机械可替换锚点时：把随包 `render_prompt.py`（见 resource-migrate 步 assets）复制为 target `scripts/render_prompt.py`，派发前按 controller SKILL.md 声明的锚点映射表机械渲染并落盘 `project/traceability/spawn/dispatch/<role>-<worker-id>.md`（**LD-027 盲派发**：per-worker 唯一文件名；controller 不读渲染产物全文，只消费 stderr 诊断行；worker 首个动作 Read + 核对 `prompt_sha256`）。`prompts/` 正文保持 byte-faithful。
- 派发用的 workspace / prompt / script / shared 路径一律用**绝对路径**；零候选或多候选必须**阻塞并报 reason code**（不猜、不降级静默）。
- target **不列** `SKILL_DIR`、`FRAMEWORK_ROOT`、`PROJECT_ROOT` 等安装布局缓存表，**不依赖**审计记录（`.agents/migration-records/`、`flow-contract.json`、manifest、ledger 一概不引用）。
- **零引用原则**：target 正文不得出现 `.claude/*`、旧 slash 命名、「旧入口作为 baseline」类表述；下游未迁移流程写**能力描述**，已 skill 化流程括号附**实指 skill 名**。

**完成条件**：target `<steps/commands>/<stage>/SKILL.md` 落盘，是一个**可显式调用**的 controller；阶段顺序、产物与 source 中存在的控制语义逐项有对应物；target 文本**没有**审计文件或 source pipeline 的运行时依赖，也没有旧世界载体字面。

**post（后置门控）** —— 本步完成后确认**产出物**落盘；缺任 → 停步重做，不得自报完成：

```bash
for p in project/inputs/migration-records; do
  [ -e "$p" ] || { echo "post: 产物缺失 $p"; exit 1; }
done
echo "post: 产物就绪（1 项）"
```

**step 快照（全局回溯点）** —— post 通过后把**本步产物**单独提交并打快照 tag（幂等/非仓不停步；回溯用法见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/snapshot-git-checkpoint.py --trace-root project/traceability --stage flow-migration \
  --node controller-gen --outputs "project/inputs/migration-records" --repo "" \
  --tag True --tag-prefix "yxspec"
```

**失败埋点（on-failure 协议）** —— 本步**任何失败先记 fault 再停步**（不记就停 = 丢现场；severity/字段纪律与可选参数见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/fault-capture.py record --trace-root project/traceability --stage flow-migration \
  --node controller-gen --phase <gate|execute|post|dispatch|other> \
  --category <gate_missing_input|exec_error|post_missing_output|contract_mismatch|env_dep|prose_ambiguity|other> \
  --rc <失败命令退出码，机械抄> --repro "<可重放的失败命令行，机械抄>" \
  --evidence "<错误输出头几行/缺失路径，机械抄>"
```

> 本步收尾（台账/快照/埋点）按总纲「## 步协议」执行，收尾命令在同一轮响应中一并提交；未按协议收尾 = 本步未完成。
