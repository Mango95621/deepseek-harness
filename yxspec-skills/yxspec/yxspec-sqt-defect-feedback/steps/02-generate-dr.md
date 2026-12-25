
> **本步原则**：禁手工拼装全文（最高优先）：SQT-DR 全文只能由 generate_sqt_dr.py 按模板 §1~§8 锚点生成，禁止 AI 直接写产物正文。模式由用户显式请求唯一确定（无参=默认单批次；batch=批量），主 agent 只透传不翻译。spec_id 只取自 project/config/yxspec.json（--spec-id 覆盖需 --allow-spec-id-override 人工审查豁免，红线）；--overwrite 拒绝静默覆盖（产物已存在须显式）；--strict 缺失输入文档即停不降级。UF阻塞联动只消费 feedback-index.json 与 UF-*.md 既有事实做 blocked_by_uf 标注，不新建不改写 UF 文件。脚本缺失或 rc≠0 → 沿 stdout/stderr 显式报告停步，禁止替代实现、不合成成功；validate 失败 → 按输出 errors 修产物后本步重跑（幂等），不得带病进入 AI 审核步。

## 会话台账（Step级）

**step 指标台账** —— post 通过后**必须**追加一行（append-only；停步也照记；字段纪律与可选参数见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/ledger-step.py --trace-root project/traceability --stage sqt-defect-feedback --node generate-dr \
  --action "<策略标识，<capability>/<impl>>" \
  --in <输入规模> --out <产出规模> --skipped <跳过数> --retry <重试数> --error <失败数> \
  --summary "<一句话 + 关键计数>"
```

**gate（前置门控）** —— 本步开始前确认**所需输入**就绪；缺任 → 停步，不得自报完成：

```bash
for p in project/config/yxspec.json project/tests/defect-reports project/specs/sqt-tc project/specs/sqt-tp project/specs/sys project/feedback/feedback-index.json; do
  [ -e "$p" ] || { echo "gate: 输入缺失 $p"; exit 1; }
done
echo "gate: 输入就绪（6 项）"
```

**策略：dr-render（缺陷批次 → SQT-DR 机械生成）** —— 生成主体是收编脚本 `project/traceability/mounts/scripts/generate_sqt_dr.py`（分类/路由/渲染/KPI 确定性全权），主 agent 只做批次选择与参数组装。幂等：产物已存在时脚本拒绝覆盖（须显式 `--overwrite`），validate rc=0 且批次未变时本步自跳。

**⇨ 模式自跳**：读 `project/inputs/extracted/sqt-defect-feedback/gate-status.json` 与本轮用户参数——本轮为**生命周期模式**（用户给了 `status/update/close/backfill` 子命令）→ 本步自跳（零产物零写入，直接 `--next`）；生成模式（无参=默认 / `batch`）→ 继续。

**① 模式与批次选择**：

- **默认模式（无参）**：取 `project/inputs/extracted/sqt-defect-feedback/gate-status.json` 批次清单的**最新批次**（`<imei>_<ts>`，mtime 排序首选），单份生成。
- **批量模式（`batch --ctx-filter <run_id>`）**：`--ctx-filter` 按 run_id 前缀过滤 `project/tests/defect-reports` 下全部批次的 def-ctx.json，逐域独立生成 `sqt-dr-{spec_id}-{fd}.md`（落 `project/specs/sqt-dr/<imei>_<run_id>/` 子目录）+ 分域索引 `sqt-dr-index-{spec_id}.md`（域全关时索引批次行标 `closed`）。
- Read 选中批次的 `defect-summary-*.md` 作批次级辅助证据（失败聚类/共性观察，脚本自动消费同目录 summary）；模板结构权威 = `project/traceability/mounts/templates/sqt-dr.md.tpl`（表头列名、章节顺序、受控枚举、KPI 名称、Fix Group 编号格式以模板为唯一权威，缺失信息填 `TBD — 待缺陷分析阶段细化`）。

**② 默认模式生成**（rc≠0 停步，沿 stdout/stderr 显式报告不合成成功）：

```bash
python3 project/traceability/mounts/scripts/generate_sqt_dr.py \
  --ctx project/tests/defect-reports/<imei>_<ts>/def-ctx.json \
  --out project/specs/sqt-dr/sqt-dr-{spec_id}-<fd>.md \
  --task-file project/traceability/sqt-defect-feedback/task_sqt_defect_feedback.md \
  --config project/config/yxspec.json \
  --sqt-tc "project/specs/sqt-tc/sqt-tc-*.md" --sqt-tp "project/specs/sqt-tp/sqt-tp-*.md" \
  --sys-req "project/specs/sys/sys-req-*.md" \
  --lifecycle-ops project/traceability/mounts/scripts/sqt_defect_lifecycle.py 的所在目录 \
  --overwrite --strict
