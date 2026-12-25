
> **本步原则**：打包缺固件（_build 无 *_release.zip → rc=1）或缺报告（rc=2）→ 停步，不产空包；打包失败不回滚 git（发布已成立）。state 写失败仅警告不回滚（reconcile 可再收敛）。摘要向用户复述 from→to/tag/产物清单——展示跟着产生它信息的步走，不立摘要步。

## 会话台账（Step级）

**step 指标台账** —— post 通过后**必须**追加一行（append-only；停步也照记；字段纪律与可选参数见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/ledger-step.py --trace-root project/traceability --stage swe-release --node pack-state \
  --action "<策略标识，<capability>/<impl>>" \
  --in <输入规模> --out <产出规模> --skipped <跳过数> --retry <重试数> --error <失败数> \
  --summary "<一句话 + 关键计数>"
```

**gate（前置门控）** —— 本步开始前确认**所需输入**就绪；缺任 → 停步，不得自报完成：

```bash
for p in project/traceability/invocations/swe-release/build.json project/traceability/invocations/swe-release/publish.json project/build; do
  [ -e "$p" ] || { echo "gate: 输入缺失 $p"; exit 1; }
done
echo "gate: 输入就绪（3 项）"
```

**策略：pack-history（交付打包 → state 账本 → 摘要）** —— ③④ 失败不掩盖前几步成果，state 写失败仅警告。

**① 打包**（源 phase-11。rc 语义：`_build/` 无 `*_release.zip` → **rc=1** 停步「先完成构建」；report 缺失 → **rc=2** 停步）：

```bash
python3 project/traceability/mounts/scripts/release_pack.py \
  --version "<FULL_VERSION：project/traceability/invocations/swe-release/build.json 的 full_version>" \
  --report "project/build/<FULL_VERSION>_<YYYYMMDD>/release-report.md"
```

产出 `project/build` 路径（`project/build/<stage_dir>/<FULL>_<date>.zip`，与 report 同父目录；脚本默认从 report 路径推导 out 目录），内含 release-report.md / firmware/ / specs/ / tests/reports|static。打包属本地动作，失败**不回滚 git**（前步发布已成立，缺包重跑本步即可）。

**② state 账本**（源 phase-12。写失败仅警告不终止——账本可由 reconcile 再收敛）：

```bash
YXSPEC_PROJECT_ROOT=. python3 project/traceability/mounts/scripts/version_state.py reconcile
YXSPEC_PROJECT_ROOT=. python3 project/traceability/mounts/scripts/version_state.py state-append-history \
  --event <seq_bump|upgrade_bump：取 project/traceability/invocations/swe-release/bump.json 的 kind> \
  --field tag="\"<APP_VERSION_NEW>\"" \
  --field commit="\"<project/traceability/invocations/swe-release/publish.json 的 commit>\"" \
  --field stage="\"<stage>\"" --field seq=<seq> \
  --field gates="{\"ut\":\"<verdict>\",\"it\":\"<verdict>\",\"static\":<bool>}" \
  --field bsp_tag="\"<当前 bsp_tag>\""
```

`ut/it/static` 三个结论与 `bsp_tag` 取 `project/traceability/invocations/swe-release/changelog-facts.json`（上游一次算完的事实，不重算）。

**③ 摘要**（源 phase-13。展示跟着产生它信息的步走，不立摘要步）——按源固定结构向用户复述：

```text
应用发布完成：
  from: <bump_record.from>
  to:   <bump_record.to>
  tag:  <APP_VERSION_NEW>  (pushed / 本地 --no-push)
  分支: <bump_record.branch>
  产物:
    - project/build/<stage_dir>/<FULL>_<date>/release-report.md
    - project/build/<stage_dir>/<FULL>_<date>.zip
    - project/source/app_src/_build/<FULL_VERSION>.zip
  changelog: project/source/app_src/changelog.md (+N 行)
  state:     project/releases/version-state.json (event: <event>)
```

> 幂等：zip 已存在（同版本同日期）→ 打包自跳；history **append-only**，重跑多一行属重跑信号，可接受。

**post（后置门控）** —— 本步完成后确认**产出物**落盘；缺任 → 停步重做，不得自报完成：

```bash
for p in project/build; do
  [ -e "$p" ] || { echo "post: 产物缺失 $p"; exit 1; }
done
echo "post: 产物就绪（1 项）"
```

**step 快照（全局回溯点）** —— post 通过后把**本步产物**单独提交并打快照 tag（幂等/非仓不停步；回溯用法见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/snapshot-git-checkpoint.py --trace-root project/traceability --stage swe-release \
  --node pack-state --outputs "project/build" --repo "" \
  --tag True --tag-prefix "yxspec"
```

**失败埋点（on-failure 协议）** —— 本步**任何失败先记 fault 再停步**（不记就停 = 丢现场；severity/字段纪律与可选参数见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/fault-capture.py record --trace-root project/traceability --stage swe-release \
  --node pack-state --phase <gate|execute|post|dispatch|other> \
  --category <gate_missing_input|exec_error|post_missing_output|contract_mismatch|env_dep|prose_ambiguity|other> \
  --rc <失败命令退出码，机械抄> --repro "<可重放的失败命令行，机械抄>" \
  --evidence "<错误输出头几行/缺失路径，机械抄>"
```

> 本步收尾（台账/快照/埋点）按总纲「## 步协议」执行，收尾命令在同一轮响应中一并提交；未按协议收尾 = 本步未完成。
