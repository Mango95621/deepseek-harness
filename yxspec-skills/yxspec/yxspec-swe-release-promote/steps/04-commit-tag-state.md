
> **本步原则**：changelog 与 tag 是全流程唯一的两处 stage 路径：tag 只打在 app_src 子模块、tag 名 = 新 APP_VERSION（release 阶段无 seq 段）。git 动作自动执行、分级回滚——commit 失败 checkout 还原、tag 已存在停步人工诊断（版本号与 git tag 漂移，用 `git tag -l` 对照 state.history）、push 失败撤本地 tag + reset --soft 并保留源码改动。state 写失败仅警告不回滚（可由 reconcile 再收敛）。一律先子模块后主仓；`--no-push` 只做本地 commit/tag（调试）。

## 会话台账（Step级）

**step 指标台账** —— post 通过后**必须**追加一行（append-only；停步也照记；字段纪律与可选参数见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/ledger-step.py --trace-root project/traceability --stage swe-release-promote --node commit-tag-state \
  --action "<策略标识，<capability>/<impl>>" \
  --in <输入规模> --out <产出规模> --skipped <跳过数> --retry <重试数> --error <失败数> \
  --summary "<一句话 + 关键计数>"
```

**gate（前置门控）** —— 本步开始前确认**所需输入**就绪；缺任 → 停步，不得自报完成：

```bash
for p in project/traceability/invocations/swe-release-promote/promote.json project/traceability/invocations/swe-release-promote/build.json project/build project/source/app_src; do
  [ -e "$p" ] || { echo "gate: 输入缺失 $p"; exit 1; }
done
echo "gate: 输入就绪（4 项）"
```

**策略：atomic-promote（changelog 追加 → 子模块提交打 tag → 主仓提交 → 分级回滚）** —— 顺序闭环；每级失败就地回滚到该级之前。

**① changelog 追加**——目标 `project/source/app_src/changelog.md`（不存在则创建 `# Changelog` 头部）；插入位置 = 文件顶部标题之后、**已有第一条版本块之前**。按 `project/traceability/mounts/templates/changelog_entry.md` 填满全部占位符：

| 占位 | 取数 |
|---|---|
| `APP_VERSION` / `STAGE` / `SEQ` | `project/traceability/invocations/swe-release-promote/promote.json` 的 `to` / `new_stage` / `parsed.seq`（release 阶段 `seq` 为 null，按模板语义留空/去段） |
| `RELEASE_DATE` | 运行当天 `YYYY-MM-DD` |
| `CHIP_VERSION` | `project/traceability/invocations/swe-release-promote/promote.json` 的 `current.plat_var_version` |
| `CHANGE_RANGE` / `ADDED_BULLETS` / `FIXED_BULLETS` / `CHANGED_BULLETS` / `REMOVED_BULLETS` / `COMPARE_LINK` | 上游（report）步落盘的 `project/traceability/invocations/swe-release-promote/changelog-facts.json` —— **照抄不重算**（计数、区间、比对链接都是同一份事实的副本） |

**② tag 注释**——按 `project/traceability/mounts/templates/promote_tag_message.md` 填满（阶段过渡专用模板：FROM/TO 版本与 stage、门控三结论、`CONFIRM_TYPE` = `human`（`confirmed=true`）/ `auto`、BSP 与固件版本），写 `project/traceability/invocations/swe-release-promote/promote-tag-msg.txt`（**仓库内临时文件，禁 /tmp**）：

