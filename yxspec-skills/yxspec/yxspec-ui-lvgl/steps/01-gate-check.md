
> **本步原则**：门控先行且不可跳过：九项任一硬项不过即停步上报（rc=2），缺什么报什么，禁止带病进入提取。边界自律——⑤⑥ 上游还原产物缺失只报告并提示先完成上游 mastergo-to-lvgl，本命令不代跑、不搬移落位、不补救上游产物质量。软项按源口径降级不阻断：parsed_ui_ue ui 树缺失 → WARN（三源挂钩强制链关闭，V36 兜底口径）；feedback/clq 索引缺失 → 该阻塞项如实记 degraded。新鲜度对账只报告不阻断——过期产物由重跑本命令刷新，阻断会造成「过期挡住修复」的死锁。

## 会话台账（Step级）

**step 指标台账** —— post 通过后**必须**追加一行（append-only；停步也照记；字段纪律与可选参数见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/ledger-step.py --trace-root project/traceability --stage ui-lvgl --node gate-check \
  --action "<策略标识，<capability>/<impl>>" \
  --in <输入规模> --out <产出规模> --skipped <跳过数> --retry <重试数> --error <失败数> \
  --summary "<一句话 + 关键计数>"
```

**gate（前置门控）** —— 本步开始前确认**所需输入**就绪；缺任 → 停步，不得自报完成：

```bash
for p in project/specs/ui-lvgl project/specs/sw-srs project/config/signal-binding.json project/specs/sw-arch project/source/app_src/include/msg_ids.h project/specs/ui-lvgl/pages; do
  [ -e "$p" ] || { echo "gate: 输入缺失 $p"; exit 1; }
done
echo "gate: 输入就绪（6 项）"
```

**策略：nine-gates（phase-0 九项前置门禁，脚本）** —— 一条命令逐项裁决，硬项 rc=2 停步；逐项结论向用户复述并落门控快照。spec_id 由 `project/config/yxspec.json` 派生（禁文件名 glob 反推）。

```bash
python3 project/traceability/mounts/scripts/gatecheck-nine-gates.py --spec-config project/config/yxspec.json \
  --srs-dir project/specs/sw-srs --review-dir project/specs/sw-srs \
  --review-glob "review-swe_analysis-*.md" --review-verdict-ok "approved,conditional" \
  --signal-binding project/config/signal-binding.json \
  --signal-binding-schema "signal-binding/v1" \
  --registry-dir project/specs/sw-arch \
  --registry-status-ok "pass,pass_with_override,partial" \
  --msg-ids project/source/app_src/include/msg_ids.h --pages-dir project/specs/ui-lvgl/pages \
  --uiue-dir project/inputs/parsed_ui_ue --feedback-index project/feedback/feedback-index.json \
  --clq-index project/inputs/clarify/clq_index.json --snapshot project/traceability/invocations/ui-lvgl/gate.json \
  --upstream mastergo-to-lvgl --json
```

九项判定表（源 phase-0 表逐字口径；`rc=0` = 硬项全过，WARN 项随 JSON 带入快照）：

| # | 输入 | 判据 | 级别 | 不过的处置 |
|---|---|---|---|---|
| ① | SW-SRS `project/specs/sw-srs/sw-srs-<spec>.md` | 存在 + SWE.1 审查 `verdict ∈ {approved,conditional}` 且已签署（`tech_lead.signoff` 或 `-signoff.md`） | 硬 | 停步：「先完成 SWE.1 软件需求分析 / 执行 /yxspec-review swe_analysis」 |
| ② | ID 映射 `id-map-<spec>.json` | 存在 | 硬 | 停步：「先完成 SWE.1」 |
| ③ | 信号绑定分母 `project/config/signal-binding.json` | 存在且 `schema == signal-binding/v1` | 硬 | 停步：「先跑 swe-analysis gen-signal-binding」 |
| ④ | UI/UE 双树 `project/inputs/parsed_ui_ue` | ui 树非空 | **WARN 降级** | 记录 degraded（三源挂钩强制链关闭，V36 兜底口径），不阻断 |
| ⑤ | **上游**：动态元素登记 `pages/*/dynamic-elements.json` | ≥1 页 | 硬 | 停步：「上游还原未完成或产物未落位——先完成上游 mastergo-to-lvgl 还原」**（本命令不代跑）** |
| ⑥ | **上游**：v1 对照表 `pages/*/ui-ue-mapping-v1.md` | 每页存在（与 ⑤ 页数一致） | 硬 | 同上；反向「有 v1 缺 dynamic-elements」的页记 `restore_incomplete` 降级提示（该页可能确为纯静态页） |
| ⑦ | 契约注册表 `project/specs/sw-arch/sw-contract-registry-<spec>.json` | 存在且 `validation.status ∈ {pass,pass_with_override,partial}` 且 `interface_contract` 非空 | 硬 | 停步：「先完成 SWE.3 yxspec-swe-arch-if」 |
| ⑧ | **消息 ID 头**（主绑定锚点）`project/source/app_src/include/msg_ids.h` | 存在且可解析出枚举（约 87 条，源口径） | 硬 | 停步：「确认 app_src 子模块已初始化」——缺了只能退化成按接口函数名匹配（覆盖不全，实测 UI/HMI 约 36% 匹配不到） |
| ⑨ | 阻塞项 | 无 blocking UF（`status ∈ {open,fixed,verify_failed}` 且 `severity ∈ {blocking,major}`）、无 blocking CLQ（`severity=blocking` 且 status 未决议） | 硬 | 停步并列出未闭环项；索引缺失 → 该项记 `degraded`（未能检查）不阻断 |

**展示（本步完成前置）**：向用户逐项复述结论——硬项 PASS/FAIL、WARN/degraded 的实际原因（④ ui 树为空 / ⑨ 索引缺失 / ⑥ restore_incomplete）。任一硬项 FAIL → 按上表处置停步，**不得 `--next`**。

门控快照 `project/traceability/invocations/ui-lvgl/gate.json` 记逐项结论 + 时间戳 + 缺失清单 + 处置建议；下游步与审查复用，不重复判定。

> 幂等：九项全只读（快照覆盖写）；重跑同输入同结论。**本 cell 不补做上游**：⑤⑥ 不过时既不搬移落位也不补救格式——搬移会掩盖上游流程不一致这一事实。

**策略：stale-report（产物过期对账，脚本；报告级不阻断）** —— 上游任一源变更后本命令产物即失效；用 sha256 指纹做机械判定，避免「需求变了、表还是旧的」这类静默错位。

```bash
python3 project/traceability/mounts/scripts/freshness-stale-report.py --spec-config project/config/yxspec.json \
  --srs-dir project/specs/sw-srs --signal-binding project/config/signal-binding.json \
  --registry-dir project/specs/sw-arch --msg-ids project/source/app_src/include/msg_ids.h \
  --ui-dir project/specs/ui-lvgl --snapshot project/traceability/invocations/ui-lvgl/freshness.json --json
