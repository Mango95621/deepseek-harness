
> **本步原则**：严格 `idx→file` 对齐：屏文档与 manifest 的图片列只许来自导出 elements.json 的真实映射，**禁用按位置/数组序配图**（源 §5 故障行：配图错位就按当前 idx 重建 `图片/.export.json`）。产物只许出现在 `project/inputs/parsed_ui_ue/ui` 与同根 ue/ 之下；**不设 `_meta/`、`_work/` 中间目录**（源 node-flow §四.2），命名溯回信息住语料区的 name_map.json，不进最终产物根。本步是**机械骨架**：ue/ 五节结构骨架由脚本铺好，语义填充是后续两步的活——本步产出的是「脚手架 + 真实数据 + 真实图片」，不是终稿。⚠ 覆盖铁律（源件自述）：本步脚本写骨架时**不比对旧内容、直接覆盖**，因此 A7/A8 之后（ue 已填充）**禁止重跑本步**——重跑 = 清空填充内容；确需重跑必须先备份 `ue/`（本步 run.py 默认直接拒绝在已回填产物上重跑，`--force` 才放行）。共用元素机制按源 §3 产物规格**已取消**（`ui/_common/` 不在契约内）——脚本内的保守去重分支不主动关闭，若实际触发生成 `ui/_common/`，如实登记为源内漂移遗留项，不冒充契约产物。

## 会话台账（Step级）

**step 指标台账** —— post 通过后**必须**追加一行（append-only；停步也照记；字段纪律与可选参数见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/ledger-step.py --trace-root project/traceability --stage uiue-parse --node build-ui-corpus \
  --action "<策略标识，<capability>/<impl>>" \
  --in <输入规模> --out <产出规模> --skipped <跳过数> --retry <重试数> --error <失败数> \
  --summary "<一句话 + 关键计数>"
```

**gate（前置门控）** —— 本步开始前确认**所需输入**就绪；缺任 → 停步，不得自报完成：

```bash
for p in project/traceability/uiue-parse/export project/traceability/uiue-parse/anno_map.json project/traceability/uiue-parse/full_frames.json project/traceability/uiue-parse/corpus/_meta/name_map.json; do
  [ -e "$p" ] || { echo "gate: 输入缺失 $p"; exit 1; }
done
echo "gate: 输入就绪（4 项）"
```

**策略：ui-rebuild（A6 落 ui 语料 + A7 骨架，脚本）** —— 一条命令从导出根建出语料树；**先过覆盖铁律闸**。

```bash
python3 project/traceability/mounts/scripts/corpus-ui-rebuild.py --export project/traceability/uiue-parse/export --anno project/traceability/uiue-parse/anno_map.json \
  --names project/traceability/uiue-parse/full_frames.json --out project/inputs/parsed_ui_ue \
  --name-map project/traceability/uiue-parse/corpus/_meta/name_map.json --tree project/traceability/uiue-parse/corpus/prefix_tree.json --json
```

- **命名唯一来源 = 定名步 `name_map.json`**：大仓目录 `qa_<名>`、小仓 `<域NN>-<屏NN>qb_<名>`、标识 `UE_P<域NN>_<屏NN>`，与契约 §一·A 及下游（LVGL 页表 `design_dir`、SWE.1 链接）一致；本步直出终名，build-index 步通常无需再改名。
- **设计批注融合**：给了 `--name-map` + `--tree` 即跑 `note_join.py`，每屏落 `ui/<大仓>/<小仓>/note_join.json`（元素级/屏级 `_note` + 图例几何关联 + 未归位兜底）；UE 步据此把批注以 `〔设计注：原文〕` 留在元素行。输出 JSON 的 `note_join` 段复述计数。
- **长路径**：切片全路径可超 260 字符（Node 能写、Python 常规 API 读不到），拷贝一律走 `\\?\` 长路径前缀。

产物（结构/填充/链接纪律权威 = `project/traceability/mounts/references/uiue-output-contract.md`）：

| 产物 | 口径 |
|---|---|
| `project/inputs/parsed_ui_ue/ui/<大仓>/<小仓>/<小仓>.md` | 屏文档：图片列一律 `图片/<真实切片名>`，坐标/尺寸取真实节点 |
| 同目录 `manifest.json` | 元素表（`idx→file` 对齐；`remarks` 只留屏级 + 元素级） |
| 同目录 `图片/` + `效果图.png` + `图片/.export.json` | 真实 PNG（含 `.export.json` 的 idx→file 清单，配图唯一依据） |
| `ue/<大仓>/<小仓>.md` | **五节骨架**（结构/表列/语义口径 = 后续 UE 步的模板权威）；本步只铺架不填语义；组件切片帧 / 同构屏由 build-ue-docs 步按分类清单收敛 |
| `总览.md` / `README.md` | 索引初版（逐屏 ui↔ue 双向表 + 计数）；终版由 build-index 步按实况重生成 |

- **覆盖铁律（硬）**：脚本写 `ue/` 时不比对旧内容、直接覆盖。本步 run.py 先扫 `project/inputs/parsed_ui_ue/ue`，**发现已填充屏（正文已脱离骨架占位形态，如语义列非空）即 rc=4 拒绝重跑**——A7/A8 之后重跑 = 清空填充内容。确需重建：先备份 `ue/`，再显式 `--force`。
- **共用元素**：契约无 `ui/_common/`（机制 2026-09-10 取消）；去重分支已改为缺省关闭（仅 `--legacy-common` 启用），重建时顺带清掉旧轮遗留的 `ui/_common/`。
- **目录名清洗**：Windows 非法字符（`:` 等）→ 清洗（源 §5 故障行），交付名由定名步保证。
- rc 语义：`2` 工具失败/输入缺件 / `4` 覆盖铁律拒绝（已回填）→ 任一非 0 即停步，**不得**手工拼 md 顶替脚本。
- 向用户复述计数：重建屏数 / ue 骨架数（脚本 stdout + run.py `--json`）。

> 幂等：仅在**未填充**状态可重跑（覆盖式重建同输入同产物）；一旦进入填充，重跑需 `--force` 且先备份。

**post（后置门控）** —— 本步完成后确认**产出物**落盘；缺任 → 停步重做，不得自报完成：

```bash
for p in project/inputs/parsed_ui_ue/ui; do
  [ -e "$p" ] || { echo "post: 产物缺失 $p"; exit 1; }
done
echo "post: 产物就绪（1 项）"
```

**step 快照（全局回溯点）** —— post 通过后把**本步产物**单独提交并打快照 tag（幂等/非仓不停步；回溯用法见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/snapshot-git-checkpoint.py --trace-root project/traceability --stage uiue-parse \
  --node build-ui-corpus --outputs "project/inputs/parsed_ui_ue/ui" --repo "" \
  --tag true --tag-prefix "yxspec"
```

**失败埋点（on-failure 协议）** —— 本步**任何失败先记 fault 再停步**（不记就停 = 丢现场；severity/字段纪律与可选参数见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/fault-capture.py record --trace-root project/traceability --stage uiue-parse \
  --node build-ui-corpus --phase <gate|execute|post|dispatch|other> \
  --category <gate_missing_input|exec_error|post_missing_output|contract_mismatch|env_dep|prose_ambiguity|other> \
  --rc <失败命令退出码，机械抄> --repro "<可重放的失败命令行，机械抄>" \
  --evidence "<错误输出头几行/缺失路径，机械抄>"
```

> 本步收尾（台账/快照/埋点）按总纲「## 步协议」执行，收尾命令在同一轮响应中一并提交；未按协议收尾 = 本步未完成。