| 占位 | 取数 |
|---|---|
| `FROM_VER` / `TO_VER` | `promote_record.from` / `promote_record.to` |
| `FROM_STAGE` / `TO_STAGE` | `promote_record.from_stage` / `promote_record.new_stage` |
| `CONFIRM_TYPE` | `promote_record.confirmed` → `human` / `auto` |
| `UT_VERDICT` / `IT_VERDICT` / `STATIC_VERDICT` / `CRITICAL_DEFECT_COUNT` | `changelog_facts` 的 `ut_verdict`/`it_verdict`/`static_verdict`；critical 计数取 `promote_record.gates.critical_defect_count` |
| `LAST_TAG` / `COMMIT_COUNT` | `changelog_facts.change_range` 的起点 tag / 区间 commit 计数 |
| `CHIP_VERSION` / `FIRMWARE_VERSION` / `BSP_TAG` | `promote_record.current.plat_var_version` / `current.plat_firmware_version` / 当前 bsp tag |
| `RELEASE_DATE` / `GIT_BRANCH` / `GIT_USER` | 运行当天 / `promote_record.branch` / `git config user.name` |

**③ 子模块 commit + tag + push**（promote 专用 commit message——源 Step 6；分级回滚闭环在一条 bash 内；运行时携带 `--no-push`（→ config `no_push` 置 true）时去掉两条 push）：

```bash
cd project/source/app_src
git add -- project/source/app_src/config/app_version.h project/source/app_src/changelog.md
git commit -m "Added:promote <from_stage>→<new_stage> 到 <to>

阶段过渡：<promote_record.from> → <promote_record.to>
门控状态：UT=<v>, IT=<v>, static=<v>, critical_defect=<n>" || { git checkout -- project/source/app_src/config/app_version.h project/source/app_src/changelog.md; echo "commit 失败已还原，停步"; exit 1; }
git tag -a "<promote_record.to>" -F project/traceability/invocations/swe-release-promote/promote-tag-msg.txt \
  || { git tag -l "<promote_record.to>" | grep -q . && echo "tag 已存在——版本号与 git tag 漂移，停步人工诊断（git tag -l 对照 state.history）"; \
       git reset --soft HEAD~1; exit 1; }
git push origin HEAD || { git tag -d "<promote_record.to>"; git reset --soft HEAD~1; echo "push 失败已回滚（源码改动保留），停步"; exit 1; }
git push origin "<promote_record.to>" || { git tag -d "<promote_record.to>"; git reset --soft HEAD~1; echo "push tag 失败已回滚，停步"; exit 1; }
```

> tag 只打在 app_src 子模块（与版本号语义锚定一致），tag 名 = 新 `APP_VERSION`（release 阶段无 seq 段）。
> **tag message 必须用** `project/traceability/invocations/swe-release-promote/promote-tag-msg.txt` 的仓库内路径——旧单体写作包内模板绝对路径（`$WS/.agents/skills/swe-release-promote/templates/promote_tag_message.md`）并注明「cwd=app_src，相对路径会解析错位」；新架构下模板经 `project/traceability/mounts/templates` 解析为仓库相对路径，运行上下文一律先落 `runtime_dir` 再 `-F` 引用。
> `_build/` 不追踪（产物不入 git）；`project/source/app_src/config/app_version.h` 与 changelog 是仅有的两处 stage 路径。

**④ 主仓 commit + push**（子模块 tag 已推远端，指针随之就位；失败回滚只撤 commit 不动子模块）：

```bash
git add -- project/source/app_src project/releases/version-state.json project/build
git commit -m "chore(release): 阶段过渡 <from_stage>→<new_stage> <promote_record.to>" \
  || echo "（主仓无变更，跳过提交）"
git push origin HEAD || { git reset --soft HEAD~1; echo "主仓 push 失败已回退，停步"; exit 1; }
```

**⑤ 阶段过渡发布凭据**——写 `project/traceability/invocations/swe-release-promote/publish.json`：`{"tag": ..., "commit": "<app_src sha>", "pushed": <bool>, "changelog_lines": <n>}`（pack-state 步与摘要读它）。

> **静态件禁写运行上下文**：`promote-tag-msg.txt` 等运行上下文只落 `project/traceability/invocations/swe-release-promote/`，不得写回 `project/traceability/mounts/templates/` 下的任何静态模板。
> 幂等：tag 已存在 = 上次发布已落（③ 显式停步人工诊断，不静默续）；`--no-push` 重跑时本地 tag/commit 已在，跳过 ③④ 的本地动作只补 push。

