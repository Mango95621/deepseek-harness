
> **本步原则**：零臆造：元素/坐标/字体取自已导出的 elements.json（真实节点），图片一律 `mg.exportAsync` 真实导出，禁用元素组装或手写顶替。切片名 = **MasterGo 图层名**（仅去非法字符），同屏重名按 `_2/_3` 消歧；**禁用按数组位置/枚举配图**，一律 `idx→file` 一一对应。导出缩放用 `constraint:{type:'SCALE', value:N}`（`scale:` 写法会抛错）。黄圈+数字标注（INSTANCE 名 `组件 NN`）是设计标注非真元素，必须在产物中剔除；隐藏/全透明元素由导出错误文本 `transparent or invisible` 确定性归类（不写进可视图面，留痕进 manifest）。A4 复核**任何差集 ≠ 0 即硬拦**：缺了就补导出/补拉，不得带缺放行（除非登记 UF/out_of_scope 且证据可追溯）；缺口 > 50% 另判 isUnit 折叠过重 → 逐屏缺口清单，不静默。A5 区域过滤与标注清理的两个启发式工具已由源 §6（2026-09-11 用户裁决）退役（元素集只含设计侧明确标注的 `qt_`），本步不跑启发式删元素；A5 余下的「按当前 idx 重建 `图片/.export.json`」由下游语料步的同源脚本承担。

## 会话台账（Step级）

**step 指标台账** —— post 通过后**必须**追加一行（append-only；停步也照记；字段纪律与可选参数见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/ledger-step.py --trace-root project/traceability --stage uiue-parse --node export-frames \
  --action "<策略标识，<capability>/<impl>>" \
  --in <输入规模> --out <产出规模> --skipped <跳过数> --retry <重试数> --error <失败数> \
  --summary "<一句话 + 关键计数>"
```

**gate（前置门控）** —— 本步开始前确认**所需输入**就绪；缺任 → 停步，不得自报完成：

```bash
for p in project/traceability/uiue-parse/corpus/prefix_tree.json project/traceability/uiue-parse/corpus/name_report.json project/traceability/uiue-parse/screens.json; do
  [ -e "$p" ] || { echo "gate: 输入缺失 $p"; exit 1; }
done
echo "gate: 输入就绪（3 项）"
```

**本步**：先真实导出（`**策略：api-export（A4 真实导出，脚本）** —— 一条命令跑完整轮导出（实测 88 屏全量十几分钟，`--enum-only` 约 1 分钟）：

```bash
node project/traceability/mounts/scripts/mg_exportapi.js --screens project/traceability/uiue-parse/screens.json --out project/traceability/uiue-parse/export \
  --cdp 9334 --file-id <credentials.json 的 file_id> --scale 2 \
  --hero-scale 1 --export-timeout 15000
```

- **效果图缺失不再静默**：任一屏整屏效果图导不出 → 逐屏打印原因、写入该屏 `elements.json` 的 `heroFailed`，**rc=5**（`--allow-no-hero` 才降级为告警，且须另登记 UF 豁免）。
- **超时/缺图的首要排查：页面可见性**。`document.visibilityState=hidden`（窗口被遮挡/最小化/后台）时渲染停摆，`exportAsync` 既不报错也不返回；切前台后同一屏 ~200ms 即导出（2026-10-23 实测）。脚本开跑前 `bringToFront` 并确认可见、每屏前复查，并用首屏整屏导出做**探针**——探针不通 **rc=6 立即中止**，不白等整轮超时。仍失败再重启 MasterGo（客户端/浏览器）后整轮重导。

产物（每屏一个目录 `export/<屏 nodeId 冒号转下划线>/`）：

| 件 | 口径 |
|---|---|
| `效果图.png` | 整屏效果图，`mg.exportAsync` 真实导出（**禁**元素组装替代；必要时 MasterGo 渲染抽检色差） |
| `图片/<图层名>.png` | 逐 `qt_` 元素切片，名 = MasterGo 图层名（仅去 `\/:*?"<>|`）；同屏重名 `_2/_3` |
| `elements.json` | 元素表（含 `idx→file`、真实坐标/尺寸/字体 7 字段），下游配图的**唯一依据** |

