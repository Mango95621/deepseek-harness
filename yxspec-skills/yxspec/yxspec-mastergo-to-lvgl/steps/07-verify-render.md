
> **本步原则**：验收不过门（差值超线或目检异常）不得交付，修完复测。差值偏大先按序怀疑：坐标错 → 漏层 → z 序错 → 底图取错（用效果图整屏裁切充底图会让差值恒为 0，自证失效）；半透明光晕叠底色差异属正常，与官方渲染同底色比对、阈值内即可。截图返回的是缩放后的缩略图，**够做整体目检**，像素级判定仍以合成差值为准。观察 Designer 必须遵守串行协议：同一时刻只允许一个会话操作同一工程，一屏的 add_page + batch_update + switch_page + 截图必须同轮连续完成，不留中间窗口；出现 bridge 超时/元信息与帧不一致等症状时立即停一切 MCP 操作，请用户在 Designer 里验证后再决定是否重放。

## 会话台账（Step级）

**step 指标台账** —— post 通过后**必须**追加一行（append-only；停步也照记；字段纪律与可选参数见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/ledger-step.py --trace-root project/traceability --stage mastergo-to-lvgl --node verify-render \
  --action "<策略标识，<capability>/<impl>>" \
  --in <输入规模> --out <产出规模> --skipped <跳过数> --retry <重试数> --error <失败数> \
  --summary "<一句话 + 关键计数>"
```

**gate（前置门控）** —— 本步开始前确认**所需输入**就绪；缺任 → 停步，不得自报完成：

```bash
for p in project/inputs/mastergo-lvgl/page-build-report.json project/inputs/mastergo-lvgl/staging/import_list.json project/inputs/mastergo-lvgl/staging; do
  [ -e "$p" ] || { echo "gate: 输入缺失 $p"; exit 1; }
done
echo "gate: 输入就绪（3 项）"
```

**策略：composite（合成差值门控，脚本）** —— 按 manifest 坐标把**暂存目录的唯一 1x PNG** 合成期望图，与官方 `组装渲染.png` 逐像素比 `mean_abs_diff`。这是「坐标 / 素材 / 层序是否正确」的硬校验。

```bash
python3 project/traceability/mounts/scripts/render-diff-composite.py composite --src project/inputs/mastergo-src \
  --staging project/inputs/mastergo-lvgl/staging --official "" \
  --threshold 2.0 --index project/inputs/mastergo-lvgl/verify-render-report.json --json
