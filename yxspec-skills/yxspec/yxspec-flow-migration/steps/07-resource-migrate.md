
> **本步原则**：归属单位是**独立 consumer flow**——「以后可能复用」不构成 shared 证据；每个资源只登记一个归属，不留两个可写 canonical 副本。**source 登记两条硬规则**：① 禁止 `source==canonical` 自指（source_path 必须指真实旧世界源，哪怕文件已删只能从冻结 revision 取回）；② 单一冻结点口径双分支（文件仍在工作树 → 登记工作树字节且必须与冻结 revision 逐字节一致；文件已删除 → 登记 baseline revision 的 `git show` 字节），禁止第三种口径、禁止跨 manifest 混用。执行宪法已解散：**不做全文建库**，切片按受众做内容三分后**内联**进 target，内联必须剥离切片自身 frontmatter 并清除切片间交叉引用（target 正文不得出现切片名）；切片库运行时零感知（target 不得引用 `contracts/` 任何路径）。

## 会话台账（Step级）

**step 指标台账** —— post 通过后**必须**追加一行（append-only；停步也照记；字段纪律与可选参数见总纲 §步协议）：

```
yxspec_ledger_step { traceRoot: 'project/traceability', stage: 'flow-migration', node: 'resource-migrate', action: '<策略标识，<capability>/<impl>>', inputCount: <输入规模>, outputCount: <产出规模>, skipped: <跳过数>, retry: <重试数>, error: <失败数>, summary: '<一句话 + 关键计数>' }
```

**gate（前置门控）** —— 本步开始前确认**所需输入**就绪；缺任 → 停步，不得自报完成：

```bash
for p in project/inputs/migration-records; do
  [ -e "$p" ] || { echo "gate: 输入缺失 $p"; exit 1; }
done
echo "gate: 输入就绪（1 项）"
```

**策略：classify（资源复制与归属分类）** —— **先追踪真实调用闭包，再分类**。归属判定口径见 `project/traceability/mounts/references/resource-ownership.md`；脚本运行时契约（CLI/退出码/读写/绝对路径约定）见 `project/traceability/mounts/references/script-ownership.md`；manifest 字段模板见 `project/traceability/mounts/references/evidence-templates.md`（`## scripts-manifest.json` / `## resources-manifest.json`）。

**归属单位 = 独立 consumer flow**，按证据分三档：

| 归属 | 判据 | 动作 |
|---|---|---|
| `flow-local` | 只有一个独立 flow 真实消费 | 物理复制进 target `<steps/commands>/<stage>/{scripts,templates,rules}/` |
| `shared` | **≥2 个独立 flow 真实使用且行为契约兼容** | 放进已存在或明确批准的 canonical shared root（`` 非空时即为该路径；留空 = 本次无 shared closure）；**「以后可能复用」不构成 shared 证据** |
| `reference-only-unwired` | 机读镜像/派生生态失去唯一运行时消费者（LD-024 口径） | 不打包、不预留 shared 位；整批登记进 manual_cleanup_candidates |

- **按真实运行时消费者定性**，不按文档自称的「镜像/双通道」关系——文档级冗余不构成运行时消费证据。
- 每个资源**只登记一个归属**，不能留下两个可写 canonical 副本；规则、模板和脚本同样遵循此判断。
- 载体件已转为宿主工具，target flow 直接使用宿主提供的能力，不再复制或执行脚本文件：`yxspec_product_prd_config`、`yxspec_product_prd_coverage`、`yxspec_product_prd_lease`、`yxspec_product_prd_retry`、`yxspec_product_prd_signoff`、`yxspec_product_prd_state`、`yxspec_product_prd_watchdog`、`yxspec_product_ut_report` 与 `yxspec_render_prompt`。这些宿主工具不占用 target 的 `scripts/` 物理复制闭包；`yxspec_render_prompt` 的派发用法由 controller-gen 步的路径规则声明（LD-018/LD-027）。其余归属/保全/溯源规则不变。