```

对账关系（源 phase「编排器门控协议」+ rules/binding-rules.md）：

| 上游变更 | 受影响产物 | 应重跑 |
|---|---|---|
| sw-srs / id-map | trigger-map、v2 对照表 | phase-1 → 3（本命令 extract-triggers → bind-registry） |
| signal-binding | trigger-map、v2 对照表 | 同上 |
| registry | v2 对照表、registry-diff | bind-registry |
| **msg_ids.h**（主锚点） | v2 对照表、registry-diff | bind-registry |
| 上游还原产物重放 | `pages/*/ui-ue-mapping-v1.md` → v2 对照表 | match-controls → bind-registry |

**rc 语义与处置（本策略只报告不阻断本步）**：

- `rc=0` 全部新鲜 → 无动作；
- `rc=2` 存在过期产物 → **向用户复述每条 stale 的重跑指引**（哪件产物、哪个上游变了、从哪步重跑），然后继续本步——过期由重跑对应步刷新，本步不拦；
- `rc=1` trigger-map 不存在（尚未执行过本节点）→ 首跑，正常放行。

快照 `project/traceability/invocations/ui-lvgl/freshness.json` 记 recorded/current 指纹与 stale 清单（供下游步与审查复述）；`project/specs/ui-lvgl` 下无 v2 对照表时不产 stale 行（尚未到绑定期，非过期）。

> 幂等：纯只读对账（快照覆盖写）；重跑同输入同结论。

**post（后置门控）** —— 本步完成后确认**产出物**落盘；缺任 → 停步重做，不得自报完成：

```bash
for p in project/traceability/invocations/ui-lvgl/freshness.json project/traceability/invocations/ui-lvgl/gate.json; do
  [ -e "$p" ] || { echo "post: 产物缺失 $p"; exit 1; }
done
echo "post: 产物就绪（2 项）"
```

**step 快照（全局回溯点）** —— post 通过后把**本步产物**单独提交并打快照 tag（幂等/非仓不停步；回溯用法见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/snapshot-git-checkpoint.py --trace-root project/traceability --stage ui-lvgl \
  --node gate-check --outputs "project/traceability/invocations/ui-lvgl/freshness.json project/traceability/invocations/ui-lvgl/gate.json" --repo "" \
  --tag True --tag-prefix "yxspec"
```

**失败埋点（on-failure 协议）** —— 本步**任何失败先记 fault 再停步**（不记就停 = 丢现场；severity/字段纪律与可选参数见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/fault-capture.py record --trace-root project/traceability --stage ui-lvgl \
  --node gate-check --phase <gate|execute|post|dispatch|other> \
  --category <gate_missing_input|exec_error|post_missing_output|contract_mismatch|env_dep|prose_ambiguity|other> \
  --rc <失败命令退出码，机械抄> --repro "<可重放的失败命令行，机械抄>" \
  --evidence "<错误输出头几行/缺失路径，机械抄>"
```

> 本步收尾（台账/快照/埋点）按总纲「## 步协议」执行，收尾命令在同一轮响应中一并提交；未按协议收尾 = 本步未完成。
