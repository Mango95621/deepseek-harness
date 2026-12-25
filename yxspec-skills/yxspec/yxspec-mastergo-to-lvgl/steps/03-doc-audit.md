
> **本步原则**：均值 diff 不作齐全性判据——局部丢元素会被整图平均稀释（实测 8 个元素整块消失仍只有 3.376/255，低于 ≤8 验收线而被放行），必须配元素级清单校验（缺失计数 / 白名单 / 逐元素 / 覆盖缺口）。三类校验互补缺一不可——只验合法性会漏掉坐标错、只验聚合一致性会漏掉局部丢失、只验逐元素定位会漏掉整体色调/素材错版。本步只做**逐项定位与报数**，不判负、不设验收线——验收结论的唯一源是 doc-gate 步；报告里出现「✅/通过」而无对应门控证据即属伪造验证结论。素材取自效果图的屏，其拼装 diff 不构成独立验证，必须在报告里分区报数（结构装饰区 / 文字区）并注明。

## 会话台账（Step级）

**step 指标台账** —— post 通过后**必须**追加一行（append-only；停步也照记；字段纪律与可选参数见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/ledger-step.py --trace-root project/traceability --stage mastergo-to-lvgl --node doc-audit \
  --action "<策略标识，<capability>/<impl>>" \
  --in <输入规模> --out <产出规模> --skipped <跳过数> --retry <重试数> --error <失败数> \
  --summary "<一句话 + 关键计数>"
```

**gate（前置门控）** —— 本步开始前确认**所需输入**就绪；缺任 → 停步，不得自报完成：

```bash
for p in project/inputs/parsed_ui_ue/ui-v4; do
  [ -e "$p" ] || { echo "gate: 输入缺失 $p"; exit 1; }
done
echo "gate: 输入就绪（1 项）"
```

**策略：uiue（文档健康检查 + 拼装预检，脚本）** —— 一条命令两件事：`check`（合法性）与 `assemble/diff`（聚合一致性）。判据、基线数值与踩坑见 `project/traceability/mounts/references/audit-criteria.md`。

```bash
python3 project/traceability/mounts/scripts/docverify-uiue.py verify --page project/inputs/parsed_ui_ue/ui-v4/<域>/<屏> \
  --ui-root project/inputs/parsed_ui_ue/ui-v4 --expect "效果图" \
  --mode all --font "" \
  --out "" \
  --index project/inputs/mastergo-lvgl/audit/audit-report.json --json
```

**① 健康检查（`--mode check`）** —— 逐条列出：**断链**（`file` 在页面目录与 ui 根目录两种基准下都解析不到）、**重名**（LVGL 组件名必须页内唯一）、**尺寸**（声明 w/h vs 实际 PNG 的 1x/2x 对应，容忍 @2x 的 ±1 取整）、**越界**（按 `manifest.canvas` 判，不是硬编码画布）、**z 序**（首项非 1 或存在重复 z）。

**② 拼装预检（`--mode assemble|diff|all`）** —— 按 manifest z 序合成期望图，与 `效果图` 做**块级 diff**：差异按 32px 网格归类，**仅文本元素覆盖的热区记「文本预期差异」**，其余记「真实差异」——文本未渲染不污染判定。产物落 `_verify/`（或 ``）：`composite.png` / `diff_heat.png` / `report.md` / `blocks.json`（可机读续处理），并由 `--index` 汇总逐屏判定与计数。

- **`stats` 分区口径（必读）**：报告带 `mean_struct`（结构区，**扣掉文字区与排除区**）/ `mean_text` / `text_frac` / `mean_excl` / `excl_frac` / `resample`。**文字区因设计字体与渲染字体字形差必然有残差，单列报数、不设线**；**结构区才是「元素表能否忠实复现设计稿」的判据**。文字（含中文）一律以设计切片交付的屏，文字区为空 → 结构区 ≡ 全图。
- **排除区**：`manifest.gate.exclude` 与 `annotation_layer[].mask`（设计稿批注圆圈等）的像素**不计入结构区**，单列 `mean_excl` 报数——否则等于拿设计稿自己的批注去判文档缺陷。`mean_all` **不受排除影响**（保持与历史数值可比）。
- **重采样是验证器依赖**：`resample` 固定 **LANCZOS** 并随数值一并记入——**脱离滤波器的 diff 数值无意义**；同一 manifest 只换滤波器，结构区摆动 0.6–0.8/255，与本指标要分辨的"I 好屏 vs 超线"同量级。**不要为了让数字更好看换滤波器**。
- **低分辨率缩略图**（Designer 返回 300×176）只做整体目检，像素级判定仍以本策略的拼装 diff 与读回属性为准。

**③ 分区报数（素材取自效果图时必须做）**：一旦某屏大量使用 design-crop，其拼装 diff **不构成独立验证**——报告须分区报数（结构装饰区 / 文字区分开），验收线：非文字区 ≤2/255，有中文字体渲染的屏整体 ≤8/255 且文字区单列；并在验证记录里注明「该屏 diff 不构成独立验证」。

**停步语义**：`rc=0` 全部目标屏跑完（**不代表通过**——本策略只报数不判负，通过与否由 doc-gate 步的门控裁决）；`rc=2` 输入不可读（屏目录缺 manifest.json / 效果图不可读 / `--ui-root` 不存在）。**本策略不得向 UI md 或任何交付文档写入"✅/0 热区块"这类无门控证据的结论。**

**策略：five-checks（元素级五类检查，脚本）** —— 一个 CLI 五个子命令。判据、试点基线数值与 v3→v4 踩坑见 `project/traceability/mounts/references/audit-criteria.md`。**判负级别已分层**（源原文口径）：`visibility` / `geometry` 是**硬项**（有发现项 rc=1）；`locate` / `redundancy` / `gap` / `ink` 是**提示项**（rc 恒 0，发现项进 payload，由人裁决）。

**① 状态白名单一致性（`visibility`）** —— 拼装器用 `state-visibility.json` 的 `visible[].z` 过滤元素（**按 z 不按名**）。凡回写过 manifest 并重编号 z 的屏，白名单必须**同批重生成**，否则静默失配：

```bash
python3 project/traceability/mounts/scripts/element-audit-five-checks.py visibility --ui-root project/inputs/parsed_ui_ue/ui-v4 \
  --tol-ratio 0.3 --index project/inputs/mastergo-lvgl/audit/element-audit.json --json
