
> **本步原则**：结构唯一权威——report.md 章节结构只认 templates/def-report.md.tpl v1.1.0，**禁止恢复旧版 §6/§7/§8/§9 结构**（历史 DEF-* 目录只作读取兼容）；模板只允许稳定机器字段占位符（如 {def.summary.phenomenon}），禁止新增自然语言描述型占位符。确定性产物禁止 AI 改写——统计表/DEF 清单/严重度主表/追溯字段主值全部由脚本产出，AI 手改会导致数量不一致；聚合行（共性观察/关键不确定性/建议优先处理顺序/未纳入本批 DEF 的非通过用例/方法学说明）留给下游 defect-enhance 步的确定性补丁协议，本步不写。DEF 数下限契约：len(defects) ≥ run.json failed+errored，不满足即脚本 rc≠0（build 漏抓或 merge 去重异常的硬信号），停步回 defect-context 步重跑，禁止手改产物凑数。run.json 的 errored 历史漏统计，故以 def-ctx.failures 实际数为准、run.json 仅作下限告警。cluster 只作 summary-only 视图：禁止生成伞 DEF report.md、禁止让 cluster 占用 DEF-ID。

## 会话台账（Step级）

**step 指标台账** —— post 通过后**必须**追加一行（append-only；停步也照记；字段纪律与可选参数见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/ledger-step.py --trace-root project/traceability --stage defect-report --node defect-report-gen \
  --action "<策略标识，<capability>/<impl>>" \
  --in <输入规模> --out <产出规模> --skipped <跳过数> --retry <重试数> --error <失败数> \
  --summary "<一句话 + 关键计数>"
```

**gate（前置门控）** —— 本步开始前确认**所需输入**就绪；缺任 → 停步，不得自报完成：

```bash
for p in project/inputs/extracted/defect-report/def-ctx.json project/tests/auto_test/logs; do
  [ -e "$p" ] || { echo "gate: 输入缺失 $p"; exit 1; }
done
echo "gate: 输入就绪（2 项）"
```

**策略：render（报告与 summary 确定性渲染）** —— 由上游 `project/inputs/extracted/defect-report/def-ctx.json` 渲染出批次交付物族。**本步零 AI 自由度**：逐 DEF 报告与批次 summary 的每一个数字、每一行表格都由脚本产出；聚合类章节留给下游 `defect-enhance` 步的确定性补丁协议。

```bash
python3 project/traceability/mounts/scripts/report-render.py --ctx project/inputs/extracted/defect-report/def-ctx.json \
  --defect-reports-root project/tests/defect-reports \
  --logs-root project/tests/auto_test/logs --json
# 显式最终批次目录（默认按 imei/run_id 派生，一般不需要）：追加 --out-root <批次目录>
# 不归档日志（报告改指源证据路径，不复制 logs/）：追加 --no-archive
# 关闭严格字段校验（仅保留下限契约；调试用）：追加 --no-strict
```

**① 批次目录派生**：`out-root` 为空时按 `project/tests/defect-reports/<imei>_<timestamp>/` 确定性派生（`imei` 与 `run_id` 取自 `def-ctx.run`，口径与脚本 `derive_out_root()` 逐字一致）；需要完全自定义目录时才给 `out-root`。

**② 产物族**：

```text
project/tests/defect-reports/
  <imei>_<ts>/
    def-ctx.json                     # 批次内正式副本（下游 sqt-defect-feedback 主结构化输入）
    logs/                            # 默认归档整轮日志；--no-archive 时不存在（报告改渲染源证据路径）
      console.log / device_asr.log / TEST_REPORT.md / run.json / <tc_dir>/…
    defect-summary-<ts>.md           # 批次汇总（稳定事实骨架 + 五个待增强锚点）
    def-<YYYY>-<SEQ:4>_<module>_<summary>/report.md
