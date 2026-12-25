
> **本步原则**：提交范围纪律：git add 只碰 logs/<RUN_ID>/ 与 defect-reports/ 两条路径，不对仓库根做无路径 add；submodule 语义逐字保留——logs/ 在 auto_test 子模块 .gitignore 内，主仓只会提交 defect-reports/ 与 submodule 指针；提交消息数字一律从 run.json 机械抄（禁止手编计数）。--no-commit 跳过是设计内幂等分支（只记台账非失败）。不级联调用下一阶段（设计约束 6 逐字）：完成后不自动跑 sqt-defect-feedback，仅在汇总建议下一步（检查 defect-summary / 进入缺陷反馈闭环 / 用 --retest-tc 原子回归 / released 版过时则 live 重测通过后打新 tag 冻新快照）。汇总块是零落盘输出（收尾段），无产物不满足立步资格。

## 会话台账（Step级）

**step 指标台账** —— post 通过后**必须**追加一行（append-only；停步也照记；字段纪律与可选参数见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/ledger-step.py --trace-root project/traceability --stage sqt-auto-test --node commit-run \
  --action "<策略标识，<capability>/<impl>>" \
  --in <输入规模> --out <产出规模> --skipped <跳过数> --retry <重试数> --error <失败数> \
  --summary "<一句话 + 关键计数>"
```

**gate（前置门控）** —— 本步开始前确认**所需输入**就绪；缺任 → 停步，不得自报完成：

```bash
for p in project/inputs/extracted/sqt-auto-test/run-status.json project/inputs/extracted/sqt-auto-test/defect-status.json; do
  [ -e "$p" ] || { echo "gate: 输入缺失 $p"; exit 1; }
done
echo "gate: 输入就绪（2 项）"
```

**策略：scope-commit（范围提交 + 汇总收尾）** —— 提交是机械半（runner 裁决范围与消息），汇总块是零落盘输出（主 agent 复述 `--json` stats）。幂等：提交哈希已在 `project/inputs/extracted/sqt-auto-test/commit-status.json` 且 run_id 未变时本步自跳；产物无变更时 `git commit` 非零兜底为提示非失败。

**⇨ scope 自跳**：读 `project/inputs/extracted/sqt-auto-test/run-scope.json` 的 `modes_active`；未含 `commit-run`（parallel/soak 模式——各自步内收口）→ 本步自跳（零产物零写入，直接 `--next`）。

**① skip 判定**：

```bash
python3 project/traceability/mounts/scripts/commit.py --phase check \
  --run-status project/inputs/extracted/sqt-auto-test/run-status.json --defect-status project/inputs/extracted/sqt-auto-test/defect-status.json \
  --add-paths "project/tests/auto_test/logs/<RUN_ID>/,project/tests/defect-reports/" --msg-all-pass "Added: <选择器> 自动化测试 全部通过 (<TOTAL>/<TOTAL>) (<RUN_ID>)" \
  --msg-with-fail "Added: <选择器> 自动化测试 <PASS>/<TOTAL> + <FAIL> 缺陷报告 (<RUN_ID>)" \
  --no-commit "<本轮 --arg no_commit 值，未给传空>" --cwd . \
  --out project/inputs/extracted/sqt-auto-test/commit-status.json --json