- **标注剔除**：黄圈+数字标注（INSTANCE 名 `组件 NN`）不入产物（不列 manifest/屏文档）。
- **隐藏图层一律不拉（2026-10-28）**：MasterGo 里 `isVisible === false` 的图层，自身或任一祖先隐藏，**整棵子树不拉**（不进 `elements`/`qtCount`/备注，不导切片）；屏本身或其祖先隐藏则**整屏不拉**（不建目录，写 `<out>/hidden_screens.json`）。留痕：`elements.json`/`manifest.json` 的 `skippedHidden[]`（name/type/nodeId/via，不计入 `qtCount`）。⚠ 可见性字段是 **`isVisible`**（MasterGo 插件 API 的 `visible` 恒为 `undefined`，实机 10.8 万节点实测）；旧做法只靠导出报错事后识别，对「祖先隐藏、子节点自身仍可见」不触发必漏。存量产物清理：`scripts/mg_purge_hidden.py --root <parsed_ui_ue> --export <新枚举目录> [--apply]`（默认 dry-run，按 nodeId 回收；`ue/`、`澄清/` 引用只报告不改）。
- **隐藏/全透明（兜底）**：导出仍抛 `transparent or invisible` 的元素归 `invisible`（留痕，不混进可视图面）。
- **超时/失败**：单元素导出超时归 `exportTimeout`，其它错误归 `exportFailed` 并带错误文本——两类都由下一步 `reconcile` 计进差集，**不得在此静默吞掉**。
- rc 语义：`2` 缺参 / `3` 无 `/file/` 页 / 其余非 0 停步报错。中途失败**不要**手工补写 elements.json；重跑本步即可（脚本按屏清目录重建，避免孤儿切片）。
- 若只要元素清单（不导图，用于 A3↔A4 等价性回归）：把 `enum_only` 拨为 true（出厂默认 false）。

> 幂等：同一屏目录先清后建 → 重复导出不产生「未被 manifest 引用的孤儿文件」。耗时较长属正常（逐元素真实导出），**不要**为省时间退化成只跑枚举。
`），再对元素树基准做差集复核与守门（`**策略：count-diff（A4 复核，脚本）** —— 差集是硬门：`rc=0` 才放行语料步。

```bash
python3 project/traceability/mounts/scripts/reconcile-count-diff.py --export project/traceability/uiue-parse/export --prefix-tree project/traceability/uiue-parse/corpus/prefix_tree.json \
  --name-report project/traceability/uiue-parse/corpus/name_report.json --report project/traceability/uiue-parse/export-reconcile.json \
  --gap-ratio 0.5 --screens project/traceability/uiue-parse/screens.json [--waiver project/traceability/uiue-parse/export-waiver.json] --json
```

- 基准按屏 **nodeId** 比对（`name_report.json` 的 `baseline_by_id`；交付名会因同名屏合并，不再用作比对键）；`--screens` 只复核本轮导出范围。
- 完整性按导出恒等式核账：`元素 = 切片 + TEXT + 隐藏 + 失败 + 超时`；**失败/超时/缺效果图必须在豁免清单里**，否则硬拦。豁免清单 `export-waiver.json`：`{type:'UF', evidence:[…], items:[{screenId:<屏 nodeId 冒号转下划线>, element:<元素名|效果图.png>, reason}]}`，须用户批准、证据可追溯。**屏外内容豁免（kind=offscreen，2026-10-27）**：滚动列表后续项、分页图标等设计本意超出 1024×600 的元素，导出器在 `elements.json` 标 `offscreen:true`（数据保留不删）；`mg_recheck` 对「屏外多余」仍硬拦，仅放行豁免清单里 `{kind:'offscreen', screenId, element, reason}` 已登记的条目，未登记的照拦。
- 元素树本就 0 个 `qt_` 的屏（组件切片帧）不算空屏。

