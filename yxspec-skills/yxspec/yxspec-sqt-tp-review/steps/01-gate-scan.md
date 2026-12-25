
> **本步原则**：机械先行——A 类判据一律脚本判定，禁 LLM 目测复述；GATE fail 不得进入语义阶段，AI 不自裁放行（等用户书面裁定）。缺件降级不静默——骨架模式必须在报告头显著声明，上游缺件的 GATE 标 na 并如实带出。被审产物与上游权威全程只读；报告按时间戳 append-only，不改动任何既有产物。

## 会话台账（Step级）

**step 指标台账** —— post 通过后**必须**追加一行（append-only；停步也照记；字段纪律与可选参数见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/ledger-step.py --trace-root project/traceability --stage sqt-tp-review --node gate-scan \
  --action "<策略标识，<capability>/<impl>>" \
  --in <输入规模> --out <产出规模> --skipped <跳过数> --retry <重试数> --error <失败数> \
  --summary "<一句话 + 关键计数>"
```

**gate（前置门控）** —— 本步开始前确认**所需输入**就绪；缺任 → 停步，不得自报完成：

```bash
for p in project/specs/sqt-tp project/config/yxspec.json; do
  [ -e "$p" ] || { echo "gate: 输入缺失 $p"; exit 1; }
done
echo "gate: 输入就绪（2 项）"
```

**策略：sqt-tp-scan（10 项机械 GATE 确定性预扫；旧门控 G0~G4 + 阶段 A1）** —— 门控与预扫**一次跑完**（G0~G3 在 run.py 内；G4「无 knowledge 索引则直接检索 raw」是消费端自足降级，脚本不检查、不阻断）。判定对象路径全部读检查单 `meta.gate_params.paths`：

```bash
python3 project/traceability/mounts/scripts/gates-sqt-tp.py --root . \
  --product project/config/yxspec.json \
  --config project/traceability/mounts/references/tp-review.yaml \
  --out-dir project/specs/sqt-tp --checklist-version "" --json
```

- **stdout = 单个 JSON**（恒 JSON；`--json` 保留 CLI 契约一致）：`ok` / `all_pass` / `skeleton_mode` / `counts.{passed,failed,na}` / `gate_report_md` / `gate_report_json` / `gates[]`（每项 `id/passed/na/fail_reasons/hits`）。**计数直接抄进本步台账**（禁目测估数）；两份报告路径只从 JSON 抄，禁手拼时间戳。
- **rc=0** → 10 项全 pass（或全 na）→ 进 A2 决策点论证。
- **rc=1** → 存在 fail：逐条复述 `gates[].fail_reasons` + 命中行号 → 记 **Major 偏离（DEV-NNN，锚定 GATE + 命中行）** → **停步**。源纪律逐字：任一 GATE fail 阻塞进入 A2 语义阶段，**除非技术负责人书面裁定接受**——AI 不得自裁接受；用户书面裁定接受后以 `--goto decision-args` 继续（报告保留，裁定事实记入报告 §1 GATE 对账引用与 §6 备注）。
- **rc=2** → spec_id 不可得（yxspec.json 缺 `spec_id`）/ 被审产物缺失 / 检查单不可读 / 版本不可得：报具体缺件后停步，禁止臆造输入补齐。
- **骨架模式（`skeleton_mode=true`）**：`sqt-tp.md.tpl`（章节锚点权威）或 `sqt-constants.md`（§0 常量权威）缺失 → 自动改用本 cell 骨架（`project/traceability/mounts/references`），**仅**校验节号枚举/锚点结构/取值形态，不校验具体数值；此时报告头必须显著声明「骨架模式：常量/模板权威为插件默认样例，非消费方项目权威」，且向用户复述该降级事实。
- **上游缺件降级**：PRD / SYS-ARCH / stimulus_observation_map / 决策点论证表（首轮尚无）不可读 → 对应 GATE 标 `na` 并如实带出（`gates[].na`），**不阻断**；禁用缺件理由跳过其它 GATE。
- **幂等**：复跑按时间戳新增一份报告对（append-only 留痕）；被审产物与上游权威全程只读；脚本零 LLM，同一输入必同结论。

**post（后置门控：gate 报告对成对落盘）** —— 取本步 run.py JSON 的 `gate_report_md` / `gate_report_json` 两条回显路径逐条判存在（禁手拼时间戳、禁只查目录）：

```bash
for p in "<run.py JSON 的 gate_report_md>" "<run.py JSON 的 gate_report_json>"; do
  [ -e "$p" ] || { echo "post: 报告缺失 $p"; exit 1; }
done
echo "post: GATE 对账报告对已落盘（MD + JSON）"
```

- 两条缺任一 → 本步未完成，**重做本步**（不得凭 stdout 摘要自报完成——报告对才是交付物）。
- rc=1（有 GATE fail）时报告对**仍须落盘**后才停步：偏离证据在报告里，不是"没跑完"。

**step 快照（全局回溯点）** —— post 通过后把**本步产物**单独提交并打快照 tag（幂等/非仓不停步；回溯用法见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/snapshot-git-checkpoint.py --trace-root project/traceability --stage sqt-tp-review \
  --node gate-scan --outputs "project/specs/sqt-tp" --repo "" \
  --tag True --tag-prefix "yxspec"
```

**失败埋点（on-failure 协议）** —— 本步**任何失败先记 fault 再停步**（不记就停 = 丢现场；severity/字段纪律与可选参数见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/fault-capture.py record --trace-root project/traceability --stage sqt-tp-review \
  --node gate-scan --phase <gate|execute|post|dispatch|other> \
  --category <gate_missing_input|exec_error|post_missing_output|contract_mismatch|env_dep|prose_ambiguity|other> \
  --rc <失败命令退出码，机械抄> --repro "<可重放的失败命令行，机械抄>" \
  --evidence "<错误输出头几行/缺失路径，机械抄>"
```

> 本步收尾（台账/快照/埋点）按总纲「## 步协议」执行，收尾命令在同一轮响应中一并提交；未按协议收尾 = 本步未完成。
