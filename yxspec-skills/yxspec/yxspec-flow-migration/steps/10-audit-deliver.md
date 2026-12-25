
> **本步原则**：**迁移器不自动删除旧 command/agent/pipeline**——旧世界保留为基线（LD-011），只输出 `manual_cleanup_candidates`，用户在全部节点迁完后自行清理（删除前可用冻结 revision `git show` 复验）。**不自动 commit/push**（LD-012）——命令内零 git 写语义，收口由 master 的 close 槽承担（提交不 push）；push 是人工动作，授权前必须在 **push 目的仓的工作区**（merge/rebase 后）实跑 validator 且 rc=0、原始输出与退出码入档（LD-026）。多会话并发：`migration-records/**` 与裁决表是**追加型**共享文件，push 前 fetch/rebase 整合远程，冲突解决后**必须复跑 validator 至 rc=0**，不得直接 push 未整合或未重验的提交。审计记录只供迁移审阅/validator 使用——不得进 target delivery closure，也不得被 controller 当配置、约束、hash 清单或恢复状态。

## 会话台账（Step级）

**step 指标台账** —— post 通过后**必须**追加一行（append-only；停步也照记；字段纪律与可选参数见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/ledger-step.py --trace-root project/traceability --stage flow-migration --node audit-deliver \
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

**策略：deliver（审计交付与清理候选）** —— 收口本轮迁移的审计记录并出具交付摘要。六件审计记录（`project/inputs/migration-records/<target>/` 下）与它们的字段模板见 `project/traceability/mounts/references/evidence-templates.md`：

`component-map.md`（+ `behavior-ledger.md` / `data-flow.md` / `focused-test-matrix.md`）· `flow-contract.json` · `prompt-manifest.json` · `scripts-manifest.json` · `resources-manifest.json` · `static-validation.md` · `migration-ledger.md`。

**交付摘要必须能区分五段**（不许混成一段）：

1. **target runtime**：写进 `<steps/commands>/<stage>/` 的控制器、prompts、scripts/templates/rules；
2. **shared delivery closure**：登记进 shared canonical root 的资源（无则显式写「无 shared closure」）；
3. **audit records**：本轮审计记录根路径（只供迁移审阅与 validator 使用，**不进 target delivery closure**）；
4. **manual cleanup candidates**：旧 command / 旧角色 / legacy pipeline / 已被 target 收编的单消费者资源——**只列不删**（`auto_delete=False`）；用户可在全部节点迁移并完成最终检查后手动清理，删除前可依记录的 Git revision 用 `git show` 复验 source；
5. **pending runtime 证据**：未完成的 runtime probe / portability / 授权项，逐条列明（`ENTRY_PORTED` / `FLOW_PORTABLE` 保持 pending，**不粉饰**）。

`migration-ledger.md` 按模板写全，并**引用本轮裁决表（record 侧 `locked-decisions.md`）的每个新 ID**；`status` 一律用允许枚举（`pending / in_progress / complete / done / verified / blocked`），语义化状态不得自造。当某状态升到 `verified` 时，按模板补 `runtime_evidence` 段（引用可复跑的 E2E fixture 存档路径，禁止口述"当时跑过"）。

**收尾纪律**：

- **不自动 commit / push**（`auto_commit_push=False`）——命令内零 git 写语义；命令级收口（产物提交 + 完成行）由 master 的 close 槽承担（**提交不 push**）。用户明确授权提交时，先展示精确文件、dirty 保护项、测试结果与仍 pending 的 runtime 项。
- **push 前终审强制门**：任何迁移相关 commit/push 前，必须在 **push 目的仓的工作区**（merge/rebase 后）实跑 verify-package 步的 validator 且 rc=0，原始输出与退出码写入 `static-validation.md`；在迁移发生地通过的终审不能替代目的仓的终审。该终审同时是包内副本 ↔ 源位双向漂移的检测门，漂移 FAIL 不得靠重基线化静默消除。
- **多会话并发协调**：`migration-records/**` 与裁决表是多会话共享的**追加型**文件——push 前 fetch/rebase 整合远程；rebase 后涉及记录/决策文件的合并冲突（含重写 roots/hash）解决后**必须复跑 validator 至 rc=0**，不得直接 push 未整合或未重验的提交；裁决表追加行冲突默认双侧保留 + 重排 ID，ID 语义冲突停给用户裁决。

**记录根口径覆盖（强制）**：`project/traceability/mounts/references/evidence-templates.md` 里出现的历史审计目录 `<TARGET_SKILL_DIR 所属仓根>/.agents/migration-records/<target>/` **一律按本命令 `record_root` 落位**——即 `project/inputs/migration-records/<target>/`（运行态三分区，§10.4）；`git check-ignore` 那条可版本化检查照做（`project/inputs/` 在本仓是跟踪目录，本来就过），参考件里那个路径只作溯源。

**完成条件**：`migration-ledger.md` 落盘且六件审计记录齐备；交付摘要五段可区分；`manual_cleanup_candidates` 明确列出；pending runtime 项已登记（不静默丢弃）。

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
  --node audit-deliver --outputs "project/inputs/migration-records" --repo "" \
  --tag True --tag-prefix "yxspec"
```

**失败埋点（on-failure 协议）** —— 本步**任何失败先记 fault 再停步**（不记就停 = 丢现场；severity/字段纪律与可选参数见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/fault-capture.py record --trace-root project/traceability --stage flow-migration \
  --node audit-deliver --phase <gate|execute|post|dispatch|other> \
  --category <gate_missing_input|exec_error|post_missing_output|contract_mismatch|env_dep|prose_ambiguity|other> \
  --rc <失败命令退出码，机械抄> --repro "<可重放的失败命令行，机械抄>" \
  --evidence "<错误输出头几行/缺失路径，机械抄>"
```

> 本步收尾（台账/快照/埋点）按总纲「## 步协议」执行，收尾命令在同一轮响应中一并提交；未按协议收尾 = 本步未完成。
