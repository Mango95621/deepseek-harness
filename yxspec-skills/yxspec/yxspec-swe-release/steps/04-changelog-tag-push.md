
> **本步原则**：tag 只打在 app_src 子模块（与版本号语义锚定一致，tag 名 = 新 APP_VERSION）；push 前先推子模块再推主仓（倒序会让主仓指针悬空）。分级回滚：子模块 commit 失败还原宏与 changelog 终止；tag 失败 tag -d；push 失败 tag -d + reset --soft（保留源码改动供人工复查，不污染主仓）。tag 已存在 → 停步人工诊断（版本号 parse 状态与 git tag 漂移，用 git tag -l 对照 state.history）。需子模块远端与主仓远端可达，不可达按分级回滚终止。

## 会话台账（Step级）

**step 指标台账** —— post 通过后**必须**追加一行（append-only；停步也照记；字段纪律与可选参数见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/ledger-step.py --trace-root project/traceability --stage swe-release --node changelog-tag-push \
  --action "<策略标识，<capability>/<impl>>" \
  --in <输入规模> --out <产出规模> --skipped <跳过数> --retry <重试数> --error <失败数> \
  --summary "<一句话 + 关键计数>"
```

**gate（前置门控）** —— 本步开始前确认**所需输入**就绪；缺任 → 停步，不得自报完成：

```bash
for p in project/build project/traceability/invocations/swe-release/bump.json project/source/app_src; do
  [ -e "$p" ] || { echo "gate: 输入缺失 $p"; exit 1; }
done
echo "gate: 输入就绪（3 项）"
```

**策略：atomic-tag（changelog 追加 → 子模块提交打 tag → 主仓提交 → 分级回滚）** —— 顺序闭环；每级失败就地回滚到该级之前。

**① changelog 追加**——目标 `project/source/app_src/changelog.md`（不存在则创建 `# Changelog` 头部）；插入位置 = 文件顶部标题之后、**已有第一条版本块之前**。按 `project/traceability/mounts/templates/changelog_entry.md` 填满全部占位符：

| 占位 | 取数 |
|---|---|
| `APP_VERSION` / `STAGE` / `SEQ` | `project/traceability/invocations/swe-release/bump.json` 的 `to` / `parsed.stage` / `parsed.seq` |
| `RELEASE_DATE` | 运行当天 `YYYY-MM-DD` |
| `CHIP_VERSION` | bump-macro 的 `facts.current.plat_var_version`（同 `project/traceability/invocations/swe-release/bump.json`） |
| `CHANGE_RANGE` / `ADDED_BULLETS` / `FIXED_BULLETS` / `CHANGED_BULLETS` / `REMOVED_BULLETS` / `COMPARE_LINK` | 上一（traceability-report）步落盘的 `project/traceability/invocations/swe-release/changelog-facts.json` —— **照抄不重算**（计数、区间、比对链接都是同一份事实的副本） |

**② tag 注释**——按 `project/traceability/mounts/templates/tag_message.md` 填满（计数与 SWR/SYS/PRD 覆盖、UT/IT/Static 结论同取 `changelog-facts.json`），写 `project/traceability/invocations/swe-release/tag-msg.txt`（**仓库内临时文件，禁 /tmp**）。

**③ 子模块 commit + tag + push**（分级回滚闭环在一条 bash 内；运行时携带 `--no-push`（→ config `no_push` 置 true）时去掉两条 push）：

```bash
cd project/source/app_src
git add -- project/source/app_src/config/app_version.h project/source/app_src/changelog.md
git commit -m "feat(release): <APP_VERSION_NEW>

<一行摘要>
本版本变更 N 条（Added <a> / Fixed <f> / Changed <c> / Removed <r>）
详见 changelog.md" || { git checkout -- project/source/app_src/config/app_version.h project/source/app_src/changelog.md; echo "commit 失败已还原，停步"; exit 1; }
git tag -a "<APP_VERSION_NEW>" -F project/traceability/invocations/swe-release/tag-msg.txt \
  || { git tag -l "<APP_VERSION_NEW>" | grep -q . && echo "tag 已存在——版本号与 git tag 漂移，停步人工诊断（git tag -l 对照 state.history）"; \
       git reset --soft HEAD~1; exit 1; }
git push origin HEAD || { git tag -d "<APP_VERSION_NEW>"; git reset --soft HEAD~1; echo "push 失败已回滚（源码改动保留），停步"; exit 1; }
git push origin "<APP_VERSION_NEW>" || { git tag -d "<APP_VERSION_NEW>"; git reset --soft HEAD~1; echo "push tag 失败已回滚，停步"; exit 1; }
```

> tag 只打在 app_src 子模块（与版本号语义锚定一致），tag 名 = 新 `APP_VERSION`。
> `_build/` 不追踪（产物不入 git）；`project/source/app_src/config/app_version.h` 与 changelog 是仅有的两处 stage 路径。

**④ 主仓 commit + push**（子模块 tag 已推远端，指针随之就位；失败回滚只撤 commit 不动子模块）：

```bash
git add -- project/source/app_src project/releases/version-state.json project/build
git commit -m "chore(release): 发布 <APP_VERSION_NEW>" \
  || echo "（主仓无变更，跳过提交）"
git push origin HEAD || { git reset --soft HEAD~1; echo "主仓 push 失败已回退，停步"; exit 1; }
```

**⑤ 发布凭据**——写 `project/traceability/invocations/swe-release/publish.json`：`{"tag": ..., "commit": "<app_src sha>", "pushed": <bool>, "changelog_lines": <n>}`（pack-state 步与摘要读它）。

> **静态件禁写运行上下文（源「执行纪律」第 5 条）**：`tag-msg.txt` 等运行上下文只落 `project/traceability/invocations/swe-release/`，不得写回 `project/traceability/mounts/templates/` 下的任何静态模板。
> 幂等：tag 已存在 = 上次发布已落（③ 显式停步人工诊断，不静默续）；`--no-push` 重跑时本地 tag/commit 已在，跳过 ③④ 的本地动作只补 push。

**post（后置门控）** —— 本步完成后确认**产出物**落盘；缺任 → 停步重做，不得自报完成：

```bash
for p in project/traceability/invocations/swe-release/publish.json; do
  [ -e "$p" ] || { echo "post: 产物缺失 $p"; exit 1; }
done
echo "post: 产物就绪（1 项）"
```

**step 快照（全局回溯点）** —— post 通过后把**本步产物**单独提交并打快照 tag（幂等/非仓不停步；回溯用法见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/snapshot-git-checkpoint.py --trace-root project/traceability --stage swe-release \
  --node changelog-tag-push --outputs "project/traceability/invocations/swe-release/publish.json" --repo "" \
  --tag True --tag-prefix "yxspec"
```

**失败埋点（on-failure 协议）** —— 本步**任何失败先记 fault 再停步**（不记就停 = 丢现场；severity/字段纪律与可选参数见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/fault-capture.py record --trace-root project/traceability --stage swe-release \
  --node changelog-tag-push --phase <gate|execute|post|dispatch|other> \
  --category <gate_missing_input|exec_error|post_missing_output|contract_mismatch|env_dep|prose_ambiguity|other> \
  --rc <失败命令退出码，机械抄> --repro "<可重放的失败命令行，机械抄>" \
  --evidence "<错误输出头几行/缺失路径，机械抄>"
```

> 本步收尾（台账/快照/埋点）按总纲「## 步协议」执行，收尾命令在同一轮响应中一并提交；未按协议收尾 = 本步未完成。
