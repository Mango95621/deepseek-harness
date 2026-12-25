
> **本步原则**：路径与检查单只从矩阵表取不手拼；检查单逐条遍历不得跳过；AL 层模块自动排除且被指定时报「无需审查」停步；审查独立性——被审规格文件只读，本步零写入（解析既有报告除外）；每轮只审一个模块（累加语义）。

## 会话台账（Step级）

**step 指标台账** —— post 通过后**必须**追加一行（append-only；停步也照记；字段纪律与可选参数见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/ledger-step.py --trace-root project/traceability --stage review --node artifact-load \
  --action "<策略标识，<capability>/<impl>>" \
  --in <输入规模> --out <产出规模> --skipped <跳过数> --retry <重试数> --error <失败数> \
  --summary "<一句话 + 关键计数>"
```

**gate（前置门控）** —— 本步开始前确认**所需输入**就绪；缺任 → 停步，不得自报完成：

```bash
for p in project/config/yxspec.json; do
  [ -e "$p" ] || { echo "gate: 输入缺失 $p"; exit 1; }
done
echo "gate: 输入就绪（1 项）"
```

**策略：locate（产物定位 + 检查单加载 + 模块发现）** —— 产物路径与检查单名只从矩阵表 `project/traceability/mounts/assets/stage-router-matrix/stage_matrix.json`（stage-router 已回显的 `stats`）取，不手拼：

1. **定位被审产物（非模块化 stage）**：glob `target_glob` + `target_glob_fallback`（双轨分目录，如 `sw-arch/<track>/sw-arch-<spec>-<track>.md`），**加载全部命中为审查对象**（双轨 = mcu + mpu 两份；单份 = 一份；全部产出物均须被审，防 mtime 取一份致另一轨漏审）；为空 → stage-router 应已拦截，再空即停步上报。模块化 stage 跳过本项（审查对象由模块选择给出）。
2. **加载检查单**：Read `project/traceability/mounts/assets/stage-router-matrix/stage_matrix.json` 中该 stage 的 `checklist` 文件（stage-router `stats.checklist_path`），**逐条遍历**不得跳过；检查单 `meta.mechanical_gates` 与 `meta.lint_rules` 是机械门禁/规则参数唯一权威（item-review 步消费）。
3. **模块化 stage 的模块发现与 AL 层过滤（D0，per_module=true 时）**：
   - 读 SW-ARCH（`project/specs/sw-arch/sw-arch-*.md` 最新版 + `project/inputs/extracted/swe-arch/sw-arch-modules.json`）提取全部模块（MOD ID / 模块名 / 架构层级）；
   - **过滤 AL 层**（Abstraction Layer 模块自动排除，不参与审查）；
   - 扫本 stage `target_glob` 得已生成模块产物清单（swe_coding_plan / swe_coding 经 `project/tasks/coding-plan/coding-plan-index.md` 的 `modules[].plan_file` 读取，禁 glob 顶层目录猜批次）；
   - 扫既有报告 `report_dir/report_stem-*.md` 提取已审模块列表。
4. **模块选择（D1）**：指定 `[module]` → 校验在非 AL 列表、产物存在（AL 层 → 报「AL 层模块无需审查」停步；已审 → 提示可重审并覆盖该模块结果）；未指定 → 列全部待审模块（已排 AL 与已审）供用户编号/名称选择，每轮只审 `1` 个（累加语义，防上下文超限）。
4. **模块进度回显（旧 Step D4）**：选定模块后向用户复述一行进度——
   `模块 {MOD_ID} {module_name} 审查完成（stage={mod_stage}）。结果：{PASS} pass / {DEV} deviation / {NA} na`，
   并列出**已审 / 待审 / AL 排除**三份清单与报告路径（报告路径 = 矩阵表 `stats.report_dir` + `stats.report_stem`）。
   本步只回显，不写报告（累加写归 item-review 的 `review` 槽）；未指定模块时列出待审模块即同一展示动作的两半。
5. **只读承诺**：被审规格文件一律只读；本步允许的写操作仅限既有 REVIEW 报告的解析与下一步产物准备。

```bash
# 产物定位（非模块化 stage；变量来自 stage-router stats：target_glob / target_glob_fallback 的命中清单，由编排器注入，空格分隔）
# 双轨：主 glob + fallback 全部命中（mcu/mpu 两份）；单份：主 glob 命中
: "${TARGET_GLOB_HITS:?编排器注入 target_glob 命中清单（空格分隔）}"
ls -1 $TARGET_GLOB_HITS ${TARGET_GLOB_FALLBACK_HITS:-} 2>/dev/null
```

**失败埋点（on-failure 协议）** —— 本步**任何失败先记 fault 再停步**（不记就停 = 丢现场；severity/字段纪律与可选参数见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/fault-capture.py record --trace-root project/traceability --stage review \
  --node artifact-load --phase <gate|execute|post|dispatch|other> \
  --category <gate_missing_input|exec_error|post_missing_output|contract_mismatch|env_dep|prose_ambiguity|other> \
  --rc <失败命令退出码，机械抄> --repro "<可重放的失败命令行，机械抄>" \
  --evidence "<错误输出头几行/缺失路径，机械抄>"
```

> 本步收尾（台账/快照/埋点）按总纲「## 步协议」执行，收尾命令在同一轮响应中一并提交；未按协议收尾 = 本步未完成。
