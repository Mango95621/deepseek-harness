
> **本步原则**：收口以账本为准：reconcile 后 current.* 与宏一致；history 追加 **append-only**（重跑多一行是重跑信号，可接受）。`gates.bsp_synced=true` 是本命令对下游发布线的**唯一交付**——该 gate 的置位方只在本命令，任何其它命令不得跳过或代写；两个消费方的 gate 口径单源不在本命令，见 `/yxspec-swe-release`（bump-macro 策略）与 `/yxspec-swe-release-promote`（promote-macro 策略）各自正文。写失败不回滚已推送的 tag/commit（账本可由 reconcile 再收敛），但必须如实上报、不得合成成功。摘要属展示，跟着产生它信息的步走（不立摘要步）；正文**零路由话语**——「做完去哪」由 command-flow.yaml 出边 + advise 承载。

## 会话台账（Step级）

**step 指标台账** —— post 通过后**必须**追加一行（append-only；停步也照记；字段纪律与可选参数见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/ledger-step.py --trace-root project/traceability --stage swe-sdk-release --node state-writeback \
  --action "<策略标识，<capability>/<impl>>" \
  --in <输入规模> --out <产出规模> --skipped <跳过数> --retry <重试数> --error <失败数> \
  --summary "<一句话 + 关键计数>"
```

**gate（前置门控）** —— 本步开始前确认**所需输入**就绪；缺任 → 停步，不得自报完成：

```bash
for p in project/source/app_src/config/chip_version.h project/source/sdk project/traceability/invocations/swe-sdk-release/bsp-tag.json project/traceability/invocations/swe-sdk-release/main-sync.json; do
  [ -e "$p" ] || { echo "gate: 输入缺失 $p"; exit 1; }
done
echo "gate: 输入就绪（4 项）"
```

**策略：writeback（版本账本回写 → 回读验证 → 发布摘要）** —— 一条确定性脚本走完；账本写失败**不回滚**已推送的 tag/commit（可由 `reconcile` 再收敛），但必须如实上报、不合成成功。

**① 回写**（源 Step 6：`reconcile` → 手动编辑 `current.sdk` 与 `gates.bsp_synced` → `state-append-history`）：

```bash
python3 project/traceability/mounts/scripts/state-writeback.py --workspace-root . \
  --state project/releases/version-state.json --sdk-submodule project/source/sdk \
  --bsp-tag-record project/traceability/invocations/swe-sdk-release/bsp-tag.json --main-sync-record project/traceability/invocations/swe-sdk-release/main-sync.json \
  --event bsp_sync --json
```

| 序 | 动作（源） | 写入内容 |
|---|---|---|
| 1 | `version_state.py reconcile`（源第一行） | 宏为准刷新 `current.app_ver_str` / `plat_var_version` / `plat_firmware_version` / `parsed` / `git` |
| 2 | 置位（源第三段） | `current.sdk = {platform, bsp_tag, submodule_sha, plat_var_version_from, plat_var_version_to, synced_at}`；`gates.bsp_synced = true` |
| 3 | `version_state.py state-append-history`（源第二行，5 个 field 逐字沿用） | `history += {event: bsp_sync, at, tag, platform, plat_var_version_from, plat_var_version_to, sdk_submodule_sha}` |

> 置位 2 是源「允许直接 Edit `version-state.json`（机器生成 JSON）」的确定性等价物——`version_state.py` 没有置位子命令，
> 故由本 cell 在 `reconcile` 之后读写该 JSON 补齐 `current.sdk` 与 `gates.bsp_synced`；写入格式与 `save_state` 一致（避免无谓 diff）。
> `gates.bsp_synced=true` 是本命令对下游发布线的**唯一交付**，且**唯一置位方**在本步。消费方的 gate 口径
> **不在本命令复述**——两个单源各在各消费命令的 gate 策略正文：`/yxspec-swe-release`（bump-macro 策略）与
> `/yxspec-swe-release-promote`（promote-macro 策略），两处各写一句、互相指认。
> 链：`swe-sdk-release → swe-release → swe-release-promote`（人工触发、人工衔接，不入 command-flow 图）。

**② 回读验证**（`post` 的机械可判版，任一不符 rc=1）：`gates.bsp_synced is true`、`current.sdk.bsp_tag == bsp/<platform>/v<A.BC>`、`current.plat_var_version == <A.BC>`。

**③ 发布摘要**（源 Step 7 固定结构，向用户复述；展示跟着产生它信息的步走，**不立摘要步**）：

```text
BSP 发布完成：
  platform: <platform>
  tag: bsp/<platform>/v<A.BC>  (已 push)
  SDK 子模块 SHA: <sdk_sha>
  主仓 CHIP_VERSION: <old> → <A.BC>
  主仓提交: <app_commit> / 根仓提交: <root_commit>
  state: project/releases/version-state.json（event: bsp_sync）
  gates.bsp_synced = true
```

> 源摘要末尾的「建议下一步：/yxspec-swe-release」属**路由话语** → 已移出本命令正文，由 `commands/command-flow.yaml` 出边 + master 的 advise 槽动态渲染（命令内正文零路由话语）。

**幂等**：`history` 追加 **append-only**（重跑多一行是重跑信号，可接受）；`current.sdk` / `gates` 为覆盖写（同值重跑不产生 diff）。

**post（后置门控）** —— 本步完成后确认**产出物**落盘；缺任 → 停步重做，不得自报完成：

```bash
for p in project/releases/version-state.json; do
  [ -e "$p" ] || { echo "post: 产物缺失 $p"; exit 1; }
done
echo "post: 产物就绪（1 项）"
```

**step 快照（全局回溯点）** —— post 通过后把**本步产物**单独提交并打快照 tag（幂等/非仓不停步；回溯用法见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/snapshot-git-checkpoint.py --trace-root project/traceability --stage swe-sdk-release \
  --node state-writeback --outputs "project/releases/version-state.json" --repo "" \
  --tag True --tag-prefix "yxspec"
```

**失败埋点（on-failure 协议）** —— 本步**任何失败先记 fault 再停步**（不记就停 = 丢现场；severity/字段纪律与可选参数见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/fault-capture.py record --trace-root project/traceability --stage swe-sdk-release \
  --node state-writeback --phase <gate|execute|post|dispatch|other> \
  --category <gate_missing_input|exec_error|post_missing_output|contract_mismatch|env_dep|prose_ambiguity|other> \
  --rc <失败命令退出码，机械抄> --repro "<可重放的失败命令行，机械抄>" \
  --evidence "<错误输出头几行/缺失路径，机械抄>"
```

> 本步收尾（台账/快照/埋点）按总纲「## 步协议」执行，收尾命令在同一轮响应中一并提交；未按协议收尾 = 本步未完成。