```

`--no-commit` 给定 → `skip=1`：跳过 ②，只记台账（设计内幂等分支，非失败）。

> **`project/tests/defect-reports` 是声明式 io 引用（`check: false`）**：该批次目录由**下游命令 `/yxspec-defect-report`** 产出，本步**不判它存在**——首次运行 / 清场后目录缺失属常态，不停步（`git add` 该路径无变更亦已按 `add_note` 容忍）；汇总块的「缺陷报告」行照实显示 `defect-status.json` 记录的期望/实际批次。

**② 范围提交**（skip=0；`--phase commit` 同参调用）：`git add --` 两条路径（`project/tests/auto_test/logs/<RUN_ID>/,project/tests/defect-reports/`，`<RUN_ID>` 占位由 runner 用 `project/inputs/extracted/sqt-auto-test/run-status.json` 的 run_id 展开）→ `git commit -m` 按旧文两式拼消息：全 PASS → `Added: <选择器> 自动化测试 全部通过 (<TOTAL>/<TOTAL>) (<RUN_ID>)`；有 FAIL → `Added: <选择器> 自动化测试 <PASS>/<TOTAL> + <FAIL> 缺陷报告 (<RUN_ID>)`；数字一律机械抄 run.json（**禁止手编计数**）；指定 device profile 时标题尾缀 ` (<profile>)`。**submodule 语义逐字保留**：`auto_test/` 是 submodule 且其 `logs/` 在子模块 `.gitignore` 内——主仓实际只提交 `defect-reports/` 与 submodule 指针（`git add` 对 logs 路径返回无变更属常态，登记 `add_note` 继续）。

**③ 汇总块输出**（旧 Step 4 收编为收尾段，零落盘；`--phase summary` 核对三留痕齐备后）向用户复述模板块：

```text
 =================================================================
 yxspec:sqt-auto-test 完成
 =================================================================
  跑测模式       : <selector：released:<tag> / live:<tag> / retest:<TC>>
  device / imei  : <device profile / TEST_IMEI>
  run_id         : <RUN_ID>
  通过/失败/跳过 : <PASS> / <FAIL> / <SKIP>
  测试日志       : logs/<RUN_ID>/（子模块内）
  缺陷报告       : project/tests/defect-reports/<imei>_<ts>/   (failed>0 时)
  本次 DEF       : <def-*/report.md 清单>
  提交           : <commit 哈希 / skip 说明>
  ⚠ 告警（若有）: device_asr.log 缺失（详见 run-behave 收尾）
建议下一步:
  - 检查 defect-summary-*.md
  - 进入缺陷反馈闭环: /yxspec:sqt-defect-feedback
  - 修复后原子回归（仅跑受影响 TC）: 本命令 --retest-tc=<DEF 的 TC-ID> --device=<profile>
  - 若 released 版整体过时：live 重测通过 → 打新 git tag → 冻新快照（freeze 归 sqt-script-gen）
 =================================================================
```

**④ 级联红线（设计约束 6 逐字）**：完成后**不**自动跑 sqt-defect-feedback——仅在上表「建议下一步」给出建议；流程路由由人工裁决。

**⑤ 台账**：skip/提交哈希/计数/告警抄进 step 指标台账；`--summary` 一句话结论后 `--next`（进入 fix-flash-retest——默认自跳）。

**post（后置门控）** —— 本步完成后确认**产出物**落盘；缺任 → 停步重做，不得自报完成：

```bash
for p in project/inputs/extracted/sqt-auto-test/commit-status.json; do
  [ -e "$p" ] || { echo "post: 产物缺失 $p"; exit 1; }
done
echo "post: 产物就绪（1 项）"
```

**step 快照（全局回溯点）** —— post 通过后把**本步产物**单独提交并打快照 tag（幂等/非仓不停步；回溯用法见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/snapshot-git-checkpoint.py --trace-root project/traceability --stage sqt-auto-test \
  --node commit-run --outputs "project/inputs/extracted/sqt-auto-test/commit-status.json" --repo "" \
  --tag True --tag-prefix "yxspec"
```

**失败埋点（on-failure 协议）** —— 本步**任何失败先记 fault 再停步**（不记就停 = 丢现场；severity/字段纪律与可选参数见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/fault-capture.py record --trace-root project/traceability --stage sqt-auto-test \
  --node commit-run --phase <gate|execute|post|dispatch|other> \
  --category <gate_missing_input|exec_error|post_missing_output|contract_mismatch|env_dep|prose_ambiguity|other> \
  --rc <失败命令退出码，机械抄> --repro "<可重放的失败命令行，机械抄>" \
  --evidence "<错误输出头几行/缺失路径，机械抄>"
```

> 本步收尾（台账/快照/埋点）按总纲「## 步协议」执行，收尾命令在同一轮响应中一并提交；未按协议收尾 = 本步未完成。
