> **本步原则**：方向唯一——`project/design/uiue-reverse`（develop/originate 基线源码逆向）**只补充** `parsed_ui_ue` **已有屏/已有元素**的细节（UE 语义/动态性/跳转事实），**禁止新增设计稿没有的屏/域/元素**（工程源 = 设计稿，不是基线代码；红线越界即停）。每条补充必须带〔依据：源码 file:line〕；与设计稿 `_note`/效果图冲突时以设计稿为准，差异在 ue 正文原位标〔待确认：<冲突>〕并注明〔依据：source_code〕。

## 会话台账（Step级）

**step 指标台账** —— post 通过后**必须**追加一行（append-only；停步也照记）：

```bash
python3 project/traceability/mounts/scripts/ledger-step.py --trace-root project/traceability --stage uiue-parse --node supplement-from-reverse \
  --action "<策略标识>" --in <输入规模> --out <产出规模> --skipped <跳过数> --retry <重试数> --error <失败数> \
  --summary "<一句话 + 关键计数>"
```

**gate（就绪门控，双向）** —— `project/design/uiue-reverse/ALIGNMENT-OK` 标记不存在 → 本步**跳过**（ledger 记 skipped=1，summary 注明「reverse 未完成与新 parsed_ui_ue 的格式对齐」），**不阻塞**下游（首次重跑 uiue-parse 即此状态）。存在 → 读 `uiue-reverse/page-map.json`、`code-inventory.json`、`semantics/*.json` 与本轮 `name_map.json` 进入补充。

**本步**：逐屏比对补充（每屏一写者，只写自己那屏的文件）：

| 项 | 口径 |
|---|---|
| 屏匹配 | reverse `page-map`（class/file）↔ 本轮 `name_map` 按屏名/域对齐；匹配不上的屏**一律跳过**，禁止借题新增 |
| 补充范围 | 仅 ue 文档「元素语义/动态性/界面跳转」的事实缺口（GotoView/Back/消息订阅/状态机）；坐标与图片**一律不补**（ui/ 归设计稿真值） |
| 证据 | 每条补充分支标注〔依据：源码 <file>:<line>〕，行号取自 reverse `code-inventory.json`/`semantics` 的既有溯源 |
| 未定项 | reverse 侧开放/澄清项**不并入** ue 正文（澄清已撤销、MasterGo 没写的不写）；仅当 reverse 事实与设计稿数据冲突时在冲突处标〔待确认：<冲突>〕并注明〔依据：source_code〕 |

**红线机检（硬门）**：

```bash
python3 project/traceability/mounts/scripts/supplement-reverse-check.py --parsed project/inputs/parsed_ui_ue --reverse project/design/uiue-reverse --name-map project/traceability/uiue-parse/corpus/_meta/name_map.json --json
```

- 校验①：本轮**改动过**的 ue 文档所对应的屏，必须都在 parsed_ui_ue 屏集内——越界 rc=2 停步并回滚越界文件。
- 校验②：输出补充统计（触及屏数/补充条数/证据行数），由收口写进 `总览.md` 各屏补充条数。

**post** —— 总览补充计数已写、ledger 已记、红线机检 rc=0。
