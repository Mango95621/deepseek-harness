
> **本步原则**：一次 batch_update 只写一个页面（多页严禁合并进一个 batch——`BATCH_UPDATE_MULTI_PAGE_FORBIDDEN` 会整体拒绝，一页都不建）；`batch_update` 无页面参数，建页后先 switch_page 或给每个 op 带 pageId。操作数组顺序 = z 序（先背景后前景，后添加者在上）；image 不允许子组件（`PARENT_NOT_ALLOWED`）。超时 ≠ 失败——先 get_page_tree 读回核实，按缺失项补建；**直接重发整批会重复创建同名组件**。组件名/素材名从建页计划机械生成（页内唯一、ASCII），**不许随手起名**——它们就是导出代码与 UE 逻辑层的对接标识。每轮改完必须提醒用户在 Designer 点保存（AI 改动是事务性的，用户放弃则组件全没，素材库不受影响）。Designer 渲染有 ~9 秒延迟：切页/写属性后画布要等约 9 秒才出新图，期间截图可能返回旧帧且 pageId 与实际图像不一致——**这是延迟不是数据损坏**，不要因此重建页面/工程。

## 会话台账（Step级）

**step 指标台账** —— post 通过后**必须**追加一行（append-only；停步也照记；字段纪律与可选参数见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/ledger-step.py --trace-root project/traceability --stage mastergo-to-lvgl --node build-page \
  --action "<策略标识，<capability>/<impl>>" \
  --in <输入规模> --out <产出规模> --skipped <跳过数> --retry <重试数> --error <失败数> \
  --summary "<一句话 + 关键计数>"
```

**gate（前置门控）** —— 本步开始前确认**所需输入**就绪；缺任 → 停步，不得自报完成：

```bash
for p in project/inputs/parsed_ui_ue/ui-v4 project/inputs/mastergo-lvgl/asset-import-log.json; do
  [ -e "$p" ] || { echo "gate: 输入缺失 $p"; exit 1; }
done
echo "gate: 输入就绪（2 项）"
```

**策略：mcp-batch（按 z 序建页）** —— 两条子命令：`plan`（脚本产计划，z 序与 `img_path` 定死）与 `record`（脚本对账）；**`batch_update` 的发出由主 agent 的 MCP 客户端完成**。工程规则见 `project/traceability/mounts/references/page-build-spec.md`；直接操作 Designer 的通用规范（页面/组件/布局/样式/事件/动画/i18n/38 类控件）见 `project/traceability/mounts/references/designer-operation-spec.md` 与 `project/traceability/mounts/references`（**按需读**，不要整库加载）。

**① 生成建页计划**：

```bash
python3 project/traceability/mounts/scripts/page-build-mcp-batch.py plan --manifest project/inputs/parsed_ui_ue/ui-v4/<域>/<屏>/manifest.json \
  --log project/inputs/mastergo-lvgl/asset-import-log.json --name-prefix "" \
  --max-ops 40 --out project/traceability/invocations/mastergo-to-lvgl/build-plan.json --json
```

产出每层一条 `add_component_tree`（`componentType: image`、`name: img_<层名 ASCII 化>`、1x 坐标、`properties.{width,height,img_path}`），**操作数组顺序 = z 序**；`img_path` 取 `project/inputs/mastergo-lvgl/asset-import-log.json` 的 `z_to_asset[z].assetName`（**不许按计划名猜**）；按 `--max-ops` 切批并给每批载荷预估 KB。

**② 发出（MCP，由主 agent 执行）** —— 定式流程：

1. `add_page`（**单独一批**，不能与更新页同批；一次只能建一个页面，多页分多次）。
2. 组件**分 2–3 批**（每批 ≤ `40`）发出 `batch_update`——**每个 op 一个不带 `children` 的 `add_component_tree`；调用顺序即 z 序**（`image` 不允许子组件，带 children 报 `PARENT_NOT_ALLOWED`）。
3. 读回核实（`get_page_tree` / `get_editor_state`）组件数与属性。
4. `switch_page` → 等 **≥ `10` 秒** → 截图核对 `pageId`。

**批次预算与超时处置**：源实测 **39 组件一批成功；41 组件一批触发 `DESIGNER_BRIDGE_TIMEOUT`（70s）**。⚠ **超时 ≠ 失败**——那次超时的批次**实际已全部执行**（读回核实齐全）。**超时后必须先读回核实，按缺失项补建；直接重发整批会重复创建同名组件**（Designer 允许同名重复，页面会叠出一堆同名层）。返回 `timedOut`/`BATCH_PARTIAL_TIMEOUT` 时从 `pendingFrom` 续发新批。

**③ 对账**：

```bash
python3 project/traceability/mounts/scripts/page-build-mcp-batch.py record --manifest project/inputs/parsed_ui_ue/ui-v4/<域>/<屏>/manifest.json \
  --calls project/traceability/invocations/mastergo-to-lvgl/mcp-build-calls.json --readback project/traceability/invocations/mastergo-to-lvgl/mcp-build-readback.json \
  --name-prefix "" --out project/inputs/mastergo-lvgl/page-build-report.json --json
