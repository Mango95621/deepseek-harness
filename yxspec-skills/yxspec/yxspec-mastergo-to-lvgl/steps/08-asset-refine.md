
> **本步原则**：**顺序不可换**：① 先把所有组件改指向保留件 → ② **全库扫引用复核** → ③ 再 move 到 .staging/_deleted/ 备份（**不硬删**）→ ④ 重出图复核，回归就搬回来。**①③之间不能省②**——只扫「已知在用副本的那几页」会漏掉别的页对已删素材的引用（实测漏掉一页 4 张，组件渲染为空，直到素材审计才暴露）。改指向后**组件名不会跟着变**（MCP 不支持改名）——核验必须读 `img_path`，不能靠组件名。**孤儿素材不是缺陷**（语义独立但当前未用，别当重复删掉）。

## 会话台账（Step级）

**step 指标台账** —— post 通过后**必须**追加一行（append-only；停步也照记；字段纪律与可选参数见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/ledger-step.py --trace-root project/traceability --stage mastergo-to-lvgl --node asset-refine \
  --action "<策略标识，<capability>/<impl>>" \
  --in <输入规模> --out <产出规模> --skipped <跳过数> --retry <重试数> --error <失败数> \
  --summary "<一句话 + 关键计数>"
```

**gate（前置门控）** —— 本步开始前确认**所需输入**就绪；缺任 → 停步，不得自报完成：

```bash
for p in project/inputs/parsed_ui_ue/ui-v4 project/inputs/mastergo-lvgl/verify-render-report.json; do
  [ -e "$p" ] || { echo "gate: 输入缺失 $p"; exit 1; }
done
echo "gate: 输入就绪（2 项）"
```

﻿**策略：library-chain（入库后素材库去重全链）** —— 六个子命令按序跑。**完整判据/阈值/三个坑/SOP 见 `project/traceability/mounts/references/asset-dedup.md`（唯一权威定义处）**；本命令**无删除素材的 MCP 工具**，所以「改指向 → 扫引用 → 备份移走」的顺序不能换。

> 阶段区分（不可互相替代）：stage-assets 是**入库前**暂存去重；doc-audit 的冗余粗筛是**元素表**冗余层；本策略是**入库后**素材库去重。

**① 重建索引 + 退化件普查**（每域开工前必跑；索引是**快照**，不随 Designer 素材更新自动刷新）：

```bash
python3 project/traceability/mounts/scripts/dedup-library-chain.py index --assets project/specs/mastergo-lvgl/assets \
  --out project/traceability/invocations/mastergo-to-lvgl/_lib_index.json
  --report project/inputs/mastergo-lvgl/asset-refine-report.json --json
```

照着过期索引判重会**双向出错**：漏判复用（实测漏判 22 件本可复用的库内件）／错误定性（把「已知图标族在本域未点亮」误判成「脏图层 → 删除」）。`--out` **必填且不默认指向工程内索引路径**——防误覆写历史归档。

**② 库内查重**（`scan`）与 **③ 跨尺寸候选**（`cross`）：

```bash
python3 project/traceability/mounts/scripts/dedup-library-chain.py scan  --assets project/specs/mastergo-lvgl/assets \
  --md-max 2.0 --iou-min 0.85 \
  --ink-min 20 --out project/traceability/invocations/mastergo-to-lvgl/_dedup_scan.json
  --report project/inputs/mastergo-lvgl/asset-refine-report.json --json

python3 project/traceability/mounts/scripts/dedup-library-chain.py cross --assets project/specs/mastergo-lvgl/assets \
  --md-max 4.0 --iou-min 0.9 \
  --ink-min 8 --out project/traceability/invocations/mastergo-to-lvgl/_dedup_cross.json
  --report project/inputs/mastergo-lvgl/asset-refine-report.json --json
```

- `scan`：A) **逐字节相同**（文件 md5）→ 命中即判同一，不设阈值；B) **同尺寸且视觉同一** → `IoU(alpha) > iou_min` 且 交集 ≥ 50% 较小者 且 交集内**三通道平均** RGB 均差 < `md_max`。**阈值默认 2.0，不是 3.0**——2~3 这一段正是「同一份设计、不同主题色」的区间（实测某两件均差 **2.97**，误并后该屏从 +4.43 **退化到 +5.28**）。**改完必须重出图**——检测器不会报这个错。
- `cross`：⚠ **输出只是候选不是判定结论**。跨尺寸比对是**退化度量**：单色 / 宽度 <3px / 无内部结构的素材归一后 `md = 0.00 / IoU = 1.00`（实测 4 切片 × 4 信号条 = **16 组全部**如此）；照此施工过一版，**四格信号条会全画成最短一格，信号强度显示全错**。正解 = 按元素表**声明尺寸 1:1 映射**。约 1/3 的库素材落在掩码盲区（alpha 全 ≤128 的半透明件 / 细条 / 纯色件），每域开工前先看 ① 的普查。

**④ 成簇 + 引用表**（`cluster`）→ **⑤ 全库引用表**（`usage`）：

```bash
python3 project/traceability/mounts/scripts/dedup-library-chain.py cluster --assets project/specs/mastergo-lvgl/assets \
  --plans "project/traceability/invocations/mastergo-to-lvgl/plan_*.json" \
  --out project/traceability/invocations/mastergo-to-lvgl/_dedup_clusters.json
  --report project/inputs/mastergo-lvgl/asset-refine-report.json --json

