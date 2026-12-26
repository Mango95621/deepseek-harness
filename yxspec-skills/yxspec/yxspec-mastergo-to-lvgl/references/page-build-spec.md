# 建页与 Designer 工程规则（源 §3 步骤 4 / §8.6 / §8.14 / §8.20 / §8.31 收编）

> 本文件是 build-page 步的规则型附件。直接操作 Designer 的通用规范（页面/组件/布局/样式/事件/动画/i18n/38 类控件/视觉质量门）见同 cell 的 `designer-operation-spec.md` 与 `beken-lvgl-ui-designer/`（**按需读**）。

---

## 1 按 z 序建页（源 §3 步骤 4）

用 **一个 `batch_update`** 承载单页全部组件（多页严禁合并进一个 batch）：

- 每层一个操作：`{"type":"add_component_tree","tree":{"componentType":"image","name":"img_<素材名>","x":<1x>,"y":<1x>,"properties":{"width":<w>,"height":<h>,"img_path":"<asset>.png"}}}`。
- **操作数组顺序 = z 序**（先背景后前景，后添加者在上）。
- 全部为页面根组件（image 不允许子组件），扁平结构。`add_component_tree` 的 `children` 会真正嵌成子组件；`image` 带 children 报 `PARENT_NOT_ALLOWED`。
- 命名取"层名"而非"素材名"：去重层（`dup_of` 非空）的组件名仍用自身层名，`img_path` 指向被复用的唯一素材。
- 产物在 payload ≤256KB、~45s 预算内（47 层实测 8.7KB / 47/47 成功）；若返回 `timedOut`/`BATCH_PARTIAL_TIMEOUT`，从 `pendingFrom` 续发新 batch。

---

## 2 Designer 实机还原的工程规则（源 §8.6）

- **文本 label 宽度**：必须比设计稿紧框宽 **1.6–2×**（理由见 text-mode 策略）。
- **`font_family` 必须显式设** `montserrat`：不设时 `font_size` 不生效（字形偏小）。
- **`text_align` 值必须大写**：`CENTER`/`LEFT`/`RIGHT`（小写报 `INVALID_OPTION_VALUE`）。
- **`digitalclock`**：`initial_time`/`show_second`/`use_ampm` 是 **properties** 不是 extraData（`EXTRA_DATA_NOT_SUPPORTED`）。
- **`long_mode` 不是 label 样式**（styles 列表无此项），靠加宽避免换行。
- **不透明裁切件会盖住底层**（黑带/遮挡文字）→ 一律亮度→alpha 透明化（design-crop 规则）。
- **`create_image_asset` 同名不覆盖**：自动加 `_copy` 后缀，组件 `img_path` 必须用返回的 `assetName`。
- **JPEG 内容不能起 `.png` 名**：报 `INVALID_PNG`，先真转 PNG。
- **组件插入顺序 = z 序**：MCP 只能追加到顶层；需插到中间用 `move_component`（newIndex=目标位置）。
- **Designer 可能被人工同时编辑**（删组件/撤销）：每轮批量改前先 `get_editor_state` 核对组件是否仍在，`delete_component` 报 `COMPONENT_NOT_FOUND` 说明已被人工删/撤销——按最新状态重建，不要重试原操作。
- **@2x 切片由宿主工具暂存（`yxspec_mastergo_staging_mastergo` / `yxspec_mastergo_stage_mastergo_assets`）用 sharp 缩到 1x**，入库 target 必须与最终 PNG 尺寸完全一致。

---

## 3 实机对照口径（源 §8.14）

