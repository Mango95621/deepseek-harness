
> **本步原则**：**确认前不得进入下一步**——摘要在写 target 之前给出，用户拍板后才进入 controller 生成。摘要只回答 6 项：保留哪些旧阶段/产物/gate/确认/retry/stop/commit 行为；只删哪些 harness metadata；哪些角色成为 controller-private prompt；每个脚本/模板/规则的独立 consumer flow 与归属；是否存在 shared delivery closure；哪些 runtime probe / portability / refinement 留到后续。**禁止把未经用户决定的 preflight、workflow confirm、resume policy、路径重构、公共抽象或语义优化偷偷写进 target**。节点类型前置分类：索引/路由型（无产物、无门禁、无 session）不得硬套 flow 表，形状决策先拍板（LD-022）；流程间消费走确定性脚本调用，不需要 model-invocable skill。

## 会话台账（Step级）

**step 指标台账** —— post 通过后**必须**追加一行（append-only；停步也照记；字段纪律与可选参数见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/ledger-step.py --trace-root project/traceability --stage flow-migration --node design-checkpoint \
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

**策略：checkpoint（用户设计检查点）** —— 在写任何 target 之前，把盘点结果压成一份**待用户拍板**的摘要，落 `project/inputs/migration-records/<target>/design-summary.md`，然后**停下来等用户确认**。

摘要只回答 6 项（不多不少）：

1. 保留哪些旧阶段、产物、gate、确认、retry、stop 和 commit 行为；
2. 只删除哪些 harness metadata；
3. 哪些角色会成为 controller-private prompt；
4. 每个脚本、模板和规则的独立 consumer flow 与归属；
5. 是否存在 shared delivery closure；
6. 哪些 runtime probe、portability 或 refinement 留到后续。

**节点类型前置分类（先做，再填表）**：先判定 flow 形状——**产出型**（有阶段产物/门禁/session → 套标准 flow 表）还是**索引/路由型**（无产物、无门禁、无 session，如下一步推荐类）。索引型节点**不得硬套** controller-template 的 flow 表（会产生假结构），须先向用户拍板三件事：① 形状（人读权威通道为主，决策核是否抽确定性脚本/数据文件）；② 消费接口定性——「user-only skill」与「被其它流程消费」不冲突：流程间消费走确定性脚本调用（`scripts/*.py --json`），不需要 model-invocable skill，也不破 user-only 硬门禁；③ 机读镜像/派生生态按**真实运行时消费者**定性归属（flow-local / shared / reference-only-unwired，LD-024 口径），**不按文档自称的「镜像/双通道」关系**——文档级冗余不构成运行时消费证据。形状量级达到 True 对应的阈值（≥8 个子流程路由，或正文 ≥50KB）时，形状决策是**前置硬门**。

**逐项对号白名单**：摘要里的每一个适配都必须能在 `project/traceability/mounts/references/carrier-adaptation.md`（首轮允许的 carrier adaptation）里对号；对不上的项一律进 `deferred-by-decision`，不得偷渡进 target。决策表（`project/traceability/mounts/references/locked-decisions.md`）已拍板项直接按表落实并在记录里引用决策 ID——**禁止再向用户提问，也不得提出与表内决策相反的推荐**；表未覆盖的业务语义分叉、白名单外变更（refinement）、提交/推送时机才需要问用户。

按需参考：`project/traceability/mounts/references/prd-analysis-example.md`（PRD 类 flow 的完整迁移示例）、`project/traceability/mounts/references/lessons-2026-08.md` / `project/traceability/mounts/references/lessons-2026-09.md`（历史批处理经验：折叠终态 / 批处理自检三件 / 派发与 hash 教训）。摘要字段模板见 `project/traceability/mounts/references/evidence-templates.md`。

- **半停止语义（本步 = 分发段）**：`design-summary.md` 落盘即本步完成；把摘要呈现给用户并**等待答复**——答复（确认 / 修正 / 新增裁决）是**下一次 run 的输入**（幂等重入：摘要已存在且用户确认过 → 本步自跳，不重复问）。
- **禁止偷渡**：preflight、workflow confirmation、resume policy、路径重构、公共抽象、语义优化——source 没有的，本轮一律不加（LD-010）。

- **记录根口径覆盖（强制）**：本步所引参考件（`lessons-*.md` 等）里出现的历史审计目录 `<TARGET_SKILL_DIR 所属仓根>/.agents/migration-records/<target>/` **一律按本命令 `record_root` 落位**——即 `project/inputs/migration-records/<target>/`（运行态三分区，§10.4）；参考件里那个路径只作溯源，**不是**运行期落点。

**完成条件**：`design-summary.md` 落盘（6 项摘要 + 形状分类 + 逐项白名单对号 + deferred 清单）**且用户已确认**迁移范围；未确认 → **停步**，不得进入 controller-gen。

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
  --node design-checkpoint --outputs "project/inputs/migration-records" --repo "" \
  --tag True --tag-prefix "yxspec"
```

**失败埋点（on-failure 协议）** —— 本步**任何失败先记 fault 再停步**（不记就停 = 丢现场；severity/字段纪律与可选参数见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/fault-capture.py record --trace-root project/traceability --stage flow-migration \
  --node design-checkpoint --phase <gate|execute|post|dispatch|other> \
  --category <gate_missing_input|exec_error|post_missing_output|contract_mismatch|env_dep|prose_ambiguity|other> \
  --rc <失败命令退出码，机械抄> --repro "<可重放的失败命令行，机械抄>" \
  --evidence "<错误输出头几行/缺失路径，机械抄>"
```

> 本步收尾（台账/快照/埋点）按总纲「## 步协议」执行，收尾命令在同一轮响应中一并提交；未按协议收尾 = 本步未完成。
