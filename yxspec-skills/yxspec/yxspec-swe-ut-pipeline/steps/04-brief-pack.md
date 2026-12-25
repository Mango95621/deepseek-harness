
> **本步原则**：Briefing Pack 是远端 Worker 的唯一事实源——协调器是事实组装者不是设计者：§1/§1.1 必须来自队列模块行与 dep json 的 source scope（scope_check 不过禁止创建 issue：missing_sources/extra_sources 原样上报）；§2 必须来自 include 分类；§3 系列必须 1:1 抄写 dep json 与场景矩阵，不改名不简化不用『参见/略/同上』；§3.5 拆分判定按指标硬门槛执行（阈值进 config）；§4 只留规则入口不维护 CMake/trace schema 副本（CMake 注册模板权威在 remote-dispatch 策略 references/rules/cmake-fragment.md，trace.yml schema 权威在 worker role prompt Phase 4）。模板填充前 scope_check（expected = SW-ARCH 声明或 fallback 探测集合）未 PASS 即停步。远端 Worker 拿不到本机文件，故 brief 必须自足：任何『见 SW-ARCH §x』式指针都必须已把内容抄进本体。

## 会话台账（Step级）

**step 指标台账** —— post 通过后**必须**追加一行（append-only；停步也照记；字段纪律与可选参数见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/ledger-step.py --trace-root project/traceability --stage swe-ut-pipeline --node brief-pack \
  --action "<策略标识，<capability>/<impl>>" \
  --in <输入规模> --out <产出规模> --skipped <跳过数> --retry <重试数> --error <失败数> \
  --summary "<一句话 + 关键计数>"
```

**gate（前置门控）** —— 本步开始前确认**所需输入**就绪；缺任 → 停步，不得自报完成：

```bash
for p in project/tasks project/inputs/extracted/swe-ut project/inputs/extracted/swe-ut; do
  [ -e "$p" ] || { echo "gate: 输入缺失 $p"; exit 1; }
done
echo "gate: 输入就绪（3 项）"
```

**策略：brief-assemble（Briefing Pack 组装 + scope_check 裁决）** —— ① 备料 → ② 按 `project/traceability/mounts/templates/sw-ut-brief.md.tpl` 逐模块填充 → ③ §3.5 拆分判定 → ④ scope_check 与完整性裁决。产出 `project/inputs/extracted/swe-ut/sw-ut-brief-mod-{nnn}.md`（旧源 Step 2 明文产物名逐字）。

> **自足性硬要求（远端执行面的额外约束）**：远端 Worker 的工作区里**没有**本仓的 SW-ARCH / SW-IF / dep json / 场景矩阵文件——它只有一个 issue 描述。故本步产出的 brief 是 Worker 的唯一事实源：凡 Worker 需要的事实都必须已抄进 brief 本体，**禁止留「见 SW-ARCH §x」「同 dep json」式指针**（§4 的 CMake/trace 权威指针是唯一例外，那两处权威随 issue prompt 与片段规则一并注入）。

**① 备料**——队列 done 模块跳过；每模块确认 dep json 与 mod-{nnn}-scenarios.md 在位且各自步 rc=0（缺失 → `--goto dep-analysis` / `--goto scenario-derive` 补做，不组装）。

**② 模板填充**（事实来源唯一，禁止改写；计数抄 dep json / 场景矩阵 `--json` stats）：

| 章节 | 填充来源 | 纪律 |
|---|---|---|
| §1 / §1.1 | 队列模块行（module_id/module_name/baseline_action/effective_test_scope/api_list）+ dep json（source_files_impl/excluded_source_files/fallback_note） | §1.1 scope_check 先算后填：expected = SW-ARCH 声明集合（未声明 = fallback 探测集合）；actual ∪ excluded ≠ expected → **禁止创建 issue**，missing_sources/extra_sources 原样上报停步 |
| §2 | dep json mock_headers/direct_headers/other_headers | 1:1 抄写含完整路径 |
| §3.1 可测入口 | dep json entries 四类 + 场景矩阵「必须场景摘要」 | 每行带原型/来源/可达路径/参数特征/追溯；SW-IF 与源码不一致记 interface_gap；未声明非 static 记 undocumented_public_candidate |
| §3.2 场景矩阵 | mod-{nnn}-scenarios.md 全表 | 1:1 抄写，scenario_id/键/类型/触发/Mock 行为/预期/N-A 理由零改写 |
| §3.3 覆盖义务 | dep json coverage_obligations（COV-MOD{NNN}-NNN 编号）+ §3.3.1 生成规则 | 义务逐条带 required_paths/suggested_scenarios/na_reason；骨架 file_level_na 条目替换为真实函数级义务后方可组装 |
| §3.4 首轮覆盖增强提示 | dep json first_pass_coverage_hints（FPH-MOD{NNN}-NNN 编号）+ §3.4.1 处理规则 | priority=high 条目必须带明确 worker_requirement |
| §3.5 拆分判定 | dep json 计数 × ③ 阈值表 | 判定结论/布局/约束三小节按模板逐字带上 |
| §4 框架规则入口 | 仅留 Mock API 规则 + 拆分规则 + 命名规范 + CMake/trace 权威指针 | CMake 注册模板权威在 remote-dispatch 策略 cell；trace.yml schema 权威在 worker role prompt Phase 4——**本 brief 不维护副本** |

**③ §3.5 拆分判定**（阈值全在本 cell config）——硬门槛任一命中 → `split_required=true`（scenario > 80 / entry > 35 / callback ≥ 10 / est_lines > 1800，est_lines = 场景数 × 36）；未命中硬门槛但中等门槛命中 ≥ 2 项 → `split_required=true`；仅 1 项中等门槛 → `split_recommended=true` 不强制；source_files_impl ≥ 4 且不同功能簇只计 factor 不单独触发；保持单文件必须写 single_file_reason。

**④ 完整性裁决**（每份生成后逐份跑；rc≠0 按 issues 修正重写，不得带病创建 issue）：

```bash
python3 project/traceability/mounts/scripts/brief_check.py --brief-dir project/inputs/extracted/swe-ut --queue project/tasks \
  --dep-dir project/inputs/extracted/swe-ut --prefix sw-ut-brief-mod \
  --template project/traceability/mounts/templates/sw-ut-brief.md.tpl --json
