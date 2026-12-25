
> **本步原则**：数据抽取唯一通道——所有数据必须经 build_def_context.py 产出 def-ctx.json，禁止独立 broad grep run.json / 源码 / 历史报告；本命令不做第二套解析。分类单一权威——可执行权威是 build_def_context.py 的 classify_failure()/classify_responsibility_class()（提示词级摘要见本步策略 cell 的 references/rules/defect-classification.md，冲突以代码为准），AI 不得另行分派责任归属。DEF-ID 由 build_def_context.py 在 fcntl 文件锁内原子分配（全局唯一连续、只读历史 max_seq 参考），**AI 严禁自行编号**；cluster 只作 summary-only 视图（不占 DEF-ID、不产伞 DEF）。rc 语义：run.json 缺失 / logs 目录不存在 = 停步（提示先跑 sqt-auto-test）；console.log、device_asr.log、SW-ARCH/SYS-REQ 文档不可读 = 降级标注继续（不阻断），证据缺口一律如实写「不可用/TBD」不得编造。

## 会话台账（Step级）

**step 指标台账** —— post 通过后**必须**追加一行（append-only；停步也照记；字段纪律与可选参数见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/ledger-step.py --trace-root project/traceability --stage defect-report --node defect-context \
  --action "<策略标识，<capability>/<impl>>" \
  --in <输入规模> --out <产出规模> --skipped <跳过数> --retry <重试数> --error <失败数> \
  --summary "<一句话 + 关键计数>"
```

**gate（前置门控）** —— 本步开始前确认**所需输入**就绪；缺任 → 停步，不得自报完成：

```bash
for p in project/tests/auto_test/logs; do
  [ -e "$p" ] || { echo "gate: 输入缺失 $p"; exit 1; }
done
echo "gate: 输入就绪（1 项）"
```

**策略：build（def-ctx 证据抽取与分类）** —— 从本轮 auto_test 日志确定性抽取全部证据与分类结论，产出 `project/inputs/extracted/defect-report/def-ctx.json`（schema 2.0，脚本常量 `SCHEMA_VERSION`）。这是下游缺陷反馈闭环的**主结构化输入**，也是本命令唯一的「事实层」——AI 不参与抽取、不参与分类。

```bash
python3 project/traceability/mounts/scripts/context-build.py --logs-root project/tests/auto_test/logs \
  --defect-reports-root project/tests/defect-reports --out project/inputs/extracted/defect-report/def-ctx.json \
  --source-root project/source/app_src \
  --arch-doc-dir project/specs/sw-arch --arch-doc-glob "**/sw-arch-*.md" \
  --sys-req-doc-dir project/specs/sys --sys-req-doc-glob "sys-req-*.md" \
  --sqt-tc-dir project/specs/sqt-tc \
  --module-map-override project/config/defect-module-map.json \
  --start-def-seq 0 --json