```

查四项：① 建页成功数 = 计划层数；② 读回组件名/类型/坐标/尺寸**逐项与 manifest 一致**；③ `createdCount` 期望值（**图片 4** = add + width + height + img_path，为 3 就是 `img_path` 丢到了 `tree` 层而非 `properties`——返回 `ok:true` 不报错，38 张无源图叠成整屏白；label 为 7）；④ 组件名 ASCII 合规。**建页证据链三件套**：`add_component_tree` 全部成功（n/n）+ 读回逐项与 manifest 一致 + 当前页缩略图目检——三件齐即可收工，不必强求高分辨率实机截图。

**④ 收尾（必做）**：提醒用户在 Designer **点保存**——AI 改动是事务性的，用户点「放弃」或未保存关工程，组件全没（实测发生过，按本策略重放即可恢复，素材库不受影响）。多页任务换下一个切图目录，从 stage-assets 步重跑（素材库为项目级，同一 `.bkprj` 内跨页去重自动生效）。

**停步语义**：`plan` rc=0 生成 / rc=2 manifest 不可读；`record` rc=0 四项全过 / rc=1 有 issue（**逐条修完重跑**，不要带着 issue 进 verify-render）/ rc=2 输入不可读。遇 `NO_PROJECT_OPEN` / `NOT_IN_WORKSPACE` / `AI_WORKSPACE_PATH_REQUIRED` / `AI_WORKSPACE_MISMATCH`：**立即停下告知用户，不盲试**。`PAGE_NOT_FOUND` / `COMPONENT_NOT_FOUND` 说明被撤销或并发冲突——按最新状态重建，**不要重试原操作**（每轮写前先 `get_editor_state` 核对组件是否仍在）。

**并发与延迟（两个误判源）**：① **~9 秒渲染延迟**——切页/写属性后画布要等约 9 秒才出新图，期间 `get_current_page_screenshot` 可能返回旧帧且 `pageId` 与实际图像不一致（实测：switch_page 到 A 页成功，截图返回 B 页内容）。**这是延迟不是数据损坏**——不要因此重建页面/工程；协议是等待 ≥10 秒再截图、核对 `pageId` + 目检、不符再等再取（重试 2–3 次）。② `batch_update` **无页面参数**，多会话共用同一 Designer 时可能建到别人的页（报 `DUPLICATE_COMPONENT_NAME`）——建页后先 `switch_page`，或给每个 op 带 `pageId`。

**策略：dual（文本类元素双模式）** —— 时间与数字文本（时钟、里程、挡位字母等）两种模式，**按用户要求选一次**（`sprite` = `sprite` 贴图 / `widget` 文本控件）：换绑定即换模式，不是运行时判定。

| 模式 | 做法 | 适用 |
| --- | --- | --- |
| **贴图（默认，`sprite`）** | 文本也是 image 组件（切图即所见） | 要求与原稿 100% 一致；数据静态展示 |
| **文本控件（`widget`）** | 时钟用 `digitalclock`，其余用 `label` | 数据要动态刷新 |

**文本控件模式规范（实测有效）**：

- `digitalclock`：`initial_time:"HH:MM:SS"`、`show_second:false`、`use_ampm:false`（24h 制）。这三个是 **properties 不是 extraData**（传 extraData 报 `EXTRA_DATA_NOT_SUPPORTED`）；走 `update_component` 的 `properties` 传入。
- `label`：`text`、`long_mode:"CLIP"`；样式 `font_size`、`text_color`（数值白 `#FFFFFF`、单位灰 `#8C8C8C`、标题浅灰 `#DDDDDD`）、`text_align`。**`long_mode` 不是 label 样式**（styles 列表无此项），靠加宽避免换行即可。
- `text_align` 值**必须大写**（`CENTER`/`LEFT`/`RIGHT`；小写报 `INVALID_OPTION_VALUE`）。`font_family` **必须显式设** `montserrat`：不设时 `font_size` 不生效（字形偏小）。
- **字体只有 `montserrat` 可安全用于英文/数字**；内置 `alibaba_puhuiti` 字符集不全（大字号 P/部分数字渲染成异形字，实测），**不要用它做英文/数字**。两内置字体与原稿窄体字均有字形差异——这正是文本类元素默认走贴图的原因。
- **`font_size` 上限 `160`**（MCP 写入的硬约束；更大字号走图片件）。
- **MCP 无法导入外部 TTF**。自定义字体须在 Designer「素材 → 字体」标签页导入；把 TTF 拷进 `resources/fonts/` 不会被运行中的 Designer 识别。字体导入成功后再切文本控件。
- **切换是可逆的**：删控件 + 按原坐标重建 image（或反向），素材名不变。

