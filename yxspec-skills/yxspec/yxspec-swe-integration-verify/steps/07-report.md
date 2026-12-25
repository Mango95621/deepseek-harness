
> **本步原则**：报告脚本是 project 仓资产（generate_it_report.py）——只声明调用书不迁实现；逐分组 + 汇总双调用形（--group {group_id} --build-dir / --summary --spec-id）。产物族：sw-it-{group_id}.md（每分组报告）+ ts-it-{spec_id}.md（汇总规格，spec 动态名运行期 bash 取 SPEC_ID，正文零字面 spec 防自锁）。摘要只报事实：分组数（L1/L2/L3 分布）、用例总数与四类分布、通过数/失败数/通过率全部取自 ctest 结果与队列台账，禁止凑 100%。建议下一步只建议不自动执行（review swe_integration_verify；若未做单元测试建议补 swe-unit-verify；审查通过后建议 comp/traceability）。

## 会话台账（Step级）

**step 指标台账** —— post 通过后**必须**追加一行（append-only；停步也照记；字段纪律与可选参数见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/ledger-step.py --trace-root project/traceability --stage swe-integration-verify --node report \
  --action "<策略标识，<capability>/<impl>>" \
  --in <输入规模> --out <产出规模> --skipped <跳过数> --retry <重试数> --error <失败数> \
  --summary "<一句话 + 关键计数>"
```

**gate（前置门控，report 本地）** —— 硬输入缺失停步补料；build 目录是条件输入（本步 io 契约：「--skip-build 时缺席降级」），缺席**不停步**。

硬输入（缺任一 → 停步补料，不得空跑）：

```bash
for p in project/tasks/task_sw_it.json project/tests/reports/generate_it_report.py project/tests/reports/traceability; do
  [ -e "$p" ] || { echo "gate: 输入缺失 $p"; exit 1; }
done
echo "gate: 硬输入就绪（task_queue + 报告脚本 + trace 目录）"
```

条件输入（build 目录缺席 = --skip-build 场景合法缺省，**禁止因缺失停步**）：

```bash
for p in project/tests/build; do
  [ -e "$p" ] || echo "gate: $p 缺席 → 无构建产物（--skip-build 场景），ctest 段降级（零阻塞）"
done
```

**策略：it-report（报告生成 + 完成摘要）** —— ① spec 动态名取值 → ② 逐分组报告 → ③ 汇总规格 → ④ 队列回填与摘要。报告脚本 = project 仓资产（`project/tests/reports/generate_it_report.py`），本策略只声明调用书。

**① spec 动态名运行期取值**（防动态名自锁，正文零字面 spec）：

```bash
SPEC_ID=$(python3 -c "import yaml;print(yaml.safe_load(open('project/config/yxspec.json',encoding='utf-8'))['spec_id'])")
```

**② 逐分组报告**（每个 done 分组一次调用；队列取分组清单）：

```bash
for group in <project/tasks/task_sw_it.json 中 status=done 的 group_id 列表>; do
    python3 project/tests/reports/generate_it_report.py \
        --group "$group" \
        --build-dir project/tests/build
done
```

产物：`project/tests/reports/sw-it-{group_id}.md`（每分组测试报告）；追溯映射族在 `project/tests/reports/traceability`（`it-{group_id_lower}_trace.yml`，Worker 已生成）。

**③ 汇总规格**（双调用形第二支）：

```bash
python3 project/tests/reports/generate_it_report.py \
    --summary \
    --spec-id TS-IT-<SPEC_ID>
```

产物：`project/specs/ts-it-{spec_id}.md` 填入 SPEC_ID（按 ts-it 模板）。**汇总规格结构权威 = `project/traceability/mounts/templates/ts-it.md.tpl`（源包 `templates/ts-it.md.tpl` 逐字迁移，旧文 Authority normative）**——生成汇总规格前按模板核验结构（frontmatter + 变更历史 + §1~§8 章节与表格齐全，不得缺失/合并/重命名），结构不符 → 停步补写并如实声明，不得静默降级。**--skip-build 时**：跳过 ②③ 的执行数据部分，摘要如实标注「未编译运行（--skip-build）——报告仅含代码与追溯生成结果，无用例执行数据」，报告脚本缺席 build 数据的降级行为随脚本本体（不在本策略兜底伪造数据）。

**④ 队列回填 + 结构化摘要**（本步完成前置；只报事实，禁止凑数）：

- 更新 `project/tasks/task_sw_it.json` 顶部状态行（阶段状态 / 完成时间）。

- 向用户输出结构化摘要（计数全部取自 ctest 结果与队列台账，run.py 没吐的字段填 0）：

```text
分组数：N（L1: N1 / L2: N2 / L3: N3）
用例总数：M
按类型分布：接口 M1 / 信号流 M2 / 故障注入 M3 / 端到端 M4
通过：P / 失败：F
通过率：P/M（F>0 时如实报，不凑 100%）
阶段状态：completed（或 failed 分组清单 + notes）

产物清单：
  - project/tests/integration/test_it_*.c (N 个测试文件)
  - project/tests/reports/traceability/it-*_trace.yml (N 个追溯映射)
  - project/tests/reports/sw-it-*.md (N 个分组报告)
  - project/specs/ts-it-{spec_id}.md 填 SPEC_ID (汇总规格)
  - project/tasks/task_sw_it.json (任务队列)
```

**建议下一步**（只建议不自动执行）：

- 建议执行 `/yxspec:review swe_integration_verify`（集成测试审查）
- 若尚未执行单元测试，建议补做 `/yxspec:swe-unit-verify` 以保证集成基础
- 审查通过后建议执行 `/yxspec:comp`（合规检查）或 `/yxspec:traceability`（追溯矩阵）
- **不自动执行下一阶段**

> 幂等：报告脚本重跑覆盖再生；failed 分组不产报告（如实列入摘要）；队列回填 append-only 时间戳。

**post（后置门控）** —— 本步完成后确认**产出物**落盘；缺任 → 停步重做，不得自报完成：

```bash
for p in project/tests/reports; do
  [ -e "$p" ] || { echo "post: 产物缺失 $p"; exit 1; }
done
echo "post: 产物就绪（1 项）"
```

**step 快照（全局回溯点）** —— post 通过后把**本步产物**单独提交并打快照 tag（幂等/非仓不停步；回溯用法见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/snapshot-git-checkpoint.py --trace-root project/traceability --stage swe-integration-verify \
  --node report --outputs "project/tests/reports" --repo "" \
  --tag True --tag-prefix "yxspec"
```

**失败埋点（on-failure 协议）** —— 本步**任何失败先记 fault 再停步**（不记就停 = 丢现场；severity/字段纪律与可选参数见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/fault-capture.py record --trace-root project/traceability --stage swe-integration-verify \
  --node report --phase <gate|execute|post|dispatch|other> \
  --category <gate_missing_input|exec_error|post_missing_output|contract_mismatch|env_dep|prose_ambiguity|other> \
  --rc <失败命令退出码，机械抄> --repro "<可重放的失败命令行，机械抄>" \
  --evidence "<错误输出头几行/缺失路径，机械抄>"
```

> 本步收尾（台账/快照/埋点）按总纲「## 步协议」执行，收尾命令在同一轮响应中一并提交；未按协议收尾 = 本步未完成。
