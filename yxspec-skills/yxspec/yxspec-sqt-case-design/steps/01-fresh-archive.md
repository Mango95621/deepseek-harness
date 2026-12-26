
> **本步原则**：本步只做隔离归档（move 不 rm、不留原地副本），不做任何生成。归档清单按 scope 精确（scope 外不动）：--domain=<fd>(FUNC) → func/sqt-tc-func-{fd}-*.md；--top=FUNC → func/ 全部；--subtype=<sub>(NFR) → nfr/sqt-tc-nfr-{sub}-*.md；--top=IF 单协议 → if/sqt-tc-if-{protocol}*.md（含 -p{n} 分片）；--all → func/+nfr/+if/ 全部；对应 Briefing Pack 与主索引随 scope 归档。红线（最高优先·防误归档）：project/specs/sqt-tr/、project/specs/sqt-tp/（含 step_capability.md / stimulus_observation_map.md）、协议 references、project/inputs/parsed/ 严禁 move/改写。归档后全流程禁读 project/.fresh-archive/，禁 git show/log -p/stash 捞历史版本产物当输入（旧文件已 move 出工作区，不许再从归档区或 git 找回）；fresh:true 将透传 worker（禁 20），质量门一个不降（报文完整性 S1/S2、自动化率、oracle 锚 DUT、覆盖率 100% 照常执行）。

## 会话台账（Step级）

**step 指标台账** —— post 通过后**必须**追加一行（append-only；停步也照记；字段纪律与可选参数见总纲 §步协议）：

```
yxspec_ledger_step { traceRoot: 'project/traceability', stage: 'sqt-case-design', node: 'fresh-archive', action: '<策略标识，<capability>/<impl>>', inputCount: <输入规模>, outputCount: <产出规模>, skipped: <跳过数>, retry: <重试数>, error: <失败数>, summary: '<一句话 + 关键计数>' }
```

**gate（前置门控）** —— 本步开始前确认**所需输入**就绪；缺任 → 停步，不得自报完成：

```bash
for p in project/config/yxspec.json; do
  [ -e "$p" ] || { echo "gate: 输入缺失 $p"; exit 1; }
done
echo "gate: 输入就绪（1 项）"
```

**策略：archive（--fresh 先破后立条件归档）** —— 判定主体是主 agent：本轮用户是否显式请求了 fresh 全新重刷，以及 scope（`--all` / `--top=FUNC|NFR|IF` / `--subtype=<sub>` / `--domain=<fd>` / `--top=IF` 单协议）。**无 fresh 请求 → 本步自跳**（零产物零写入，幂等，直接 `--next`）；有 fresh 请求 → 按下面 Step A 执行，Step B 红线随后续全流程生效。

**Step A — 先破·隔离归档**（一条 bash 备料 + 一次宿主工具调用，零生成动作）：

```bash
RUN_ID="fresh-$(date +%Y%m%d-%H%M%S)"
mkdir -p "project/.fresh-archive/$RUN_ID"
```

```
yxspec_sqt_sqt_case_design_guard {
  specsTcDir: 'project/specs/sqt-tc',
  briefsDir: 'project/inputs/extracted/sqt-tc',
  archiveRoot: 'project/.fresh-archive',
  runId: '$RUN_ID',
  scope: '<all|func|nfr|if>',
  domain: '<fd>',
  subtype: '<sub>',
  protocol: '<protocol>',
  specConfig: 'project/config/yxspec.json',
  protectedFiles: 'step_capability.md,stimulus_observation_map.md,peripheral_skill_capability_api.md',
  protectedDirs: 'project/specs/sqt-tr,project/specs/sqt-tp,project/inputs/parsed,project/inputs/raw',
  gitignore: '.gitignore',
  json: true,
}
```

`domain` / `subtype` / `protocol` 按 `scope` 只填对应项，其余留空。guard 宿主工具做四件事（rc≠0 停步）：

