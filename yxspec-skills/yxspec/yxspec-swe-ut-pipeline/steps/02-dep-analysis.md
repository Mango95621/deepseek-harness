
> **本步原则**：源文件清单完整性是红线：SW-ARCH 已声明 impl .c 时必须全部进入 source_files_impl，禁止以『复杂/子模块/后续补充』静默裁剪；确实无法纳入的必须写 excluded_source_files（exclusion_type=N/A|waiver|blocked + reason/impact/followup_action），且仅平台强绑定、不可构造、外设强耦合且有证据时允许。函数清单 SW-IF 与源码不一致时不静默取其一，必须记 interface_gap；未在 SW-IF 声明的非 static 函数记 undocumented_public_candidate，不自动视为合规对外接口。coverage obligations 必须覆盖 source_files_impl 每一个 .c（无一可测函数时写 function=N/A、function_type=file_level_na）；禁止因 .c 被其他 .c 调用或属『子模块』而省略。可确定性判定（源文件回退/include 分类/函数与注册点扫描/义务骨架）由 run.py 裁决，LLM 只补语义判定（可达路径/追溯映射/N-A 理由），不自评通过。本步与远端执行面无关——分析在协调器侧完成，产物随 brief 注入远端 Worker。

## 会话台账（Step级）

**step 指标台账** —— post 通过后**必须**追加一行（append-only；停步也照记；字段纪律与可选参数见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/ledger-step.py --trace-root project/traceability --stage swe-ut-pipeline --node dep-analysis \
  --action "<策略标识，<capability>/<impl>>" \
  --in <输入规模> --out <产出规模> --skipped <跳过数> --retry <重试数> --error <失败数> \
  --summary "<一句话 + 关键计数>"
```

**gate（前置门控）** —— 本步开始前确认**所需输入**就绪；缺任 → 停步，不得自报完成：

```bash
for p in project/tasks project/specs/sw-arch project/specs/sw-arch/sw-if project/source/app_src; do
  [ -e "$p" ] || { echo "gate: 输入缺失 $p"; exit 1; }
done
echo "gate: 输入就绪（4 项）"
```

**策略：dep-scan（每模块依赖分析，六段）** —— ① 源文件清单解析（确定性）→ ② #include 分类（确定性）→ ③ 四类可测入口（机械扫描 + LLM 语义补全）→ ④ 追溯映射（LLM）→ ⑤ coverage obligations（骨架机械 + 语义补全）→ ⑥ 增量识别（确定性骨架 + LLM 判定）。逐模块产出 `project/inputs/extracted/swe-ut/dep-mod-{nnn}.json`。**规则体全部在 `project/traceability/mounts/rules/dep-rules.md`**，本 strategy.md 只写流程与分工。

> 本步即旧源 `skills/coding/swe-ut-pipeline` §4 Step 2 的「分析被测 .c 的 #include 依赖 + 提取函数清单」面（源明文「复用现有 swe-unit-verify Step 3-4 的逻辑」）；源所谓「DDD 函数清单」在本仓口径 = 四类可测入口（SW-DDD 已废弃）。分析全程在协调器侧完成，产物随 brief 注入远端 Worker——远端 Worker 不读 SW-ARCH/SW-IF。

**① 确定性扫描**（队列 done 模块跳过；rc≠0 按 issues 补正，不得带病进下一步）：

```bash
python3 project/traceability/mounts/scripts/dep_scan.py --queue project/tasks \
  --sw-arch-glob "project/specs/sw-arch/**/sw-arch-*.md" --sw-if-glob "project/specs/sw-arch/sw-if/sw-if-*.md" \
  --source-root project/source/app_src --dep-dir project/inputs/extracted/swe-ut \
  --mock-header-pats "ia_*.h,*_if.h" --direct-header-pats "base_type.h,base_module.h,*_msg_def.h,module_id_def.h" \
  --lifecycle-macros "MODULE_CREATE,MODULE_REGISTER" \
  --callback-registrars "msg_bus_register_handler,storage_pp_register_change_cb,timer_install" \
  --callback-registrar-pats "reg*cb,register*callback" --json