```

**③ report.md 结构唯一权威** = `project/traceability/mounts/templates/def-report.md.tpl`（v1.1.0），章节固定为：`基本信息` / `§1 缺陷摘要` / `§2 环境与版本（精简）` / `§3 复现步骤` / `§4 证据摘要` / `§5 初步定位与修复建议` / `追溯与反馈字段` / `追溯信息`。**禁止恢复旧版 §6/§7/§8/§9 结构**（历史 `DEF-*` 目录只作读取兼容）。模板只允许稳定机器字段占位符（`{def.summary.phenomenon}` 这类），**禁止新增自然语言描述型占位符**；渲染后脚本扫描模板自带占位键，未替换即 rc≠0 中止（**注意**：不扫描 value 文本里出现的 `{...}` 字面量——协议文本天然含 BLE `{uuid}`、MQTT `{types}`，误判会中断整域生成）。

**④ summary 稳定骨架**（脚本产出，**AI 不得改写**）：`统计概览` / `严重度分布` / `模块分布` / `责任分类分布` / `目标根因分布` / `失败聚类视图（P2.1）` / `缺陷清单` 七个事实章节 + 五个 `<!-- enhance:begin id=batch.* -->` 增强锚点（`common_observations` / `uncertainties` / `priority_order` / `non_def_cases` / `methodology`）。存在 `cluster_id` 非空的失败时，**只在** summary 与各 child DEF 的 `§5` 关联说明里列同 cluster 兄弟 DEF——**禁止生成伞 DEF report.md、禁止让 cluster 占用 DEF-ID**。

**⑤ 契约校验（rc≠0 即停步）**：① 模板占位残留；② DEF 数下限 `len(defects) ≥ run.json failed+errored`（`def-ctx.failures` 实际数第一性——`run.json` 的 `errored` 历史上漏统计，仅作下限告警）；③ `--strict` 下逐 DEF 校验 `def_id`/`title`/`target_root_cause`/`trace_status` 非空。任一项失败 = build 漏抓或 merge 去重异常的硬信号 → **停步回 defect-context 步重跑，禁止手改产物凑数**。

**⑥ 幂等**：`--overwrite` 会先清掉上一轮残留的 `def-2026-*` 目录与 `defect-summary-*.md`，保证 disk == 本轮 def-ctx（`logs/` 归档单独重建）——重跑安全，不会堆积孤儿目录。抄 `--json` 的 `batch_dir / reports / defects / archive_logs` 进台账。

> **归档源缺失即停步**：默认（归档）模式下 `project/tests/auto_test/logs/<run_id>/` 不存在 → rc=1，不得静默降级成「报告里指向不存在的归档」；确需不归档请显式 `--no-archive`（报告会回指 def-ctx 里的源证据路径）。
> **本步不写聚合章节**：`共性观察` / `关键不确定性` / `建议优先处理顺序` / `未纳入本批 DEF 的非通过用例` / `方法学说明` 五节保留脚本占位正文，由下一步按确定性补丁协议定稿。
> **交付面与优先级口径**（源「输出与通知」的非路由项）：整批 `project/tests/defect-reports/<imei>_<ts>/` 目录可直接交开发；`--no-archive` 模式下须同时提供源日志目录或批次内 `def-ctx.json` 的证据路径。`history_count ≥ 1`（历史复现）的缺陷视为长期遗留，排查优先级最高（计数由脚本写入 `def-ctx.failures[].history_count`，报告 `§3 复现率` 呈现）。

**post（后置门控）** —— 本步完成后确认**产出物**落盘；缺任 → 停步重做，不得自报完成：

```bash
for p in project/tests/defect-reports; do
  [ -e "$p" ] || { echo "post: 产物缺失 $p"; exit 1; }
done
echo "post: 产物就绪（1 项）"
```

**step 快照（全局回溯点）** —— post 通过后把**本步产物**单独提交并打快照 tag（幂等/非仓不停步；回溯用法见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/snapshot-git-checkpoint.py --trace-root project/traceability --stage defect-report \
  --node defect-report-gen --outputs "project/tests/defect-reports" --repo "" \
  --tag True --tag-prefix "yxspec"
```

**失败埋点（on-failure 协议）** —— 本步**任何失败先记 fault 再停步**（不记就停 = 丢现场；severity/字段纪律与可选参数见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/fault-capture.py record --trace-root project/traceability --stage defect-report \
  --node defect-report-gen --phase <gate|execute|post|dispatch|other> \
  --category <gate_missing_input|exec_error|post_missing_output|contract_mismatch|env_dep|prose_ambiguity|other> \
  --rc <失败命令退出码，机械抄> --repro "<可重放的失败命令行，机械抄>" \
  --evidence "<错误输出头几行/缺失路径，机械抄>"
```

> 本步收尾（台账/快照/埋点）按总纲「## 步协议」执行，收尾命令在同一轮响应中一并提交；未按协议收尾 = 本步未完成。