```

**③ 批量模式生成**（`--ctx-dir`/`--out-dir` 替换 `--ctx`/`--out`，其余同 ②）：

```bash
python3 project/traceability/mounts/scripts/generate_sqt_dr.py \
  --ctx-dir project/tests/defect-reports --ctx-filter "<run_id 前缀>" \
  --out-dir project/specs/sqt-dr \
  --task-file project/traceability/sqt-defect-feedback/task_sqt_defect_feedback.md --config project/config/yxspec.json \
  --sqt-tc "project/specs/sqt-tc/sqt-tc-*.md" --sqt-tp "project/specs/sqt-tp/sqt-tp-*.md" \
  --sys-req "project/specs/sys/sys-req-*.md" \
  --lifecycle-ops <同 ②> --overwrite --strict
for dr in project/specs/sqt-dr/<imei>_<run_id>/sqt-dr-*.md; do ...④ validate "$dr"; done
```

**④ validate 结构自检**（收尾硬门，rc≠0 = blocked 按输出 errors 修产物后本步重跑）：

```bash
python3 project/traceability/mounts/scripts/sqt_defect_lifecycle.py validate --sqt-dr <②/③ 的产物路径>
```

validate 覆盖：§1~§8 章节与 §8.1~§8.5 子节存在性、§2 总览/明细表头列完整性、责任分类受控值、DEF-ID 格式、ci 状态受控值、KPI 表结构。**脚本内部确定性语义**（本 cell 零改动收编）：路由判定序 9 条规则（`classify_route_rule()`/`route()`，文本权威 = 命令级 references/rules/dr-authority.md）、fix-group 聚合（@known-fail 不进阻塞修复组）、DEF-ID 沿用已分配 SEQ、UF阻塞联动扫描（feedback-index.json + UF-*.md → `blocked_by_uf` 标注）、strict 契约（DEF 数 = failed+errored）。

**⑤ 台账**：批次名/模式/DEF 数/域数/路由分布（R0~R5 计数）/validate rc 抄进 step 指标台账；`--summary` 一句话结论后 `--next`。

> 路由与 UF 边界：路由判定序为最终权威（def-ctx 预计算值与判定序冲突时以 route_rule_id 命中为准，原值留 routing_reason 备查）；UF阻塞联动只读既有 UF 事实做标注，本命令不落盘 UF-*.md（归 feedback 命令）。

**post（后置门控）** —— 本步完成后确认**产出物**落盘；缺任 → 停步重做，不得自报完成：

```bash
for p in project/specs/sqt-dr; do
  [ -e "$p" ] || { echo "post: 产物缺失 $p"; exit 1; }
done
echo "post: 产物就绪（1 项）"
```

**step 快照（全局回溯点）** —— post 通过后把**本步产物**单独提交并打快照 tag（幂等/非仓不停步；回溯用法见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/snapshot-git-checkpoint.py --trace-root project/traceability --stage sqt-defect-feedback \
  --node generate-dr --outputs "project/specs/sqt-dr" --repo "" \
  --tag True --tag-prefix "yxspec"
```

**失败埋点（on-failure 协议）** —— 本步**任何失败先记 fault 再停步**（不记就停 = 丢现场；severity/字段纪律与可选参数见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/fault-capture.py record --trace-root project/traceability --stage sqt-defect-feedback \
  --node generate-dr --phase <gate|execute|post|dispatch|other> \
  --category <gate_missing_input|exec_error|post_missing_output|contract_mismatch|env_dep|prose_ambiguity|other> \
  --rc <失败命令退出码，机械抄> --repro "<可重放的失败命令行，机械抄>" \
  --evidence "<错误输出头几行/缺失路径，机械抄>"
```

> 本步收尾（台账/快照/埋点）按总纲「## 步协议」执行，收尾命令在同一轮响应中一并提交；未按协议收尾 = 本步未完成。