判定（源 A4 复核口径，逐屏 + 汇总两级）：

| # | 判据 | 级别 | 不过的处置 |
|---|---|---|---|
| ① | 每屏导出元素数 = 元素树节点数（基准来自 `project/traceability/uiue-parse/corpus/name_report.json` 的 `baseline`） | **硬** | 差集 ≠ 0 即停步，列出缺失/冗余屏与条数——**禁**带缺放行 |
| ② | 缺口比例 > `0.5` 的屏 | 硬（另判） | 另判「isUnit 折叠过重」→ 输出逐屏缺口清单（交用户裁决），**不静默** |
| ③ | 每屏 `elements.json` 元素数 > 0 / 元素数 == PNG 切片数 / 引用可解析（`mg_checkcomplete` rc） | 硬 | 停步按脚本报告补导出（重跑导出步） |
| ④ | 屏外多余元素（屏界 0-1024x0-600）、缺失复检（`mg_recheck` rc） | 硬 | 停步列出屏与元素名 |
| ⑤ | 登记豁免（源口径逃生门：登记 `UF` / `out_of_scope` 且证据可追溯） | 软 | 允许带缺放行，但报告须逐条带上登记依据；**无登记的缺口一律硬拦** |

- 输出 `project/traceability/uiue-parse/export-reconcile.json`：逐屏 `{deliverable, baseline, exported, diff, ratio, verdict}` + 汇总计数 + 缺口清单（缺口屏待用户裁决，源 §7 完成定义第 2 项）。
- **不得**在本步手工编辑导出产物：缺口要么重跑导出修复，要么走登记豁免并留证据。
- 幂等：只读导出产物 + 覆盖写报告。

> 与下游的关系：本步报告是「本轮导出是否可信」的唯一机读凭据；语料步只消费通过差集的导出根。
`）。

**策略：api-export（A4 真实导出，脚本）** —— 一条命令跑完整轮导出（实测 88 屏全量十几分钟，`--enum-only` 约 1 分钟）：

```bash
node project/traceability/mounts/scripts/mg_exportapi.js --screens project/traceability/uiue-parse/screens.json --out project/traceability/uiue-parse/export \
  --cdp 9334 --file-id <credentials.json 的 file_id> --scale 2 \
  --hero-scale 1 --export-timeout 15000
```

- **效果图缺失不再静默**：任一屏整屏效果图导不出 → 逐屏打印原因、写入该屏 `elements.json` 的 `heroFailed`，**rc=5**（`--allow-no-hero` 才降级为告警，且须另登记 UF 豁免）。
- **超时/缺图的首要排查：页面可见性**。`document.visibilityState=hidden`（窗口被遮挡/最小化/后台）时渲染停摆，`exportAsync` 既不报错也不返回；切前台后同一屏 ~200ms 即导出（2026-10-23 实测）。脚本开跑前 `bringToFront` 并确认可见、每屏前复查，并用首屏整屏导出做**探针**——探针不通 **rc=6 立即中止**，不白等整轮超时。仍失败再重启 MasterGo（客户端/浏览器）后整轮重导。

产物（每屏一个目录 `export/<屏 nodeId 冒号转下划线>/`）：

| 件 | 口径 |
|---|---|
| `效果图.png` | 整屏效果图，`mg.exportAsync` 真实导出（**禁**元素组装替代；必要时 MasterGo 渲染抽检色差） |
| `图片/<图层名>.png` | 逐 `qt_` 元素切片，名 = MasterGo 图层名（仅去 `\/:*?"<>|`）；同屏重名 `_2/_3` |
| `elements.json` | 元素表（含 `idx→file`、真实坐标/尺寸/字体 7 字段），下游配图的**唯一依据** |