0. **⚠ Designer 渲染有 ~9 秒延迟**：切页 / 写属性后**画布要等约 9 秒才出新图**。期间：GUI 画布停在旧帧、`get_current_page_screenshot` 返回旧帧且 `pageId` 可能与实际图像不一致（实测：switch_page 到 A 页成功，截图返回 B 页内容）。**这是延迟不是数据损坏**——不要因此重建页面/工程。**协议**：切页或写属性后 **等待 ≥10 秒**再截图；截图后核对 `pageId` + 目检内容，不符则再等再取（重试 2–3 次）；连续多轮仍不符才怀疑并发/状态问题。
1. **截图返回的是「当前页」渲染缩略图（300×176，`source: page_thumbnail`）**，它确实随页切换；多会话共用同一 Designer 工程时，**别会话切页会让你拿到别人的页**——协议：① `switch_page` 到本页 → ② 截图 → ③ **核对返回的 `pageId`/`pageName` 是否为本页**，不符则重试（或串行窗口）。缩略图分辨率低，只做**整体目检**（缺层/错位/接缝）；像素级判定仍以拼装 diff + 读回组件属性为准。
2. **建页证据链（推荐三件套）**：`add_component_tree` 全部成功（n/n）+ `get_editor_state` 读回组件名/类型/坐标/尺寸**逐项与 manifest 一致** + 当前页缩略图目检。三件齐即可收工，不必强求高分辨率实机截图。
3. **扁平摆放（每层一个不带 children 的 add_component_tree，同批发出）时，调用顺序即 z 序**。
4. **文字层独立核验口径**（有产品字体时）：**字号用扫掠确认**（试多个字号取墨迹最接近者）、**内容用字距确认**（同文案多实例墨迹宽/字数比一致）；摆放用 ±3px 二维搜索。残留像素差 = 设计字体 vs 产品字体字形差 + 抗锯齿，**不是文档缺陷**，在报告中单列。

---

## 4 大批量建页的规模与超时处置（源 §8.20）

- **单批组件数建议 ≤40**：实测 39 组件一批成功；**41 组件一批触发 `DESIGNER_BRIDGE_TIMEOUT`（70s）**。
- **⚠ 超时 ≠ 失败**：本次超时的那一批**实际已全部执行**（读回核实 80/80 组件齐全）。**超时后必须先 `get_page_tree` 读回核实**，按缺失项补建；**直接重发整批会重复创建同组件**（Designer 允许同名重复，页面会叠出一堆同名层）。
- 建页流程定式：`add_page`（单独一批，不能与更新页同批）→ 组件分 2–3 批（每批 ≤40）→ 读回核实组件数与属性 → `switch_page` → 等 ≥10s → 截图核对 `pageId`。
- 中文文本用 `label` + 内置中文字体（Designer 在设置中文 text 时自动切换）；字号按中文口径（框宽÷字数）。

---

## 5 Designer MCP 的静默坑（源 §8.31，全部靠 `createdCount` 判）

| 坑 | 症状 | 判据 / 处置 |
| --- | --- | --- |
| **`img_path` 放错层级** | 放到 `tree` 层而非 `properties` 里 → **返回 `ok:true` 不报错**，38 张无源图叠成**整屏白**（均值误差 224.9） | **图片 `createdCount` 应为 4**（add + width + height + img_path），为 **3** 就是丢了 img_path；label 应为 7 |
| **批次打到"当前页"** | `batch_update` 无页面参数，误建到别的页（报 `DUPLICATE_COMPONENT_NAME`） | 建页后先 `switch_page`，或给每个 op 带 `pageId` |
| **一次只能建一个页面** | `[add_page A, add_page B, add_page C]` 被 `BATCH_UPDATE_MULTI_PAGE_FORBIDDEN` **整体拒绝**（报 `pageCreationCount:3` 但**一页都没建**） | `[{add_page, ref:"pg1"}, {switch_page, pageRef:"pg1"}]`，**一页一批次** |
| **label 不吃 width/height** | `add_component_tree` 建 label 时尺寸回落到 60×20 → 文字被裁 | 同批次后面跟 `update_component` 补几何；**图片无此问题** |
| **`name` 不可改** | `update_component(name=...)` → `UNSUPPORTED_SCHEMA_FIELD_SKIPPED` | 命名一次到位；改名需删了重建（丢 z 序） |
| **缩略图滞后** | 改完立刻量读到旧值 | 先 `get_current_page_screenshot` 强制刷新，或核对文件 mtime；**仅 `switch_page` 不刷新缩略图** |

补充：

- `styles` 里的 `part`/`state` 可省略（默认 main/default），省约 30% 字节。
- `create_image_asset` 需要**Windows 侧可访问的绝对路径**（WSL 的 `/tmp` 不行），且 `targetWidth/Height` 必须与最终 PNG 尺寸**完全一致**。
- 中文字符串会触发 `autoChineseFont` 自动换字体，**必须紧跟着用 styles 显式设回** `font_family`。
- 页面必须先 `add_page` 才存在；`switch_page` 到不存在的页报 `PAGE_NOT_FOUND` 并列出 `availablePages`。
