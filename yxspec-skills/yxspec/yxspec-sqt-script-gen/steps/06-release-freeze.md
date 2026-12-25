
> **本步原则**：tag 由用户打、本命令只消费（Gate 5 已验证存在）——禁止代打 tag、禁止 --force 覆盖同名快照（ASPICE 可追溯：旧快照永不改动）。steps 必须整包冻结（behave 全局注册表强耦合无法按域抽取），feature 只冻结指定的（默认仅 IF）；快照物理隔离于 sync_tc 写入范围（不碰同步管线）；本步永远挂链尾，mode 非 release-freeze 时自跳。冻结/审计全部走业务 tools 脚本，禁止替代实现。

## 会话台账（Step级）

**step 指标台账** —— post 通过后**必须**追加一行（append-only；停步也照记；字段纪律与可选参数见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/ledger-step.py --trace-root project/traceability --stage sqt-script-gen --node release-freeze \
  --action "<策略标识，<capability>/<impl>>" \
  --in <输入规模> --out <产出规模> --skipped <跳过数> --retry <重试数> --error <失败数> \
  --summary "<一句话 + 关键计数>"
```

**gate（前置门控）** —— 本步开始前确认**所需输入**就绪；缺任 → 停步，不得自报完成：

```bash
for p in project/tests/auto_test; do
  [ -e "$p" ] || { echo "gate: 输入缺失 $p"; exit 1; }
done
echo "gate: 输入就绪（1 项）"
```

**策略：tag-freeze（发布冻结回归集）** —— 解决的问题：feature 由 sync_tc 从 SQT-TC **全量重建**，源文档一漂移、已测通过的用例文本就被覆盖 → 回归莫名挂。release-freeze 把"已测通过并打了 git tag"的 feature 连同**整包 steps** 冻结到物理隔离的 `project/tests/auto_test/released/<tag>/`，回归永远跑冻结版。冻结源 = tag 指向的 commit，**不是工作区**（tag = "该版本已测完"的凭证，Gate 5 已验存在；先 commit + 打 tag 再冻结）。

**⇨ scope 自跳**：读 `project/inputs/extracted/sqt-script-gen/gate-status.json` 的 `modes_active`；未含 `release-freeze` → 本步自跳（零产物零写入，直接 `--next`；本步永远挂链尾，`--mode=all` 时恒自跳）。

**① 漂移审计**（推荐段，判断是否值得重冻；rc≠0 停步）：

```bash
python3 project/traceability/mounts/scripts/freeze_run.py --phase drift \
  --auto-test-root project/tests/auto_test --drift-module tools.check_released_drift \
  --drift-args="--all" --timeout 600 \
  --out project/inputs/extracted/sqt-script-gen/release_freeze_status.json --json
```

产出 `_temp/released_drift_<tag>.md`（子模块内）：FROZEN-DRIFT 多 = 源已大改，值得冻新版。

**② 冻结**（rc≠0 停步）：

```bash
python3 project/traceability/mounts/scripts/freeze_run.py --phase freeze \
  --auto-test-root project/tests/auto_test --freeze-module tools.freeze_release \
  --tag <tag，取自 gate_status.run_parameters> \
  --feature "<--feature 透传，逗号分隔；缺省用业务脚本默认 if/fc_if_integration.feature>" \
  --from-run "<--from-run 透传（可选，附绿色 run 证据）>" \
  --timeout 600 --out project/inputs/extracted/sqt-script-gen/release_freeze_status.json --json
```

业务脚本内部完成：拷贝指定 feature（默认只冻 `if/fc_if_integration.feature`）+ **整包 `features/steps/*.py`**（steps 强耦合 behave 全局注册表，无法按域抽取）到 `project/tests/auto_test/released/<tag>/`、写 `MANIFEST.yaml`（sha256 + frozen_hash 证据链）、auto_test 子模块内自动提交。**禁止 `--force` 覆盖同名快照**（解冻 = 重打新 tag 再冻新快照，旧快照永不改动）。

**③ 冻结版自包含自检**（[E1] 硬门，rc≠0 停步——冻结版不可回归 = 冻结失败）：

```bash
python3 project/traceability/mounts/scripts/freeze_run.py --phase dryrun \
  --released-dir project/tests/auto_test/released --tag <tag> \
  --behave-cmd "behave" --timeout 600 \
  --out project/inputs/extracted/sqt-script-gen/release_freeze_status.json --json
```

run.py 在 `project/tests/auto_test/released/<tag>/` 内跑 `behave --dry-run`，期望 undefined 计数 = 0。

**④ 可选冻结版回归**（需设备在线，主 agent 判定；用户未要求 → 跳过）：`(cd project/tests/auto_test/released/<tag> && ./run_test.sh --released=<tag> --device=<profile>)`。

**关键约定**：不碰 sync_tc（快照物理隔离于同步管线写入范围）；下游消费 = sqt-auto-test 不传选择器时默认跑最新发布快照。

**⑤ 台账**：漂移计数 / 冻结 feature 数 / steps 包文件数 / MANIFEST 完整性 / dry-run undefined 计数抄进 step 指标台账；提交已由业务脚本在子模块内完成（哈希登记留痕），**不 bump 主仓指针**；完成后 `--next`。

**post（后置门控）** —— 本步完成后确认**产出物**落盘；缺任 → 停步重做，不得自报完成：

```bash
for p in project/inputs/extracted/sqt-script-gen/release_freeze_status.json; do
  [ -e "$p" ] || { echo "post: 产物缺失 $p"; exit 1; }
done
echo "post: 产物就绪（1 项）"
```

**step 快照（全局回溯点）** —— post 通过后把**本步产物**单独提交并打快照 tag（幂等/非仓不停步；回溯用法见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/snapshot-git-checkpoint.py --trace-root project/traceability --stage sqt-script-gen \
  --node release-freeze --outputs "project/inputs/extracted/sqt-script-gen/release_freeze_status.json" --repo "" \
  --tag True --tag-prefix "yxspec"
```

**失败埋点（on-failure 协议）** —— 本步**任何失败先记 fault 再停步**（不记就停 = 丢现场；severity/字段纪律与可选参数见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/fault-capture.py record --trace-root project/traceability --stage sqt-script-gen \
  --node release-freeze --phase <gate|execute|post|dispatch|other> \
  --category <gate_missing_input|exec_error|post_missing_output|contract_mismatch|env_dep|prose_ambiguity|other> \
  --rc <失败命令退出码，机械抄> --repro "<可重放的失败命令行，机械抄>" \
  --evidence "<错误输出头几行/缺失路径，机械抄>"
```

> 本步收尾（台账/快照/埋点）按总纲「## 步协议」执行，收尾命令在同一轮响应中一并提交；未按协议收尾 = 本步未完成。