python3 project/traceability/mounts/scripts/dedup-library-chain.py usage --cluster project/traceability/invocations/mastergo-to-lvgl/_dedup_clusters.json \
  --plans "project/traceability/invocations/mastergo-to-lvgl/plan_*.json" \
  --out project/traceability/invocations/mastergo-to-lvgl/_dedup_usage.json
  --report project/inputs/mastergo-lvgl/asset-refine-report.json --json
```

`cluster` 做**传递闭包**（A≡B、B≡C 并成一个 3 件簇），**保留件（keep）由引用数自动派生**（留被引用次数多的那件；引用数相同优先选无 `_vN` 后缀者）——**不写死**。`usage` 回答的是「不是所有重复都能直接删，每一件都可能各有页面在用」（实测一轮 9 个簇全部有页面在用，直接删会打空页面）。

**⑥ 改指向清单**（`plan`）→ 逐页列出要改哪些组件的 `img_path`：

```bash
python3 project/traceability/mounts/scripts/dedup-library-chain.py plan --cluster project/traceability/invocations/mastergo-to-lvgl/_dedup_clusters.json \
  --plans "project/traceability/invocations/mastergo-to-lvgl/plan_*.json" --page-id-map "" \
  --out project/inputs/mastergo-lvgl/asset-dedup-plan.json
  --report project/inputs/mastergo-lvgl/asset-refine-report.json --json
```

**⑦ 执行（MCP + 文件系统，按序不可换）**：

1. 据清单跑 MCP `update_component{img_path}` —— **一次一个页面**。
2. **全库扫引用复核**：对**所有页**的 plan 扫 `op=add.asset`（**不是只扫"已知在用副本的那几页"**）。实测教训：漏扫一页的 4 处引用，直到素材审计才暴露（组件渲染为空）。
3. 复核通过后再 `shutil.move` 到 `project/specs/mastergo-lvgl/assets/.staging/_deleted/`（**备份不硬删**）。
4. **重出图复核**：回归就搬回来。

**核验引用关系必须读 `img_path`，不能靠组件名**：`img_bg_red` 实际指向 `bg_main.png`、`img_deco_bracket_left` 指向 `deco_bracket_left_2.png`——**修过一次 img_path 之后名字就不跟了**。另：`.bkprj` 是**上次保存时**的快照，用它统计引用会读到改动前的旧值。**组件名是页面局部的**（同一素材在不同页用不同组件名毫无冲突）；会冲突的只有**素材名**本身（`create_image_asset` 同名会加 `_copy` 后缀）。

**判据链（复用素材前按序判，源 §8.29）**：① **源 PNG 逐字节相同 + 目标尺寸相同 → 一律共享同一素材**（不要加"语义名一致才复用"这条限制）；② 源 PNG 不同、坐标尺寸相同 → **必须再判是不是同一形态**（实测某件三屏坐标尺寸完全一致，源 md5 却是两个值，实为上下翻转的两种形态——**跨屏/跨域复用素材前先比 md5**）；③ 端到端验证用**区域级指标**确认方向（如档位条比"上下半亮度"）；④ 判定「同一设计元素」看**元素名**不看素材名。

**孤儿素材不是缺陷**：语义独立但当前未用的库图标（其余屏要用）**别当重复删掉**。

**停步语义**：各子命令 `rc=0` 完成 / `rc=1` 有异常件（逐条在 stdout）/ `rc=2` 输入不可读（素材库目录不存在 / cluster JSON 缺失 / `--plans` 未覆盖全部页面）。⚠ **`--plans` 未覆盖全部页面时不得执行第 ③ 步**（删文件前请确认 `--plans` 覆盖全部页面）。

**post（后置门控）** —— 本步完成后确认**产出物**落盘；缺任 → 停步重做，不得自报完成：

```bash
for p in project/inputs/mastergo-lvgl/asset-dedup-plan.json project/inputs/mastergo-lvgl/asset-refine-report.json; do
  [ -e "$p" ] || { echo "post: 产物缺失 $p"; exit 1; }
done
echo "post: 产物就绪（2 项）"
```

**step 快照（全局回溯点）** —— post 通过后把**本步产物**单独提交并打快照 tag（幂等/非仓不停步；回溯用法见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/snapshot-git-checkpoint.py --trace-root project/traceability --stage mastergo-to-lvgl \
  --node asset-refine --outputs "project/inputs/mastergo-lvgl/asset-dedup-plan.json project/inputs/mastergo-lvgl/asset-refine-report.json" --repo "" \
  --tag True --tag-prefix "yxspec"
```

**失败埋点（on-failure 协议）** —— 本步**任何失败先记 fault 再停步**（不记就停 = 丢现场；severity/字段纪律与可选参数见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/fault-capture.py record --trace-root project/traceability --stage mastergo-to-lvgl \
  --node asset-refine --phase <gate|execute|post|dispatch|other> \
  --category <gate_missing_input|exec_error|post_missing_output|contract_mismatch|env_dep|prose_ambiguity|other> \
  --rc <失败命令退出码，机械抄> --repro "<可重放的失败命令行，机械抄>" \
  --evidence "<错误输出头几行/缺失路径，机械抄>"
```

> 本步收尾（台账/快照/埋点）按总纲「## 步协议」执行，收尾命令在同一轮响应中一并提交；未按协议收尾 = 本步未完成。