```

脚本产物（每模块一份 `dep-mod-{nnn}.json`）：`source_files_impl`（SW-ARCH `source_files` 优先 → `source_hint`/`module_name` 目录 fallback 探测；路径归一化到 `project/source/app_src` 相对；禁止默认只选 `{module_name}.c`）、`excluded_source_files: []`（占位）、`mock_headers/direct_headers/other_headers`、`entries`（四类函数骨架：函数名/原型行号/可见性/注册点/SW-IF 命中）、`swif_funcs`（SW-IF 提取）、`interface_gaps`、`undocumented_public_candidates`、`coverage_obligations` 骨架（逐 .c 一条起底）。

**② LLM 语义补全**（读 `project/traceability/mounts/rules/dep-rules.md` 对应节逐条执行，回填 dep json）：

| 段 | LLM 判定内容 | 规则出处 |
|---|---|---|
| ① 源文件完整性 | SW-ARCH 未声明源文件时确认 fallback 依据；确认 excluded_source_files 三元组（N/A/waiver/blocked + reason/impact/followup_action）——**仅平台强绑定/不可构造/外设强耦合且有证据时允许** | rules §1 |
| ③ 入口语义 | lifecycle/callback 入口确认（注册点 SID/PP ID/timer 名称/触发方式）；static 函数可达路径分析（public/lifecycle/callback 调用链），不可达记 N/A 候选或 dead_code_candidate | rules §3 |
| ④ 追溯映射 | public_api 追溯取 SW-IF；SWR 映射取 SW-ARCH 模块设计/SW-IF/SW-SRS 摘录 + 源码语义校准；无法精确映射标 requirement=TBD 并列 traceability_gap | rules §4 |
| ⑤ 义务补全 | 每 .c 的 obligation 需必覆盖路径（zero/non-zero、success/fail、bitmask、状态转换、外部依赖 fail 路径）；只有注册/胶水逻辑的 .c 也必须记 lifecycle/callback/indirect/N/A obligation | rules §5 |
| ⑥ 增量识别 | changed_api_list（--api 优先，否则比较当前 SW-IF 与 baseline/历史报告）；changed_source_functions（实现函数 + 第一层直接调用 static）；minimal_regression_entries（共享状态/全局/callback 表 → 相关入口 smoke，无法判断时最多加入 init/start 或主 callback）；无法可靠识别 → 回退 full 记 fallback_to_full_reason（同步改队列 effective_test_scope） | rules §6 |

**③ 完整性自检**（逐模块，run.py 复跑 `--module` 校验模式或按 issues 逐条补正后重跑）——`coverage_obligations.source_file` 去重集合 ⊇ `source_files_impl` 每个 .c；`interface_gap` / `undocumented_public_candidate` / `excluded_source_files` 有记录即不得静默清空。计数（source_files_impl 数 / mock_headers 数 / entries 四类计数 / obligations 数）抄进步指标台账。

> 幂等：dep-mod-{nnn}.json 已存在且队列行未变 → 跳过；SW-ARCH/SW-IF 或被测源码变更 → 删对应 dep json 重跑。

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
  --node dep-analysis --outputs "project/inputs/extracted/swe-ut" --repo "" \
  --tag True --tag-prefix "yxspec"
```

**失败埋点（on-failure 协议）** —— 本步**任何失败先记 fault 再停步**（不记就停 = 丢现场；severity/字段纪律与可选参数见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/fault-capture.py record --trace-root project/traceability --stage swe-ut-pipeline \
  --node dep-analysis --phase <gate|execute|post|dispatch|other> \
  --category <gate_missing_input|exec_error|post_missing_output|contract_mismatch|env_dep|prose_ambiguity|other> \
  --rc <失败命令退出码，机械抄> --repro "<可重放的失败命令行，机械抄>" \
  --evidence "<错误输出头几行/缺失路径，机械抄>"
```

> 本步收尾（台账/快照/埋点）按总纲「## 步协议」执行，收尾命令在同一轮响应中一并提交；未按协议收尾 = 本步未完成。
