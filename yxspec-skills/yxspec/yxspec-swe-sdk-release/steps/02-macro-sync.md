
> **本步原则**：顺序不可倒：bsp-tag 的 tag 已推送成功才回灌宏；宏值以 bsp-tag 凭据为唯一来源，不重算、不手改头文件。子模块指针更新只在本发布流程发生（子模块指针更新策略）——SDK 指针与 chip_version.h 一律逐文件 add，禁止 `git add .` 夹带无关变更。commit 失败还原宏终止；push 失败 `reset --soft HEAD~1`（保留源码改动供人工复查）并提示检查网络后手动重推；绝不 force push、不改写远端历史。已推送的仓不回滚（只回滚失败那一仓的本地 commit）。

## 会话台账（Step级）

**step 指标台账** —— post 通过后**必须**追加一行（append-only；停步也照记；字段纪律与可选参数见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/ledger-step.py --trace-root project/traceability --stage swe-sdk-release --node macro-sync \
  --action "<策略标识，<capability>/<impl>>" \
  --in <输入规模> --out <产出规模> --skipped <跳过数> --retry <重试数> --error <失败数> \
  --summary "<一句话 + 关键计数>"
```

**gate（前置门控）** —— 本步开始前确认**所需输入**就绪；缺任 → 停步，不得自报完成：

```bash
for p in project/source/app_src/config/chip_version.h project/source/sdk project/traceability/invocations/swe-sdk-release/bsp-tag.json; do
  [ -e "$p" ] || { echo "gate: 输入缺失 $p"; exit 1; }
done
echo "gate: 输入就绪（3 项）"
```

**策略：macro-sync（回灌宏 → 两仓提交 → 推送）** —— 一条确定性脚本走完；宏写入、提交、推送在同一 rc 闭环内，失败按级回滚。

**① 宏回灌**（源 Step 4。旧值先取作还原点；写入后回读校验）：

```bash
python3 project/traceability/mounts/scripts/version-macro-sync.py --workspace-root . \
  --main-repo project/source/app_src --chip-version config/chip_version.h \
  --sdk-pointer project/source/sdk --record project/traceability/invocations/swe-sdk-release/bsp-tag.json \
  --remote origin --commit-message "Added:同步 CHIP_VERSION 到 {bsp_version} [portable: NO]" \
  --out project/traceability/invocations/swe-sdk-release/main-sync.json --json
```

脚本内 `version_state.py read-macros` → `write-macro --key CHIP_VERSION --value <bsp_tag_record.bsp_version>` → `read-macros` 回读：
**只替换双引号内的值、保留注释与换行风格**；回读不等于目标值 → 还原旧值并停步。宏值**只认 bsp-tag 凭据**（不重算、不手改头文件）。

**② 两仓提交**（源 Step 5。源写的是单仓一条 `git add config/chip_version.h` + `git add project/source/sdk` + 一次 commit；真实布局里宏文件住 `project/source/app_src` 子模块、SDK 指针住工作区根，**一个提交跨不了两个 git 仓**，故拆为两仓两次提交，提交消息沿用源字面）：

| # | 仓 | 逐文件 add 的路径 | 提交消息 |
|---|---|---|---|
| 1 | `project/source/app_src`（源「主仓」，宏所在） | `config/chip_version.h` | `Added:同步 CHIP_VERSION 到 {bsp_version} [portable: NO]`（`{bsp_version}` 由凭据填入） |
| 2 | 工作区根（子模块指针所在） | `project/source/sdk`（源原文）+ `project/source/app_src`（提交 1 抬高了其指针，布局必然产物） | 同上 |

> **禁止 `git add .` 夹带**（源注释原文）：只 add 上表列出的逐文件路径；`_build/` 等未跟踪产物不入库。

**③ 推送 + 分级回滚**（源 Step 5 末与「错误处理」表）：

各自 `git push origin HEAD`——**先 `project/source/app_src` 再工作区根**（倒序会让根仓指针悬空）。

| 失败点 | 回滚动作（源） | 结果 |
|---|---|---|
| 宏回读校验失败 | 还原旧 `CHIP_VERSION` | 停步（rc=2，未提交） |
| 提交 1（main_repo）commit 失败 | **还原 `chip_version.h` 宏** | 停步（rc=1，未提交） |
| 提交 2（根仓）commit 失败 | 回退提交 1 的 commit + 还原宏 | 停步（rc=1，回到同步前状态、未推送） |
| 提交 1 push 失败 | `reset --soft HEAD~1`（**保留源码改动**） | 停步（rc=1），提示检查网络后手动 push |
| 提交 2 push 失败 | `reset --soft HEAD~1`（保留指针改动） | 停步（rc=1）；**提交 1 已推送不回滚** |

绝不 force push、不改写远端历史。**幂等**：宏已是目标值且两仓无 staged 变更 → 不写、不提交、不推送，rc=0（重入续跑安全）。

**④ 凭据**（`project/traceability/invocations/swe-sdk-release/main-sync.json`，供 state-writeback 取数）：

```json
{"platform": "<name>", "tag": "bsp/<platform>/v<A.BC>", "bsp_version": "<A.BC>",
 "macro_from": "<旧 CHIP_VERSION>", "macro_to": "<A.BC>",
 "app_commit": "<main_repo HEAD sha>", "root_commit": "<工作区根 HEAD sha>",
 "app_pushed": true, "root_pushed": true, "branch": "<main_repo 分支>", "idempotent_noop": false}
```

**post（后置门控）** —— 本步完成后确认**产出物**落盘；缺任 → 停步重做，不得自报完成：

```bash
for p in project/traceability/invocations/swe-sdk-release/main-sync.json; do
  [ -e "$p" ] || { echo "post: 产物缺失 $p"; exit 1; }
done
echo "post: 产物就绪（1 项）"
```

**step 快照（全局回溯点）** —— post 通过后把**本步产物**单独提交并打快照 tag（幂等/非仓不停步；回溯用法见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/snapshot-git-checkpoint.py --trace-root project/traceability --stage swe-sdk-release \
  --node macro-sync --outputs "project/traceability/invocations/swe-sdk-release/main-sync.json" --repo "" \
  --tag True --tag-prefix "yxspec"
```

**失败埋点（on-failure 协议）** —— 本步**任何失败先记 fault 再停步**（不记就停 = 丢现场；severity/字段纪律与可选参数见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/fault-capture.py record --trace-root project/traceability --stage swe-sdk-release \
  --node macro-sync --phase <gate|execute|post|dispatch|other> \
  --category <gate_missing_input|exec_error|post_missing_output|contract_mismatch|env_dep|prose_ambiguity|other> \
  --rc <失败命令退出码，机械抄> --repro "<可重放的失败命令行，机械抄>" \
  --evidence "<错误输出头几行/缺失路径，机械抄>"
```

> 本步收尾（台账/快照/埋点）按总纲「## 步协议」执行，收尾命令在同一轮响应中一并提交；未按协议收尾 = 本步未完成。