**执行宪法（LD-015）：不做全文建库。** 宪法已解散，其规则以 `contracts/slices` 切片库为**生成期**事实源：按切片 frontmatter 的受众（worker / orchestrator / 双方）选取相关切片 → **内容三分修订**（删死路径条款、剥离编排器条款出 worker 片、纯纪律归并）→ **内联**进 target 的 `prompts/` 或 SKILL.md。内联时**必须剥离切片自身的 frontmatter**（其 `dropped` 字段含 `.claude/*` 与旧 slash 字面，随正文内联即违反 LD-014），并清除切片正文中残留的切片间交叉引用（如「见 xx 片」）——**target 正文不得出现切片名**。dispatch payload 以 `rules_inline: [{slice_id, sha256}]` 登记所注入切片（正文已内联，不再传全文）。宪法曾存在于 `.agents/agents/` 等 discovery 目录的事实**必须如实登记**——不得记录为 "none observed"。切片库运行时零感知：target **不得引用** `contracts/slices` 任何路径。若把切片原件复制进 target 作溯源参考，副本必须与内联同规（剥 frontmatter、清 LD-014 字面），运行时零读取、仅人工参考。

**source 登记两条硬规则（逐条对账，违反即整批 FAIL）：**

1. **禁止 `source==canonical` 自指**——manifest 的 `source_path` 必须指**真实旧世界源**（哪怕旧世界文件已删除、只能从冻结 revision 取回）。脚本「包内自包含内联」后图省事把 source 改指包内现役，会在 validator 反自指守门（F2）下整批 FAIL，且自指登记等于让 target 自我认证。包内相对绑定的合法表达是 `source_path`（旧世界真实源）+ `transformation: adapted` + `reason`（写明包内路径绑定与演进事实）。
2. **单一冻结点口径（与 validator `_source_bytes` 同构的双分支）**，按文件现状二分：
   - **文件仍在工作树**：登记工作树字节 hash（EOL 三态任一，推荐 raw），且工作树文件必须与冻结 revision **逐字节一致**——不一致时先 commit/revert 处理 dirty 再登记，「标记 dirty」不能替代字节一致；
   - **文件已删除**（LD-011 保留基线后被清理的旧世界文件）：登记 `source.baseline.revision` 的 `git show` 字节 hash；
   - **禁止**第三个口径（如「迁移动作时刻的另一工作区」），禁止不同 manifest 混用口径。

- **记录根口径覆盖（强制）**：本步所引参考件（`resource-ownership.md`、`script-ownership.md`）里出现的历史审计目录 `<TARGET_SKILL_DIR 所属仓根>/.agents/migration-records/<target>/` **一律按本命令 `record_root` 落位**——即 `project/inputs/migration-records/<target>/`（运行态三分区，§10.4）；两个 manifest 就写在那里。参考件里那个路径只作溯源（LD-006 的载体已被新架构取代），**不是**运行期落点。

**完成条件**：target 所有运行时资源都能从 package 或明确登记的 shared closure 定位；`scripts-manifest.json` 与 `resources-manifest.json` 落盘且**没有**未证明的 shared、缺失文件或隐式外部路径；source 登记无反自指、口径单一；宪法切片已按三分内联且 target 正文零切片名/零切片库路径。

**post（后置门控）** —— 本步完成后确认**产出物**落盘；缺任 → 停步重做，不得自报完成：

```bash
for p in project/inputs/migration-records; do
  [ -e "$p" ] || { echo "post: 产物缺失 $p"; exit 1; }
done
echo "post: 产物就绪（1 项）"
```

**step 快照（全局回溯点）** —— post 通过后把**本步产物**单独提交并打快照 tag（幂等/非仓不停步；回溯用法见总纲 §步协议）：

```
yxspec_snapshot_checkpoint { traceRoot: 'project/traceability', stage: 'flow-migration', node: 'resource-migrate', outputs: ['project/inputs/migration-records'], repo: '', tag: true, tagPrefix: 'yxspec' }
```

**失败埋点（on-failure 协议）** —— 本步**任何失败先记 fault 再停步**（不记就停 = 丢现场；severity/字段纪律与可选参数见总纲 §步协议）：

```
yxspec_fault_record { traceRoot: 'project/traceability', stage: 'flow-migration', node: 'resource-migrate', phase: '<gate|execute|post|dispatch|other>', category: '<gate_missing_input|exec_error|post_missing_output|contract_mismatch|env_dep|prose_ambiguity|other>', rc: <失败命令退出码，机械抄>, repro: '<可重放的失败命令行，机械抄>', evidence: '<错误输出头几行/缺失路径，机械抄>' }
```

> 本步收尾（台账/快照/埋点）按总纲「## 步协议」执行，收尾命令在同一轮响应中一并提交；未按协议收尾 = 本步未完成。
```
```