**策略：promote-state（state 台账 → 阶段过渡摘要）** —— state 写失败不掩盖前几步成果，仅警告。

**① state 台账**（源 Step 7。写失败仅警告不终止——账本可由 reconcile 再收敛）：

```bash
YXSPEC_PROJECT_ROOT=. python3 project/traceability/mounts/scripts/version_state.py reconcile
YXSPEC_PROJECT_ROOT=. python3 project/traceability/mounts/scripts/version_state.py state-append-history \
  --event promote \
  --field tag="\"<project/traceability/invocations/swe-release-promote/promote.json 的 to>\"" \
  --field from_stage="\"<promote_record.from_stage>\"" \
  --field to_stage="\"<promote_record.new_stage>\"" \
  --field gates="{\"ut\":\"<ut_verdict>\",\"it\":\"<it_verdict>\",\"static\":\"<static_verdict>\",\"critical_defect_count\":<n>}" \
  --field confirmed=<promote_record.confirmed>
```

`ut/it/static` 三个结论与 `critical_defect_count` 取 `project/traceability/invocations/swe-release-promote/changelog-facts.json` 与 `promote_record.gates`（上游一次算完的事实，不重算）。**事件名固定为 `promote`**（源 Step 7 的 `--event promote`）——是 `/yxspec-swe-release` 的 `seq_bump`/`upgrade_bump` 事件的区分点，也是首版/迭代判定回看 tag 序列时的阶段过渡标记。

**② 阶段过渡摘要**（源 Step 8 固定结构。展示跟着产生它信息的步走，不立摘要步）——向用户复述：

```text
阶段过渡完成：
  <promote_record.from> → <promote_record.to>
  stage: <from_stage> → <new_stage>
  tag: <promote_record.to>  (pushed / 本地 --no-push)
  门控：UT=<v>, IT=<v>, static=<v>, defect=<n>
  确认：<human（--confirm）/ auto>

下一步建议：
  - 继续 seq 迭代：/yxspec-swe-release
  - 若是 release 正式版：/yxspec-sqt-defect-feedback  + 量产 tag 流程
```

> **下一步建议只作本步收尾话术**——「做完去哪」的路由单源在 `commands/command-flow.yaml`（advise 动态渲染），命令内正文不承担路由。
> 幂等：history **append-only**，重跑多一行属重跑信号，可接受。

**post（后置门控）** —— 本步完成后确认**产出物**落盘；缺任 → 停步重做，不得自报完成：

```bash
for p in project/traceability/invocations/swe-release-promote/publish.json; do
  [ -e "$p" ] || { echo "post: 产物缺失 $p"; exit 1; }
done
echo "post: 产物就绪（1 项）"
```

**step 快照（全局回溯点）** —— post 通过后把**本步产物**单独提交并打快照 tag（幂等/非仓不停步；回溯用法见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/snapshot-git-checkpoint.py --trace-root project/traceability --stage swe-release-promote \
  --node commit-tag-state --outputs "project/traceability/invocations/swe-release-promote/publish.json" --repo "" \
  --tag True --tag-prefix "yxspec"
```

**失败埋点（on-failure 协议）** —— 本步**任何失败先记 fault 再停步**（不记就停 = 丢现场；severity/字段纪律与可选参数见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/fault-capture.py record --trace-root project/traceability --stage swe-release-promote \
  --node commit-tag-state --phase <gate|execute|post|dispatch|other> \
  --category <gate_missing_input|exec_error|post_missing_output|contract_mismatch|env_dep|prose_ambiguity|other> \
  --rc <失败命令退出码，机械抄> --repro "<可重放的失败命令行，机械抄>" \
  --evidence "<错误输出头几行/缺失路径，机械抄>"
```

> 本步收尾（台账/快照/埋点）按总纲「## 步协议」执行，收尾命令在同一轮响应中一并提交；未按协议收尾 = 本步未完成。