**字号估算：中文与拉丁算法不同（实测）**：

- **拉丁/数字**：`font_size ≈ 内容高 ÷ 0.72`（如数字高 22px → size 30；P 挡高 106px → size 150）。
- **中文**：`font_size ≈ 设计框宽 ÷ 字数`（中文全角，一字≈一字号宽）；若按「高÷0.72」算会**偏大 50%+ → 文本截断**（实测：14 字提示框宽 392 → 正确字号 28，误用 44 导致只渲染出 9 字）。
- **控件框尺寸仍须留余量**（中文：框宽 ≥ 字号×字数×`1.05`，框高 ≥ 字号×`1.25`），控件位置按**视觉中心**对齐设计框中心。
- **`label` 框宽须比设计稿紧框宽宽 `1.6`–`2.0` 倍**：montserrat 等可用字体比设计字体宽，按设计框宽会截断/换行（"3.2"→"3."、时钟秒数换行到第二行）。加宽时保持视觉中心/对齐边不变（`CENTER` 对齐左右对称扩，`LEFT`/`RIGHT` 只扩另一侧）。

**设计内分支的落位**：模式是**绑定决策**（`step.yaml` 的 `strategies: [text-mode:dual]` 或 `yxspec.json overrides` 改 `mode`），不设判定步；本命令的流程图因此**无分支节点**。

**post（后置门控）** —— 本步完成后确认**产出物**落盘；缺任 → 停步重做，不得自报完成：

```bash
for p in project/traceability/invocations/mastergo-to-lvgl/build-plan.json project/inputs/mastergo-lvgl/page-build-report.json; do
  [ -e "$p" ] || { echo "post: 产物缺失 $p"; exit 1; }
done
echo "post: 产物就绪（2 项）"
```

**step 快照（全局回溯点）** —— post 通过后把**本步产物**单独提交并打快照 tag（幂等/非仓不停步；回溯用法见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/snapshot-git-checkpoint.py --trace-root project/traceability --stage mastergo-to-lvgl \
  --node build-page --outputs "project/traceability/invocations/mastergo-to-lvgl/build-plan.json project/inputs/mastergo-lvgl/page-build-report.json" --repo "" \
  --tag True --tag-prefix "yxspec"
```

**失败埋点（on-failure 协议）** —— 本步**任何失败先记 fault 再停步**（不记就停 = 丢现场；severity/字段纪律与可选参数见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/fault-capture.py record --trace-root project/traceability --stage mastergo-to-lvgl \
  --node build-page --phase <gate|execute|post|dispatch|other> \
  --category <gate_missing_input|exec_error|post_missing_output|contract_mismatch|env_dep|prose_ambiguity|other> \
  --rc <失败命令退出码，机械抄> --repro "<可重放的失败命令行，机械抄>" \
  --evidence "<错误输出头几行/缺失路径，机械抄>"
```

> 本步收尾（台账/快照/埋点）按总纲「## 步协议」执行，收尾命令在同一轮响应中一并提交；未按协议收尾 = 本步未完成。