- **标注剔除**：黄圈+数字标注（INSTANCE 名 `组件 NN`）不入产物（不列 manifest/屏文档）。
- **隐藏图层一律不拉（2026-10-28）**：MasterGo 里 `isVisible === false` 的图层，自身或任一祖先隐藏，**整棵子树不拉**（不进 `elements`/`qtCount`/备注，不导切片）；屏本身或其祖先隐藏则**整屏不拉**（不建目录，写 `<out>/hidden_screens.json`）。留痕：`elements.json`/`manifest.json` 的 `skippedHidden[]`（name/type/nodeId/via，不计入 `qtCount`）。⚠ 可见性字段是 **`isVisible`**（MasterGo 插件 API 的 `visible` 恒为 `undefined`，实机 10.8 万节点实测）；旧做法只靠导出报错事后识别，对「祖先隐藏、子节点自身仍可见」不触发必漏。存量产物清理：`scripts/mg_purge_hidden.py --root <parsed_ui_ue> --export <新枚举目录> [--apply]`（默认 dry-run，按 nodeId 回收；`ue/`、`澄清/` 引用只报告不改）。
- **隐藏/全透明（兜底）**：导出仍抛 `transparent or invisible` 的元素归 `invisible`（留痕，不混进可视图面）。
- **超时/失败**：单元素导出超时归 `exportTimeout`，其它错误归 `exportFailed` 并带错误文本——两类都由下一步 `reconcile` 计进差集，**不得在此静默吞掉**。
- rc 语义：`2` 缺参 / `3` 无 `/file/` 页 / 其余非 0 停步报错。中途失败**不要**手工补写 elements.json；重跑本步即可（脚本按屏清目录重建，避免孤儿切片）。
- 若只要元素清单（不导图，用于 A3↔A4 等价性回归）：把 `enum_only` 拨为 true（出厂默认 false）。

> 幂等：同一屏目录先清后建 → 重复导出不产生「未被 manifest 引用的孤儿文件」。耗时较长属正常（逐元素真实导出），**不要**为省时间退化成只跑枚举。

**策略：count-diff（A4 复核，脚本）** —— 差集是硬门：`rc=0` 才放行语料步。

```bash
python3 project/traceability/mounts/scripts/reconcile-count-diff.py --export project/traceability/uiue-parse/export --prefix-tree project/traceability/uiue-parse/corpus/prefix_tree.json \
  --name-report project/traceability/uiue-parse/corpus/name_report.json --report project/traceability/uiue-parse/export-reconcile.json \
  --gap-ratio 0.5 --screens project/traceability/uiue-parse/screens.json [--waiver project/traceability/uiue-parse/export-waiver.json] --json
```

- 基准按屏 **nodeId** 比对（`name_report.json` 的 `baseline_by_id`；交付名会因同名屏合并，不再用作比对键）；`--screens` 只复核本轮导出范围。
- 完整性按导出恒等式核账：`元素 = 切片 + TEXT + 隐藏 + 失败 + 超时`；**失败/超时/缺效果图必须在豁免清单里**，否则硬拦。豁免清单 `export-waiver.json`：`{type:'UF', evidence:[…], items:[{screenId:<屏 nodeId 冒号转下划线>, element:<元素名|效果图.png>, reason}]}`，须用户批准、证据可追溯。**屏外内容豁免（kind=offscreen，2026-10-27）**：滚动列表后续项、分页图标等设计本意超出 1024×600 的元素，导出器在 `elements.json` 标 `offscreen:true`（数据保留不删）；`mg_recheck` 对「屏外多余」仍硬拦，仅放行豁免清单里 `{kind:'offscreen', screenId, element, reason}` 已登记的条目，未登记的照拦。
- 元素树本就 0 个 `qt_` 的屏（组件切片帧）不算空屏。

判定（源 A4 复核口径，逐屏 + 汇总两级）：