```

| 判定 | 含义 | 处置 |
| --- | --- | --- |
| `OK` | 死编号 0 且快照一致 | — |
| `DRIFT` | 死编号 0，仅 `name`/`file` 快照过期（文本去重后缀、符号规范化、措辞变更） | **可不改**——过滤行为正确，只是留痕过期 |
| `BROKEN` | **死编号占比 > `--tol-ratio`** | **必须按当前 manifest 重生成**（回到 build-doc 步，以白名单留存的 `ue_visible_coords` 为语义源、按同一匹配判据重建；整屏底图强制可见并在 `manual_fix` 留痕；旧文件另存 `.v3.bak`） |

**为何需要它（实测代价）**：某屏白名单停在旧编号（21 条中 18 条死编号），11 个元素**只拼出 3 个**——标题/ETA/电流/功率共 8 个被静默滤掉，而**均值门控仍显示 3.376/255，低于 ≤8 验收线**（丢的是小面积高对比文字，被整图平均稀释）。→ **均值 diff 对「局部元素整块丢失」不敏感**，必须配元素级清单校验。

**② 逐元素坐标（`geometry`：效果图真值模板匹配；`locate`：FFT 定位一致性）** —— `uiue_verify check` 只验坐标的**合法性**（尺寸/越界/z 序/重名），拼装 diff 又是**聚合均值**，都不验**正确性**；这两个子命令做**逐元素**直接校验，真值 = 效果图：

```bash
python3 project/traceability/mounts/scripts/element-audit-five-checks.py geometry --page project/inputs/parsed_ui_ue/ui-v4/<域>/<屏> \
  --ui-root project/inputs/parsed_ui_ue/ui-v4 --expect "效果图" \
  --radius 40 --tol-pos 3.0 \
  --min-gain 2.0 --max-elem-pct 60 \
  --index project/inputs/mastergo-lvgl/audit/element-audit.json --json

python3 project/traceability/mounts/scripts/element-audit-five-checks.py locate --page <屏目录> [--page <屏目录> ...] \
  --search 72 --tol 8 \
  --index project/inputs/mastergo-lvgl/audit/element-audit.json --json
```

检查项（`geometry`）：① **模板匹配定位**（切片在声明位置 ±radius 内粗到细滑动，取 fit 最小处 = 真实落点）——抓声明坐标与设计帧不符；② **ink bbox 复核**（TEXT 元素在效果图声明框内按阈值取墨迹 bbox，与声明框比位置/尺寸）——抓文字框错位/尺寸不符；③ **逐元素残差归属**（拼装 vs 效果图的差异按元素 bbox 归类）——图片元素全 0 而总残差高 ⇒ 问题在文字。

两个必须知道的实现要点：**半透明切片必须按 alpha 合成后再比**（切片的 RGB 是未合成原色，直接比会得到巨大假差异——实测 fit 虚高到 161，按 `expected = bg·(1−a) + rgb·a` 合成后降到 0.25）；**低对比元素要加置信度门控**（仅当 `fit@实测` 比 `fit@声明` 至少好 `--min-gain` 才判定，否则报「低对比，Δ 不可信」而**不判负**）。`Δ=(0,0)` 是**落点被证实**的成功信号，直接判 ✅（旧版把它一并判成「低对比」是错的——52 元素里 50 个报 ⚠，等于把唯一的成功信号也吞了）。

**③ 元素表冗余粗筛（`redundancy`，仅提示）** —— 设计稿复制粘贴残留的重复图层渲染即重影：

```bash
python3 project/traceability/mounts/scripts/element-audit-five-checks.py redundancy --page <屏目录> [...] --ui-root project/inputs/parsed_ui_ue/ui-v4 \
  --iou 0.4 --diff 15.0 \
  --index project/inputs/mastergo-lvgl/audit/element-audit.json --json