```

裁决四项（`--json` stats：`briefs_total / scope_pass / scenario_rows / obligation_rows / hint_rows`）：① scope_check PASS（§1.1 表格判定列 = PASS）；② 必备章节齐（§1/§1.1/§2/§3.1~§3.5/§4）；③ §3.2 行数 = 场景矩阵行数、§3.3 行数 = obligations 数、§3.4 行数 = hints 数（1:1 抄写计数）；④ §1 source_files_impl 与 dep json 逐字一致。计数抄进步指标台账；finding-recover 步的反检同源消费。

> 幂等：brief 已存在且 check rc=0 → 跳过重写；dep/场景/队列行变更（基线漂移）→ 删对应 brief 重跑。体量：brief 无硬上限（§3.2/§3.3 表占大头是必要的——事实越完整远端 Worker 越不臆造）。

**post（后置门控）** —— 本步完成后确认**产出物**落盘；缺任 → 停步重做，不得自报完成：

```bash
for p in project/inputs/extracted/swe-ut; do
  [ -e "$p" ] || { echo "post: 产物缺失 $p"; exit 1; }
done
echo "post: 产物就绪（1 项）"
```

**step 快照（全局回溯点）** —— post 通过后把**本步产物**单独提交并打快照 tag（幂等/非仓不停步；回溯用法见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/snapshot-git-checkpoint.py --trace-root project/traceability --stage swe-ut-pipeline \
  --node brief-pack --outputs "project/inputs/extracted/swe-ut" --repo "" \
  --tag True --tag-prefix "yxspec"
```

**失败埋点（on-failure 协议）** —— 本步**任何失败先记 fault 再停步**（不记就停 = 丢现场；severity/字段纪律与可选参数见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/fault-capture.py record --trace-root project/traceability --stage swe-ut-pipeline \
  --node brief-pack --phase <gate|execute|post|dispatch|other> \
  --category <gate_missing_input|exec_error|post_missing_output|contract_mismatch|env_dep|prose_ambiguity|other> \
  --rc <失败命令退出码，机械抄> --repro "<可重放的失败命令行，机械抄>" \
  --evidence "<错误输出头几行/缺失路径，机械抄>"
```

> 本步收尾（台账/快照/埋点）按总纲「## 步协议」执行，收尾命令在同一轮响应中一并提交；未按协议收尾 = 本步未完成。