| # | 判据 | 级别 | 不过的处置 |
|---|---|---|---|
| ① | 每屏导出元素数 = 元素树节点数（基准来自 `project/traceability/uiue-parse/corpus/name_report.json` 的 `baseline`） | **硬** | 差集 ≠ 0 即停步，列出缺失/冗余屏与条数——**禁**带缺放行 |
| ② | 缺口比例 > `0.5` 的屏 | 硬（另判） | 另判「isUnit 折叠过重」→ 输出逐屏缺口清单（交用户裁决），**不静默** |
| ③ | 每屏 `elements.json` 元素数 > 0 / 元素数 == PNG 切片数 / 引用可解析（`mg_checkcomplete` rc） | 硬 | 停步按脚本报告补导出（重跑导出步） |
| ④ | 屏外多余元素（屏界 0-1024x0-600）、缺失复检（`mg_recheck` rc） | 硬 | 停步列出屏与元素名 |
| ⑤ | 登记豁免（源口径逃生门：登记 `UF` / `out_of_scope` 且证据可追溯） | 软 | 允许带缺放行，但报告须逐条带上登记依据；**无登记的缺口一律硬拦** |

- 输出 `project/traceability/uiue-parse/export-reconcile.json`：逐屏 `{deliverable, baseline, exported, diff, ratio, verdict}` + 汇总计数 + 缺口清单（缺口屏待用户裁决，源 §7 完成定义第 2 项）。
- **不得**在本步手工编辑导出产物：缺口要么重跑导出修复，要么走登记豁免并留证据。
- 幂等：只读导出产物 + 覆盖写报告。

> 与下游的关系：本步报告是「本轮导出是否可信」的唯一机读凭据；语料步只消费通过差集的导出根。

**post（后置门控）** —— 本步完成后确认**产出物**落盘；缺任 → 停步重做，不得自报完成：

```bash
for p in project/traceability/uiue-parse/export-reconcile.json project/traceability/uiue-parse/export; do
  [ -e "$p" ] || { echo "post: 产物缺失 $p"; exit 1; }
done
echo "post: 产物就绪（2 项）"
```

**step 快照（全局回溯点）** —— post 通过后把**本步产物**单独提交并打快照 tag（幂等/非仓不停步；回溯用法见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/snapshot-git-checkpoint.py --trace-root project/traceability --stage uiue-parse \
  --node export-frames --outputs "project/traceability/uiue-parse/export-reconcile.json project/traceability/uiue-parse/export" --repo "" \
  --tag true --tag-prefix "yxspec"
```

**失败埋点（on-failure 协议）** —— 本步**任何失败先记 fault 再停步**（不记就停 = 丢现场；severity/字段纪律与可选参数见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/fault-capture.py record --trace-root project/traceability --stage uiue-parse \
  --node export-frames --phase <gate|execute|post|dispatch|other> \
  --category <gate_missing_input|exec_error|post_missing_output|contract_mismatch|env_dep|prose_ambiguity|other> \
  --rc <失败命令退出码，机械抄> --repro "<可重放的失败命令行，机械抄>" \
  --evidence "<错误输出头几行/缺失路径，机械抄>"
```

> 本步收尾（台账/快照/埋点）按总纲「## 步协议」执行，收尾命令在同一轮响应中一并提交；未按协议收尾 = 本步未完成。

## 附：变体状态图补导（可选，Step 5 之后任何时点可跑；2026-10-27）

导出器只导每个元素**当前帧显示的状态**；变体集合里其它状态（`_s` 选中态 / `_p` 按下态 / `disabled` 等）若在设计稿里从未作为「本帧」出现，就没有图。MasterGo 里每个状态是集合（COMPONENT_SET，多在「切图」页）下一个独立组件节点，可直接导出：

```bash
node scripts/mg_export_variants.js --export project/traceability/uiue-parse/export --out project/inputs/parsed_ui_ue/variants --cdp 9334 --scale 2
python3 scripts/variants_link.py --root project/inputs/parsed_ui_ue
```

- 产物 `parsed_ui_ue/variants/<集合>/<状态>.png` + `variants/variants.json`；`variants_link.py` 把路径写回各屏 manifest 的 `variant.images`，设计稿引用但集合里没有对应节点的取值记在 `variant.images_missing`（设计侧补，如复制组件后没改名）。
- 只改 manifest 的 `variant` 子字段，不动 ue/；幂等。窗口须在前台可见。