# 指定本轮 run（不给 = 取 logs 根下最新一轮）：追加 --run-id <RUN_ID>
# 单/多 TC 过滤（不给 = 处理全部 failed/errored，源 --batch 语义）：追加 --tc "TC-1,TC-2"
# SQT-TP 交叉验证（可选）：追加 --sqt-tp-path <sqt-tp-*.md 路径>
```

> **兼容入参（源逐字保留的兼容面）**：源 SKILL.md 的参数表里 `--result` / `--log` / `--env` / `--version`
> 已声明为 no-op 兼容参数（源原话「ignored because run.json is authoritative」）。本命令入参是 io/路径式，
> 但上游 `sqt-auto-test` 的旧调用面写的是 `defect-report --run-id=<RUN_ID> --batch --env=<ENV 默认 HIL>
> [--version=<VER>]`（源调用面逐字）——为让该形态在本仓仍可 argparse 解析（rc≠2），本步 `run.py` 保留：
> `--run-id`（**真语义**，定位 `<logs-root>/<run-id>/`，缺省取最新一轮）+ `--batch` / `--env`（缺省 HIL）/
> `--version` 三个**同名 no-op 别名**，并把源同样声明为 no-op 的 `--result` / `--log` 一并显式登记
> （显式声明是必须的：argparse 默认 `allow_abbrev` 会把 `--log` 缩写成 `--logs-root`，使旧调用面的
> no-op 参数变成真参数）。这些别名一律不参与校验与判定、不改任何产物路径、不进产物语义
> （`project/inputs/extracted/defect-report/def-ctx.json` 的字段与内容与兼容参数无关）——`run.json` 仍是唯一权威，兼容参数
> 是否出现只影响 stderr 一行 INFO。

**① 前置校验（源 Step 0，rc 语义逐字）**：`project/tests/auto_test/logs/<RUN_ID>/` 必须存在且含 `run.json`，否则**中止**（rc=1，提示先跑 `/yxspec:sqt-auto-test`）；`console.log` 缺失**不阻断**——由脚本在 `def-ctx.evidence.console_log_status` 与 report `§4` 标注「不可用/未抽取到控制台片段」。`--tc` 与 `--batch` 皆缺时源会询问用户，v5 收敛为**默认处理全部 failed/errored**（`--tc` 显式给空串即此语义，见上面命令块的 `--tc ""`；源自身在 sqt-auto-test 调用面即恒 `--batch`）。需要单 TC 时给 `--tc "TC-1,TC-2"`。

**② 抽取与分类（源 Step 0.5）**：`project/traceability/mounts/scripts/build_def_context.py` 读 `run.json` + `console.log` + 每条 TC 的 `api_calls.jsonl / assertions.json / protocol_check.log`，为每条 failed/errored 用例建一个 DEF（**一条实例一个 DEF，不产伞 DEF**），并给出：

| 产出节 | 内容 |
|---|---|
| `run` | 总用例数、通过/失败/错误/跳过计数、IMEI、product_key、起止时间 |
| `version` | APP_VER_STR、git branch/commit、build_time |
| `asr_log_status` | `device_asr.log` 可用性（不可用 → 相关系统状态证据降级 TBD） |
| `candidate_modules[]` | 批次级候选模块，模块 ID 对齐 SW-ARCH §6 `MOD-xxx` |
| `evidence` | run.json / console.log / device_asr.log / 每条 failure 的 api_calls·assertions·protocol_check 路径摘要 |
| `non_def_cases[]` | skipped/untested/undefined/manual/pass 等未纳入正式 DEF 的用例说明 |
| `failures[]` | 每条 failed/errored 用例上下文（含 `trace_chain` / `target_root_cause` / `responsibility_class` / `classification_basis` / `root_cause_signals`） |
| `clusters[]` | 同根因聚类 **summary-only** 视图——不分配 DEF-ID、不生成 report.md、不进入正式登记 |
| `defects[]` | 规范化 DEF 清单，与 `failures[]` 一一对应（含 `severity` / `def_priority` / `tc_priority` / `scope`） |

**③ 分类与编号（单一权威，AI 不得代行）**：四类根因与五类责任归属由 `project/traceability/mounts/scripts/build_def_context.py` 的 `classify_failure()` / `classify_responsibility_class()` 判定，判定原则与语义摘要见 `project/traceability/mounts/rules/defect-classification.md`（**冲突以代码为准**）。`severity` / `def_priority` 由 `tc_priority` 单向推导（@known-fail 最优先 → Trivial/P4-Low），`tc_priority`/`scope` 一律**透传** SQT-TC 上游值、禁止跨域映射。`def_id` 由 `allocate_def_seq()` 在文件锁内原子分配（全局唯一连续、无 renumber、无 dry-run 预估）——**禁止 AI 自行编号**。

**④ 模块候选**：`project/traceability/mounts/scripts/find_module_candidates.py` 按命令字面（如 `0x0A00`）+ 关键词在 `project/source/app_src` 内定位候选模块目录，按三级权威链取模块表（SW-ARCH §6 运行时解析 > `project/config/defect-module-map.json` 项目覆盖 > `project/traceability/mounts/assets/context-build/defect-module-map.json` 内置兜底），规则见 `project/traceability/mounts/rules/module-map.md`。SW-ARCH 目录下无 `sw-arch-*.md` 匹配文件时**不传文档**给脚本，候选自然退化为 `mod-unknown` + `module_path=tbd — 待人工确认`——**如实降级、不编造**，report §5 标 `confidence=none`；同理 SYS-REQ 缺失只影响追溯列，不阻断。

> **SYS-REQ 降级路径（本仓修复 L1，源侧疑有同缺陷）**：源 `load_sys_req_index()` 只在 doc 循环体内初始化
> `current`、却在循环外 `if current:` 收尾 → SYS-REQ 缺失（未传 `--sys-req-doc` 且回退 glob 无命中）或文档
> 全不可读时 `UnboundLocalError` → 本步 rc=2 硬停，与上句「不阻断」**直接矛盾**。本仓最小修复 = 循环前
> 初始化为「无 SYS-REQ 索引」态（其余逐字逻辑零改动）；实测缺失场景 rc=0，与「SYS-REQ 存在」路径的产物差异
> **仅在追溯列**（为空）。⚠ 源 `ui-specv2 skills/common/defect-report/scripts/build_def_context.py` 疑有同缺陷，
> 供上游回流。

**⑤ 完成判据与台账**：rc=0 且 `project/inputs/extracted/defect-report/def-ctx.json` 落盘；rc=1/2 一律**停步上报**，不得带病进入报告生成。抄 `--json` 的 `defects / failures / clusters / non_def_cases / failed / errored` 计数进台账（DEF 数下限契约：`defects ≥ failed + errored`，不满足即脚本内部已 rc≠0）。

> **幂等**：重跑本步只是重新抽取（DEF 号按历史 max_seq 续号，不 renumber）；上游日志未变时产物内容稳定。上游重跑后需刷新结论时，直接重跑本步即可（覆盖写 `project/inputs/extracted/defect-report/def-ctx.json`）。
> **零臆造红线**：失败日志为空/格式不识别 → 标「日志证据: 不可用」继续生成其余章节；版本信息不可得 → report `§2` 标 `TBD — 需人工补充`：全部由脚本降级落盘，正文不得代写。

**post（后置门控）** —— 本步完成后确认**产出物**落盘；缺任 → 停步重做，不得自报完成：

```bash
for p in project/inputs/extracted/defect-report/def-ctx.json; do
  [ -e "$p" ] || { echo "post: 产物缺失 $p"; exit 1; }
done
echo "post: 产物就绪（1 项）"
```

**step 快照（全局回溯点）** —— post 通过后把**本步产物**单独提交并打快照 tag（幂等/非仓不停步；回溯用法见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/snapshot-git-checkpoint.py --trace-root project/traceability --stage defect-report \
  --node defect-context --outputs "project/inputs/extracted/defect-report/def-ctx.json" --repo "" \
  --tag True --tag-prefix "yxspec"
```

**失败埋点（on-failure 协议）** —— 本步**任何失败先记 fault 再停步**（不记就停 = 丢现场；severity/字段纪律与可选参数见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/fault-capture.py record --trace-root project/traceability --stage defect-report \
  --node defect-context --phase <gate|execute|post|dispatch|other> \
  --category <gate_missing_input|exec_error|post_missing_output|contract_mismatch|env_dep|prose_ambiguity|other> \
  --rc <失败命令退出码，机械抄> --repro "<可重放的失败命令行，机械抄>" \
  --evidence "<错误输出头几行/缺失路径，机械抄>"
```

> 本步收尾（台账/快照/埋点）按总纲「## 步协议」执行，收尾命令在同一轮响应中一并提交；未按协议收尾 = 本步未完成。