```

⚠ **本子命令只做粗筛**：若某屏素材全部取自同一张效果图，则任意两个 bbox 重叠的元素在重叠区**内容必然相同**，「内容差 ≈ 0」不构成冗余证据。**判据是 IoU + 语义**（同形两行/两处、同中心多层），最终由人判定。三类冗余：A 全屏层自叠（本质是底图取错，处置见 doc-gate 步检查 7）、B 同位分层残留（**一律压成一整图**——与「设计原生分组」一致，拆层的实机后果是接缝与互相加重）、C 复制粘贴层（**保留与同族其他屏一致的那一份**）。**⚠ 不重排 z**（白名单按 z 匹配），删除后 z 留缺号，语义 = 「已剔除的冗余重复层」，并在 manifest 写 `redundancy_note`。

**④ 覆盖缺口（`gap`，漏元素探测器）** —— 全屏底图会把所有内容"吞"进自己的 bbox，使覆盖率恒为 0；剔除**真·全屏级元素**（宽高均 ≥ 画布）后重算，暴露未被任何具体元素表示的内容区：

```bash
python3 project/traceability/mounts/scripts/element-audit-five-checks.py gap --page <屏目录> [...] \
  --lum-bg 45 --min-blob 60 \
  --index project/inputs/mastergo-lvgl/audit/element-audit.json --json
```

**⑤ 墨迹差分（`ink`：判「是否渲染」的唯一可信手段）** ——

```bash
python3 project/traceability/mounts/scripts/element-audit-five-checks.py ink --page project/inputs/parsed_ui_ue/ui-v4/<域>/<屏> \
  --bg "" --threshold 40 \
  --index project/inputs/mastergo-lvgl/audit/element-audit.json --json
```

`ink = (|效果图 − 底图| 的逐像素最示例项目道差 > threshold).sum()`，`ink == 0` → 该元素未渲染，**不要建**。**为什么不能用模板匹配判"在不在"**：稀疏图标（亮笔画 + 大片透明）会把候选匹配到别处的亮像素上——模板匹配**只在①类尺寸缺陷上可信**，位置类判断一律优先用已验证的同源屏先例值。⚠ **必须逐屏跑，不能跨屏推断**（同一元素在某屏渲染、在另一屏可能根本没有）。`` 必须是**真实背景层**（基线真实整屏背景，或金标准切图包里的真实背景层），**不能是效果图整屏裁切**——后者会让每个元素的 ink 都非 0，判据整体失效。

**停步语义**：`rc=0` 跑完（`visibility`/`geometry` 的无发现项 / 其余四项恒 0）；`rc=1` **仅** `visibility` 有 BROKEN 屏或 `geometry` 有超容差落点——这是**回修清单不是步骤失败**：回到 build-doc 步修 manifest 后重跑本步直至 rc=0，或按「未决项交人裁决」留痕；`rc=2` 输入不可读。

**post（后置门控）** —— 本步完成后确认**产出物**落盘；缺任 → 停步重做，不得自报完成：

```bash
for p in project/inputs/mastergo-lvgl/audit/element-audit.json project/inputs/mastergo-lvgl/audit/audit-report.json; do
  [ -e "$p" ] || { echo "post: 产物缺失 $p"; exit 1; }
done
echo "post: 产物就绪（2 项）"
```

**step 快照（全局回溯点）** —— post 通过后把**本步产物**单独提交并打快照 tag（幂等/非仓不停步；回溯用法见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/snapshot-git-checkpoint.py --trace-root project/traceability --stage mastergo-to-lvgl \
  --node doc-audit --outputs "project/inputs/mastergo-lvgl/audit/element-audit.json project/inputs/mastergo-lvgl/audit/audit-report.json" --repo "" \
  --tag True --tag-prefix "yxspec"
```

**失败埋点（on-failure 协议）** —— 本步**任何失败先记 fault 再停步**（不记就停 = 丢现场；severity/字段纪律与可选参数见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/fault-capture.py record --trace-root project/traceability --stage mastergo-to-lvgl \
  --node doc-audit --phase <gate|execute|post|dispatch|other> \
  --category <gate_missing_input|exec_error|post_missing_output|contract_mismatch|env_dep|prose_ambiguity|other> \
  --rc <失败命令退出码，机械抄> --repro "<可重放的失败命令行，机械抄>" \
  --evidence "<错误输出头几行/缺失路径，机械抄>"
```

> 本步收尾（台账/快照/埋点）按总纲「## 步协议」执行，收尾命令在同一轮响应中一并提交；未按协议收尾 = 本步未完成。
