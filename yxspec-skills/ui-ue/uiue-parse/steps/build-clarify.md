
> **本步原则**：一屏一份、问答式，**禁止**把所有屏揉成一份大清单（源 §0.7/§七 第 6 项）；顶层 `澄清清单.md` 只作索引。只问真问题：分类口径是「系统先猜、人纠错」——图标 / INSTANCE / `icon_` / `Telltale_` → 状态点亮候选；数值类 TEXT → 数值刷新；纯装饰名/形状 → 静态（**归并一行、不逐问**）；其余 → 未定。每条必须带**元素名**并**锚 ue 表行**（图经页头 UI 链接点开，不逐条贴图链、不靠坐标找图）。模板/条目语法 `[D·X｜负责人]`/状态行/维度登记 D1–D15 与回填闭环方法一律以本步 clarify 策略的 assets.template（源 references/uiue-clarify-template.md）为准，本步只负责「生成/收敛条目」这一半。必须逐屏进澄清的两类：① 定名 fallback/重名屏（`project/runtime/uiue-parse/corpus/name_report.json` 的 `needs_clarify`，源 §0.5：禁塌陷屏名直交付）；② 导出缺口屏（`project/runtime/uiue-parse/export-reconcile.json` 的 `needs_confirm`，源 A4 复核「不静默」）。澄清文件此后**只增不减**：回填后必须保留完整问题 + 答案/候选答 + 结论与日期（源 §0.7 闭环留痕硬规则，回收由 resolve-clarify 步承担）。

## 会话台账（Step级）

**step 指标台账** —— post 通过后**必须**追加一行（append-only；停步也照记；字段纪律与可选参数见总纲 §步协议）：

```bash
python3 scripts/ledger-step.py --trace-root project/traceability --stage uiue-parse --node build-clarify \
  --action "<策略标识，<capability>/<impl>>" \
  --in <输入规模> --out <产出规模> --skipped <跳过数> --retry <重试数> --error <失败数> \
  --summary "<一句话 + 关键计数>"
```

**gate（前置门控）** —— 本步开始前确认**所需输入**就绪；缺任 → 停步，不得自报完成：

```bash
for p in project/inputs/parsed_ui_ue/ue project/inputs/parsed_ui_ue/ui project/runtime/uiue-parse/corpus/_meta/name_map.json project/runtime/uiue-parse/corpus/name_report.json project/runtime/uiue-parse/export-reconcile.json; do
  [ -e "$p" ] || { echo "gate: 输入缺失 $p"; exit 1; }
done
echo "gate: 输入就绪（5 项）"
```

**策略：per-screen（A7 澄清生成，语义型）** —— 生成/收敛逐屏澄清条目；**模板权威 = `templates/uiue-clarify-template.md`**（文件布局 A/B/C 形态、头部固定字段、条目语法 `[D·X｜负责人]` 与状态行、维度登记 D1–D15、从 baseline 取证的权威表、UI 未覆盖项、回填闭环方法、新项目复用手册——读它，不要凭记忆写）。

逐屏产出：`project/inputs/parsed_ui_ue/澄清/<大仓>/<小仓>-澄清.md`（**一屏一份，需澄清的屏才有**；域目录与大仓同名）。顶层 `project/inputs/parsed_ui_ue/澄清清单.md` 只作索引，**禁止一锅炖**。

**四分类（系统先猜、人纠错；源 §五 判定口径）**：

| 类 | 判定线索 | 问法 |
|---|---|---|
| 静态装饰 | 纯装饰名/形状 | **归并一行、不逐条问** |
| 状态点亮 | 图标 / INSTANCE / `icon_` / `Telltale_` | 问点亮与隐藏条件 |
| 数值刷新 | 数值类 TEXT | 问含义 + 单位 + 数据源 + 异常表现 |
| 未定 | 其余 | 问语义、静态 or 动态 |

**必进澄清的两类屏（不得漏）**：
1. 定名 fallback/重名屏 —— `project/runtime/uiue-parse/corpus/name_report.json` 的 `needs_clarify`（含原始帧名与备注供确认；源 §0.5 禁塌陷屏名直交付）；
2. 导出缺口屏 —— `project/runtime/uiue-parse/export-reconcile.json` 的 `needs_confirm`（缺口 > 阈值的 isUnit 折叠待确认；源 A4 复核「不静默」）。

**条目标定纪律**：每条带**元素名**并锚 `project/inputs/parsed_ui_ue/ue` 对应屏的表行（表行锚 + 元素名）；图经页头 UI 链接点开，**不逐条贴图链**、不靠坐标找图。剔除件（黄圈+数字标注 `组件 NN`）不入澄清（源 §五·A）。

**索引**：`澄清清单.md` 逐行指向 `澄清/<大仓>/<小仓>-澄清.md`（脚本已出初版，本步校正为实况并补 fallback/缺口标注）。

**只增不减（留给回收段）**：本步只写「问题与候选答」；答案回填、销账与留痕保留是 `resolve-clarify` 步的活。闭环后**禁止**把文件删成只剩一句「已回填」（源 §0.7 硬规则，审计追溯用）。

> 幂等：重跑本步 = 收敛同一批条目（已回填的条目保持原状、不重置），条目 key（元素名 + 维度）稳定是回填不丢的前提。

**post（后置门控）** —— 本步完成后确认**产出物**落盘；缺任 → 停步重做，不得自报完成：

```bash
for p in project/inputs/parsed_ui_ue/澄清 project/inputs/parsed_ui_ue/澄清清单.md; do
  [ -e "$p" ] || { echo "post: 产物缺失 $p"; exit 1; }
done
echo "post: 产物就绪（2 项）"
```

**step 快照（全局回溯点）** —— post 通过后把**本步产物**单独提交并打快照 tag（幂等/非仓不停步；回溯用法见总纲 §步协议）：

```bash
python3 scripts/snapshot-git-checkpoint.py --trace-root project/traceability --stage uiue-parse \
  --node build-clarify --outputs "project/inputs/parsed_ui_ue/澄清 project/inputs/parsed_ui_ue/澄清清单.md" --repo "" \
  --tag True --tag-prefix "yxspec"
```

**失败埋点（on-failure 协议）** —— 本步**任何失败先记 fault 再停步**（不记就停 = 丢现场；severity/字段纪律与可选参数见总纲 §步协议）：

```bash
python3 scripts/fault-capture.py record --trace-root project/traceability --stage uiue-parse \
  --node build-clarify --phase <gate|execute|post|dispatch|other> \
  --category <gate_missing_input|exec_error|post_missing_output|contract_mismatch|env_dep|prose_ambiguity|other> \
  --rc <失败命令退出码，机械抄> --repro "<可重放的失败命令行，机械抄>" \
  --evidence "<错误输出头几行/缺失路径，机械抄>"
```

> 本步收尾（台账/快照/埋点）按总纲「## 步协议」执行，收尾命令在同一轮响应中一并提交；未按协议收尾 = 本步未完成。