```

- **期望图**：按 z 序把每层在其 1x 坐标上 `alpha_composite`，落 `project/inputs/mastergo-lvgl/staging/expected_composite.png`（留档，也是下游「截图目检」的对照基准）。
- **判据**：`mean_abs_diff ≤ 2.0`（255 满量纲；实测正常 1.x）→ `pass=true`；**> 阈值 rc=1 停步**。
- **差值偏大的排查序**（源自述）：坐标错 → 漏层 → 顺序（z 序）错；**半透明光晕叠底色差异属正常**——与官方渲染同底色比对、阈值内即可。
- **官方基准图缺失时**：`--official` 留空即用 `project/inputs/mastergo-src/组装渲染.png`；该文件不存在则 rc=2 停步（**不要拿效果图顶替**——那是「自证」，见 doc-audit / doc-gate 步的验证独立性红线）。
- **三方关系**：本子命令的差值是**切图包口径**（对照官方合成图）；doc-audit 步的拼装 diff 是**元素表口径**（对照页面 `效果图.png`）；两者都在 1.x 量级才算「文档 → 实机」这条链两头都对齐。

**停步语义**：`rc=0` 过门；`rc=1` 差值超线（**不过门不收工**，回到 build-doc / stage-assets 修坐标或素材后重跑）；`rc=2` 输入不可读（切图目录缺 manifest.json / 官方基准图不存在 / import_list.json 缺失）。

**策略：inspector（Designer 截图目检 + 串行协议）** —— **截图与读回只能由主 agent 的 MCP 客户端完成**（脚本调不到 MCP）。本策略给的是**时序协议、目检清单与停手条件**；结论写进 `project/inputs/mastergo-lvgl/verify-render-report.json` 的 inspect 节（与 render-diff 的合成差值同报告）。

**① 时序协议（必须按序，不可省步）**：

1. `switch_page` 到本页。
2. **等待 ≥ `10` 秒**（源实测 Designer 渲染延迟 ~9 秒：切页/写属性后画布要等约 9 秒才出新图）。
3. `get_current_page_screenshot()`。
4. **核对返回的 `pageId`/`pageName` 是否为本页**；不符则重试（最多 3 次）。
5. 对照 `project/inputs/mastergo-lvgl/staging/expected_composite.png` 逐区域目检。

> ⚠ 延迟期间的三个假象：GUI 画布停在旧帧、截图返回旧帧、`pageId` 可能与实际图像不一致（实测：switch_page 到 A 页成功，截图返回 B 页内容）。**这是延迟不是数据损坏**——不要因此重建页面/工程。连续多轮仍不符才怀疑并发/状态问题（见 ③）。

**② 目检清单**（`截图返回 300×176 缩略图（source: page_thumbnail），只做整体目检；像素级判定以合成差值为准`）：

- 无缺层（逐区域对照期望图，尤其小面积高对比文字——均值 diff 对它们不敏感，见 doc-audit 步）。
- 无错位（重点看装饰件/环/底栏分区）。
- 文本清晰、无截断/换行（"3.2"→"3."、时钟秒数换行到第二行都是宽度不足的典型）。
- 无滚动条（普通卡片/面板/页面/图表区/分组上出现滚动条 = 布局缺陷，修溢出或隐藏/禁用滚动）。
- 布局无溢出、无意外遮挡。

**③ 多会话并发症状与串行协议（强制）**：

**症状谱**（多会话同时驱动同一 Designer 时出现；**先排除 ~9s 渲染延迟**，那是最常见误判源）：

| 症状 | 表现 |
| --- | --- |
| 画布停在旧帧 | 切页后 canvas 未刷新 → **主因是渲染延迟，不是故障**；并发会叠加放大 |
| 元信息与帧不一致 | 截图返回的 `pageId` 与实际图像内容不是同一页 |
| bridge 超时 | `DESIGNER_BRIDGE_TIMEOUT`（~70s 无响应；进程存活、端口仍 LISTENING、连接停 CLOSE_WAIT） |
| 偶发 `NOT_IN_WORKSPACE` | 并发期偶发误报 |
| 建页瞬时态 | `add_page` 与"建组件"之间（1–2 分钟）组件树为空，用户会看到空页 |

**协议**：

1. **严格单会话串行**：同一时刻只允许 1 个会话操作 Designer；一屏的 `add_page + batch_update(建组件) + switch_page + 截图` 必须**同轮连续完成**，不与其他会话交错、不留中间窗口。
2. 多会话场景由**编排会话统一派窗口**；获窗口方在 <10 分钟内收工并回报。
3. 出现上述任何症状：**立即停一切 MCP 操作**，请用户在 Designer 里切页/重启工程验证，再决定是否重放。
4. 写前 `get_editor_state` 核对；`PAGE_NOT_FOUND` / `COMPONENT_NOT_FOUND` = 被撤销或并发冲突，按最新状态重建，**不要重试原操作**。

**④ 收工判据（三件套齐即可，不必强求高分辨率实机截图）**：

1. `add_component_tree` 全部成功（n/n）—— 见 `project/inputs/mastergo-lvgl/page-build-report.json` 的 `built_count == planned_count`；
2. 读回组件名/类型/坐标/尺寸**逐项与 manifest 一致** —— 同一报告的 `issue_count == 0`；
3. 当前页缩略图目检通过 + `pageId` 核对一致。

**停步语义**：三项任一不齐 → **不收工**（回到 build-page 步补建/重放，或按未决项交人裁决）；症状谱任一项出现 → 停 MCP 并请用户介入。

**post（后置门控）** —— 本步完成后确认**产出物**落盘；缺任 → 停步重做，不得自报完成：

```bash
for p in project/inputs/mastergo-lvgl/verify-render-report.json; do
  [ -e "$p" ] || { echo "post: 产物缺失 $p"; exit 1; }
done
echo "post: 产物就绪（1 项）"
```

**step 快照（全局回溯点）** —— post 通过后把**本步产物**单独提交并打快照 tag（幂等/非仓不停步；回溯用法见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/snapshot-git-checkpoint.py --trace-root project/traceability --stage mastergo-to-lvgl \
  --node verify-render --outputs "project/inputs/mastergo-lvgl/verify-render-report.json" --repo "" \
  --tag True --tag-prefix "yxspec"
```

**失败埋点（on-failure 协议）** —— 本步**任何失败先记 fault 再停步**（不记就停 = 丢现场；severity/字段纪律与可选参数见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/fault-capture.py record --trace-root project/traceability --stage mastergo-to-lvgl \
  --node verify-render --phase <gate|execute|post|dispatch|other> \
  --category <gate_missing_input|exec_error|post_missing_output|contract_mismatch|env_dep|prose_ambiguity|other> \
  --rc <失败命令退出码，机械抄> --repro "<可重放的失败命令行，机械抄>" \
  --evidence "<错误输出头几行/缺失路径，机械抄>"
```

> 本步收尾（台账/快照/埋点）按总纲「## 步协议」执行，收尾命令在同一轮响应中一并提交；未按协议收尾 = 本步未完成。