1. **归档清单按 scope 命中**（scope 精确，scope 外不动）：`--domain=<fd>`(FUNC) → `func/sqt-tc-func-{fd}-*.md`；`--top=FUNC` → `func/` 全部；`--subtype=<sub>`(NFR) → `nfr/sqt-tc-nfr-{sub}-*.md`；`--top=IF` 单协议（`--protocol`）→ `if/sqt-tc-if-{protocol}*.md`（含 `-p{n}` 分片）；`--all` → `func/+nfr/+if/` 全部。对应 Briefing Pack `project/inputs/extracted/sqt-tc/sqt-tc-brief-*.md` 按 scope 随归档；主索引 `sqt-tc-{spec_id}.md` 随归档（由 master-index 步重新聚合）。
2. **mv 白名单校验**：只允许移动 `project/specs/sqt-tc` 下的 SQT-TC 分文件族与主索引、brief 文件；命中 `step_capability.md,stimulus_observation_map.md,peripheral_skill_capability_api.md`（step_capability.md / stimulus_observation_map.md / peripheral_skill_capability_api.md）或 `project/specs/sqt-tr,project/specs/sqt-tp,project/inputs/parsed,project/inputs/raw`（sqt-tr / sqt-tp / parsed / raw）→ 拒绝并停步（防误归档红线，宁可不 fresh 不可误归档）。
3. **隔离移动**：命中清单 mv 进 `project/.fresh-archive/<RUN_ID>/`（保留相对目录结构；不 rm、不留原地副本、不留 .bak）。move 后工作目录里这些文件消失——worker 起跑时无旧 TC 可抄，但归档区随时可还原（后悔药）。
4. **隔离区不可见保证**：检查 `.gitignore` 含 `project/.fresh-archive`，缺失则追加一行（归档区不进版本库；后续 collect/master-index/coverage 扫描必须排除 `project/.fresh-archive/`，与排除宿主隔离 worktree 目录同级）。

**Step B — 后立·全新生成（红线，随本步生效、后续各步持续遵守）**：

- 唯一输入 = 当前 SQT-TR + SQT-TP + SYS-ARCH + 分类模板（命令级 `templates/sqt-tc-{func,nfr,if}.md.tpl`）+ step_capability.md / stimulus_observation_map.md。
- **禁读 `project/.fresh-archive/` 归档区**；**禁 `git show <ref>:<path>` / `git log -p` / `git stash` / `git restore` / `git checkout --` 捞历史版本产物当输入**（旧产物已 move 出工作区，不许再从归档区或 git 找回）。
- dispatch-worker 步派发 case-worker 时强制注入 `fresh: true`（worker 禁 20：禁 Glob/Read 既有 `project/specs/sqt-tc/**` 产物及 .bak、禁读归档区、禁捞 git 历史，只据 Briefing Pack + 当前模板生成）。
- 质量门一个不降：报文完整性门控（S1/S2）、自动化率（SQT-TP §11.5.4 口径）、oracle 锚定 DUT、覆盖率 100% 照常执行。

> 幂等：无 fresh 请求自跳；归档区已存在同名 RUN_ID 时 guard 拒绝重入（先清点再建）。run_id 仅用于归档目录命名，不写入任何产物、不透传下游（worker 只收 `fresh: true` 布尔）、无收尾校验。旧命令的 `task_sqt_case_design*.md` 全新重写语义在本架构由 **core ledger 三层遥测按 run 分离**承载（不再写 task 文件）；worktree 残料按 collect-selfcheck 步既有注销清单（人工确认）。

**失败埋点（on-failure 协议）** —— 本步**任何失败先记 fault 再停步**（不记就停 = 丢现场；severity/字段纪律与可选参数见总纲 §步协议）：

```
yxspec_fault_record { traceRoot: 'project/traceability', stage: 'sqt-case-design', node: 'fresh-archive', phase: '<gate|execute|post|dispatch|other>', category: '<gate_missing_input|exec_error|post_missing_output|contract_mismatch|env_dep|prose_ambiguity|other>', rc: <失败命令退出码，机械抄>, repro: '<可重放的失败命令行，机械抄>', evidence: '<错误输出头几行/缺失路径，机械抄>' }
```

> 本步收尾（台账/快照/埋点）按总纲「## 步协议」执行，收尾命令在同一轮响应中一并提交；未按协议收尾 = 本步未完成。
