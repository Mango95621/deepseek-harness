
> **本步原则**：结构权威是模板不是习惯：八节**只可全、不可乱序、不可更名**（模板权威 = 本步 document 策略的 assets.template，即源 references/uiue-ue-template.md），页头固定字段（交付名 / `UE_P<域>_<屏>` / page id / 域 / UI↔总览双链）缺一不可。数据分工单向：UI 数据归 `ui/`、UE 数据归 `ue/`——UE 正文只写「界面事实」（分区/元素语义/显示条件/操作/形态/跳转），坐标与图片一律指回 ui/ 的相对链接，不复制副本。语义/动态性用产品化文字，**不臆造**：语义待补处进澄清（本步只留位，见模板「UI 未覆盖」留位规则），判断不了的写进待确认，不用推断补全。大仓级内容（`qa_` 直接下一层、不属于任何单个小仓的跳转关系与场景/口径说明）唯一归宿 = `ue/<大仓>/_大仓说明.md`：**原文照录、不做语义编造**，`【NN-NN】` 引用按与屏级 `name_map.anno` 一致解析为当前小仓名（映射按大仓限定）；流程分支（是/否/等待…）保持原文交澄清判定。`_` 前缀文件不计入屏文档数（门禁已排除）。多 agent 派发时主 agent 收口（去重/索引/完整性），子 agent 按域或按屏分工，每屏一写者、只写自己那屏的文件。

## 会话台账（Step级）

**step 指标台账** —— post 通过后**必须**追加一行（append-only；停步也照记；字段纪律与可选参数见总纲 §步协议）：

```bash
python3 scripts/ledger-step.py --trace-root project/traceability --stage uiue-parse --node build-ue-docs \
  --action "<策略标识，<capability>/<impl>>" \
  --in <输入规模> --out <产出规模> --skipped <跳过数> --retry <重试数> --error <失败数> \
  --summary "<一句话 + 关键计数>"
```

**gate（前置门控）** —— 本步开始前确认**所需输入**就绪；缺任 → 停步，不得自报完成：

```bash
for p in project/inputs/parsed_ui_ue/ui project/runtime/uiue-parse/corpus/_meta/name_map.json project/runtime/uiue-parse/anno_map.json project/runtime/uiue-parse/full_frames.json; do
  [ -e "$p" ] || { echo "gate: 输入缺失 $p"; exit 1; }
done
echo "gate: 输入就绪（4 项）"
```

**本步**：按域/屏派发子 agent 语义化 UE 文档（`**策略：per-domain（A7 派发契约 + 并发纪律，语义型）** —— 本策略只讲「谁派给谁、怎么发调用、失败怎么办」；每屏文档长什么样归 `**策略：ue-eight-sections（A7 逐屏 UE + 大仓说明，语义型）** —— 八节的形状由模板定，内容由子 agent 按屏填，主 agent 收口校正。

**模板权威 = `templates/uiue-ue-template.md`**（读它，不要凭记忆写结构）：八节顺序与节名、页头固定字段、各表列（含字体 7 列）、语义/动态性统一用语、元素级锚定（表行锚 + 元素名）、页脚澄清锚、「UI 未覆盖」留位规则——一律以该文件为准；本策略只补流程与落位。

逐屏产出（一屏一文件，写者唯一）：

| 项 | 口径 |
|---|---|
| 路径 | `project/inputs/parsed_ui_ue/ue/<大仓>/<小仓>.md`（大仓 = `qa_` 去前缀；小仓 = 交付名，与 `project/runtime/uiue-parse/corpus/_meta/name_map.json` 一致） |
| 页头 | 交付名 + 内部标识 `UE_P<域>_<屏>` + page/域 + **UI 链**（`../ui/<大仓>/<小仓>/<小仓>.md`）与**总览链**（`project/inputs/parsed_ui_ue/总览.md` 相对路径）+ 效果图链 |
| 八节 | 按模板顺序逐节填；数据一律来自该屏 `ui/` 语料与 `project/runtime/uiue-parse/anno_map.json` 的屏旁备注（原文），**不用推断补语义** |
| 页脚 | 澄清锚固定行 → `project/inputs/parsed_ui_ue/澄清/<大仓>/<小仓>-澄清.md` |
| 越界禁令 | UI 像素/坐标不复制进 ue/（指回 ui/ 相对链接）；UE 语义不写进 ui/ |

**大仓级文档（唯一存放处）** —— 大仓（`qa_`）直接下一层、不属于任何单个小仓的两类内容（跨小仓跳转关系、场景/口径说明）落 `project/inputs/parsed_ui_ue/ue/<大仓>/_大仓说明.md`：

```bash
python3 scripts/mg_domain_doc.py --tree project/runtime/uiue-parse/anno_map.json --name-map project/runtime/uiue-parse/corpus/_meta/name_map.json \
  --root project/inputs/parsed_ui_ue --apply
```

- **原文照录、不做语义编造**（源 §8 硬口径）；`【NN-NN】` 屏引用按「与屏级 `name_map.anno` 一致」解析为**当前大仓内**的小仓名（映射按大仓限定——`【02-02】` 全局编号会跨大仓重号）；流程分支（是/否/等待超过 10s 后）**保持原文**，交澄清判定。
- 跳转关系同时进各小仓 UE「§六 界面跳转」（每条跳转落**起点屏**），大仓文档留完整原文表——两处口径同源，禁只写一处。
- `_` 前缀文件不计入屏文档数（门禁已排除）。
- rc 非 0 或产物为空 → 停步报告，**不得**手写 `_大仓说明.md` 顶替脚本。

**收口（主 agent 必做）**：① 逐屏验八节齐全、节名与模板逐字一致、页头字段完整；② 校验锚定（表行锚 + 元素名）与澄清文件互指；③ 去重（同一事实不在两屏重复承载）；④ 越界写入（ui/ue 互串）零容忍。
` 与模板。

**分窗**：按屏切窗，单窗 `6` 屏（同大仓优先整窗，避免跨大仓上下文割裂）；同时在飞上限 `4`。

**并发纪律（必须落到工具调用粒度，违者退化为串行）**：派发子 agent 时，**在同一批次里发出当前窗口内的全部派发调用**（一条消息里并发发出 ≤ `4` 个 subagent 调用），或用 `run_in_background` 发出后**统一等待全部窗口完成再发下一批**；**禁止**「发一个 → 等它返回 → 再发下一个」的逐个阻塞等待（那样总耗时 = 各窗之和而不是最大值，且调大窗口无效）。窗口内任一个完成即可补发下一个时，也必须**在同一批次补齐**，不要逐个串行补。

**派发契约**（每个子 agent 的 prompt 必须自带下列要素——源 Dispatch 节的 payload 字段在新架构的对应物；旧「切片库 `rules_inline: [{slice_id, sha256}]` 登记」随之取消：**切片内联进 prompt**，不再有独立切片库）：

| 要素 | 内容 |
|---|---|
| 角色与唯一写目标 | 「你是 uiue-parse 的 UE 编写者；**只写**分配给你的这 N 屏 `ue/<大仓>/<小仓>.md`，不改任何其它文件」 |
| 只读输入（实体路径） | 该屏 `ui/<大仓>/<小仓>/`（md/manifest/图片）、`project/runtime/uiue-parse/corpus/_meta/name_map.json`、`project/runtime/uiue-parse/anno_map.json`、模板 `templates/uiue-ue-template.md`、契约 `references/uiue-output-contract.md` |
| 结构约束 | 八节只可全、不可乱序、不可更名；页头固定字段；表列与语义口径按模板；锚定 = 表行锚 + 元素名 |
| 零臆造 | 语义/动态性判断不了的写进待确认（澄清承载），**禁止**推断补全；坐标/图片指回 ui/ 相对链接 |
| 输出契约 | 返回 `{written: [...], needs_clarify: [{screen, item, question}], failed: [...]}` |
| 重试上下文 | 重派时带上上次失败原因（`retry_max` = `1`）；失败一律留痕上报，**禁止**主 agent 静默代写 |
| 纪律 | 不执行 git、不写台账（引擎自动记）、不越界改别人屏 |

**收口**：全部窗口完成后由主 agent 统一收口（八节完整性、锚定互指、去重、越界写入），失败屏列入待确认或重派——**不静默吞掉**。

> `assets/dispatch-per-domain/prompts/legacy-uiue-worker.md` 是源包同件（自标 **LEGACY · Part B 旧轨 · 现役不跑**：旧 7 段聚合链 `templates/md/uiue-ue.md.tpl` + `extracted/uiue/partial/`），按「prompt 随所属策略 assets 自包含」落位保留，**现役派发不得引用它**。
`），主 agent 收口并按模板校正（`**策略：ue-eight-sections（A7 逐屏 UE + 大仓说明，语义型）** —— 八节的形状由模板定，内容由子 agent 按屏填，主 agent 收口校正。

**模板权威 = `templates/uiue-ue-template.md`**（读它，不要凭记忆写结构）：八节顺序与节名、页头固定字段、各表列（含字体 7 列）、语义/动态性统一用语、元素级锚定（表行锚 + 元素名）、页脚澄清锚、「UI 未覆盖」留位规则——一律以该文件为准；本策略只补流程与落位。

逐屏产出（一屏一文件，写者唯一）：

| 项 | 口径 |
|---|---|
| 路径 | `project/inputs/parsed_ui_ue/ue/<大仓>/<小仓>.md`（大仓 = `qa_` 去前缀；小仓 = 交付名，与 `project/runtime/uiue-parse/corpus/_meta/name_map.json` 一致） |
| 页头 | 交付名 + 内部标识 `UE_P<域>_<屏>` + page/域 + **UI 链**（`../ui/<大仓>/<小仓>/<小仓>.md`）与**总览链**（`project/inputs/parsed_ui_ue/总览.md` 相对路径）+ 效果图链 |
| 八节 | 按模板顺序逐节填；数据一律来自该屏 `ui/` 语料与 `project/runtime/uiue-parse/anno_map.json` 的屏旁备注（原文），**不用推断补语义** |
| 页脚 | 澄清锚固定行 → `project/inputs/parsed_ui_ue/澄清/<大仓>/<小仓>-澄清.md` |
| 越界禁令 | UI 像素/坐标不复制进 ue/（指回 ui/ 相对链接）；UE 语义不写进 ui/ |

**大仓级文档（唯一存放处）** —— 大仓（`qa_`）直接下一层、不属于任何单个小仓的两类内容（跨小仓跳转关系、场景/口径说明）落 `project/inputs/parsed_ui_ue/ue/<大仓>/_大仓说明.md`：

```bash
python3 scripts/mg_domain_doc.py --tree project/runtime/uiue-parse/anno_map.json --name-map project/runtime/uiue-parse/corpus/_meta/name_map.json \
  --root project/inputs/parsed_ui_ue --apply
```

- **原文照录、不做语义编造**（源 §8 硬口径）；`【NN-NN】` 屏引用按「与屏级 `name_map.anno` 一致」解析为**当前大仓内**的小仓名（映射按大仓限定——`【02-02】` 全局编号会跨大仓重号）；流程分支（是/否/等待超过 10s 后）**保持原文**，交澄清判定。
- 跳转关系同时进各小仓 UE「§六 界面跳转」（每条跳转落**起点屏**），大仓文档留完整原文表——两处口径同源，禁只写一处。
- `_` 前缀文件不计入屏文档数（门禁已排除）。
- rc 非 0 或产物为空 → 停步报告，**不得**手写 `_大仓说明.md` 顶替脚本。

**收口（主 agent 必做）**：① 逐屏验八节齐全、节名与模板逐字一致、页头字段完整；② 校验锚定（表行锚 + 元素名）与澄清文件互指；③ 去重（同一事实不在两屏重复承载）；④ 越界写入（ui/ue 互串）零容忍。
`）。

**策略：per-domain（A7 派发契约 + 并发纪律，语义型）** —— 本策略只讲「谁派给谁、怎么发调用、失败怎么办」；每屏文档长什么样归 `**策略：ue-eight-sections（A7 逐屏 UE + 大仓说明，语义型）** —— 八节的形状由模板定，内容由子 agent 按屏填，主 agent 收口校正。

**模板权威 = `templates/uiue-ue-template.md`**（读它，不要凭记忆写结构）：八节顺序与节名、页头固定字段、各表列（含字体 7 列）、语义/动态性统一用语、元素级锚定（表行锚 + 元素名）、页脚澄清锚、「UI 未覆盖」留位规则——一律以该文件为准；本策略只补流程与落位。

逐屏产出（一屏一文件，写者唯一）：

| 项 | 口径 |
|---|---|
| 路径 | `project/inputs/parsed_ui_ue/ue/<大仓>/<小仓>.md`（大仓 = `qa_` 去前缀；小仓 = 交付名，与 `project/runtime/uiue-parse/corpus/_meta/name_map.json` 一致） |
| 页头 | 交付名 + 内部标识 `UE_P<域>_<屏>` + page/域 + **UI 链**（`../ui/<大仓>/<小仓>/<小仓>.md`）与**总览链**（`project/inputs/parsed_ui_ue/总览.md` 相对路径）+ 效果图链 |
| 八节 | 按模板顺序逐节填；数据一律来自该屏 `ui/` 语料与 `project/runtime/uiue-parse/anno_map.json` 的屏旁备注（原文），**不用推断补语义** |
| 页脚 | 澄清锚固定行 → `project/inputs/parsed_ui_ue/澄清/<大仓>/<小仓>-澄清.md` |
| 越界禁令 | UI 像素/坐标不复制进 ue/（指回 ui/ 相对链接）；UE 语义不写进 ui/ |

**大仓级文档（唯一存放处）** —— 大仓（`qa_`）直接下一层、不属于任何单个小仓的两类内容（跨小仓跳转关系、场景/口径说明）落 `project/inputs/parsed_ui_ue/ue/<大仓>/_大仓说明.md`：

```bash
python3 scripts/mg_domain_doc.py --tree project/runtime/uiue-parse/anno_map.json --name-map project/runtime/uiue-parse/corpus/_meta/name_map.json \
  --root project/inputs/parsed_ui_ue --apply
```

- **原文照录、不做语义编造**（源 §8 硬口径）；`【NN-NN】` 屏引用按「与屏级 `name_map.anno` 一致」解析为**当前大仓内**的小仓名（映射按大仓限定——`【02-02】` 全局编号会跨大仓重号）；流程分支（是/否/等待超过 10s 后）**保持原文**，交澄清判定。
- 跳转关系同时进各小仓 UE「§六 界面跳转」（每条跳转落**起点屏**），大仓文档留完整原文表——两处口径同源，禁只写一处。
- `_` 前缀文件不计入屏文档数（门禁已排除）。
- rc 非 0 或产物为空 → 停步报告，**不得**手写 `_大仓说明.md` 顶替脚本。

**收口（主 agent 必做）**：① 逐屏验八节齐全、节名与模板逐字一致、页头字段完整；② 校验锚定（表行锚 + 元素名）与澄清文件互指；③ 去重（同一事实不在两屏重复承载）；④ 越界写入（ui/ue 互串）零容忍。
` 与模板。

**分窗**：按屏切窗，单窗 `6` 屏（同大仓优先整窗，避免跨大仓上下文割裂）；同时在飞上限 `4`。

**并发纪律（必须落到工具调用粒度，违者退化为串行）**：派发子 agent 时，**在同一批次里发出当前窗口内的全部派发调用**（一条消息里并发发出 ≤ `4` 个 subagent 调用），或用 `run_in_background` 发出后**统一等待全部窗口完成再发下一批**；**禁止**「发一个 → 等它返回 → 再发下一个」的逐个阻塞等待（那样总耗时 = 各窗之和而不是最大值，且调大窗口无效）。窗口内任一个完成即可补发下一个时，也必须**在同一批次补齐**，不要逐个串行补。

**派发契约**（每个子 agent 的 prompt 必须自带下列要素——源 Dispatch 节的 payload 字段在新架构的对应物；旧「切片库 `rules_inline: [{slice_id, sha256}]` 登记」随之取消：**切片内联进 prompt**，不再有独立切片库）：

| 要素 | 内容 |
|---|---|
| 角色与唯一写目标 | 「你是 uiue-parse 的 UE 编写者；**只写**分配给你的这 N 屏 `ue/<大仓>/<小仓>.md`，不改任何其它文件」 |
| 只读输入（实体路径） | 该屏 `ui/<大仓>/<小仓>/`（md/manifest/图片）、`project/runtime/uiue-parse/corpus/_meta/name_map.json`、`project/runtime/uiue-parse/anno_map.json`、模板 `templates/uiue-ue-template.md`、契约 `references/uiue-output-contract.md` |
| 结构约束 | 八节只可全、不可乱序、不可更名；页头固定字段；表列与语义口径按模板；锚定 = 表行锚 + 元素名 |
| 零臆造 | 语义/动态性判断不了的写进待确认（澄清承载），**禁止**推断补全；坐标/图片指回 ui/ 相对链接 |
| 输出契约 | 返回 `{written: [...], needs_clarify: [{screen, item, question}], failed: [...]}` |
| 重试上下文 | 重派时带上上次失败原因（`retry_max` = `1`）；失败一律留痕上报，**禁止**主 agent 静默代写 |
| 纪律 | 不执行 git、不写台账（引擎自动记）、不越界改别人屏 |

**收口**：全部窗口完成后由主 agent 统一收口（八节完整性、锚定互指、去重、越界写入），失败屏列入待确认或重派——**不静默吞掉**。

> `assets/dispatch-per-domain/prompts/legacy-uiue-worker.md` 是源包同件（自标 **LEGACY · Part B 旧轨 · 现役不跑**：旧 7 段聚合链 `templates/md/uiue-ue.md.tpl` + `extracted/uiue/partial/`），按「prompt 随所属策略 assets 自包含」落位保留，**现役派发不得引用它**。

**策略：ue-eight-sections（A7 逐屏 UE + 大仓说明，语义型）** —— 八节的形状由模板定，内容由子 agent 按屏填，主 agent 收口校正。

**模板权威 = `templates/uiue-ue-template.md`**（读它，不要凭记忆写结构）：八节顺序与节名、页头固定字段、各表列（含字体 7 列）、语义/动态性统一用语、元素级锚定（表行锚 + 元素名）、页脚澄清锚、「UI 未覆盖」留位规则——一律以该文件为准；本策略只补流程与落位。

逐屏产出（一屏一文件，写者唯一）：

| 项 | 口径 |
|---|---|
| 路径 | `project/inputs/parsed_ui_ue/ue/<大仓>/<小仓>.md`（大仓 = `qa_` 去前缀；小仓 = 交付名，与 `project/runtime/uiue-parse/corpus/_meta/name_map.json` 一致） |
| 页头 | 交付名 + 内部标识 `UE_P<域>_<屏>` + page/域 + **UI 链**（`../ui/<大仓>/<小仓>/<小仓>.md`）与**总览链**（`project/inputs/parsed_ui_ue/总览.md` 相对路径）+ 效果图链 |
| 八节 | 按模板顺序逐节填；数据一律来自该屏 `ui/` 语料与 `project/runtime/uiue-parse/anno_map.json` 的屏旁备注（原文），**不用推断补语义** |
| 页脚 | 澄清锚固定行 → `project/inputs/parsed_ui_ue/澄清/<大仓>/<小仓>-澄清.md` |
| 越界禁令 | UI 像素/坐标不复制进 ue/（指回 ui/ 相对链接）；UE 语义不写进 ui/ |

**大仓级文档（唯一存放处）** —— 大仓（`qa_`）直接下一层、不属于任何单个小仓的两类内容（跨小仓跳转关系、场景/口径说明）落 `project/inputs/parsed_ui_ue/ue/<大仓>/_大仓说明.md`：

```bash
python3 scripts/mg_domain_doc.py --tree project/runtime/uiue-parse/anno_map.json --name-map project/runtime/uiue-parse/corpus/_meta/name_map.json \
  --root project/inputs/parsed_ui_ue --apply
```

- **原文照录、不做语义编造**（源 §8 硬口径）；`【NN-NN】` 屏引用按「与屏级 `name_map.anno` 一致」解析为**当前大仓内**的小仓名（映射按大仓限定——`【02-02】` 全局编号会跨大仓重号）；流程分支（是/否/等待超过 10s 后）**保持原文**，交澄清判定。
- 跳转关系同时进各小仓 UE「§六 界面跳转」（每条跳转落**起点屏**），大仓文档留完整原文表——两处口径同源，禁只写一处。
- `_` 前缀文件不计入屏文档数（门禁已排除）。
- rc 非 0 或产物为空 → 停步报告，**不得**手写 `_大仓说明.md` 顶替脚本。

**收口（主 agent 必做）**：① 逐屏验八节齐全、节名与模板逐字一致、页头字段完整；② 校验锚定（表行锚 + 元素名）与澄清文件互指；③ 去重（同一事实不在两屏重复承载）；④ 越界写入（ui/ue 互串）零容忍。

**post（后置门控）** —— 本步完成后确认**产出物**落盘；缺任 → 停步重做，不得自报完成：

```bash
for p in project/inputs/parsed_ui_ue/ue; do
  [ -e "$p" ] || { echo "post: 产物缺失 $p"; exit 1; }
done
echo "post: 产物就绪（1 项）"
```

**step 快照（全局回溯点）** —— post 通过后把**本步产物**单独提交并打快照 tag（幂等/非仓不停步；回溯用法见总纲 §步协议）：

```bash
python3 scripts/snapshot-git-checkpoint.py --trace-root project/traceability --stage uiue-parse \
  --node build-ue-docs --outputs "project/inputs/parsed_ui_ue/ue" --repo "" \
  --tag True --tag-prefix "yxspec"
```

**失败埋点（on-failure 协议）** —— 本步**任何失败先记 fault 再停步**（不记就停 = 丢现场；severity/字段纪律与可选参数见总纲 §步协议）：

```bash
python3 scripts/fault-capture.py record --trace-root project/traceability --stage uiue-parse \
  --node build-ue-docs --phase <gate|execute|post|dispatch|other> \
  --category <gate_missing_input|exec_error|post_missing_output|contract_mismatch|env_dep|prose_ambiguity|other> \
  --rc <失败命令退出码，机械抄> --repro "<可重放的失败命令行，机械抄>" \
  --evidence "<错误输出头几行/缺失路径，机械抄>"
```

> 本步收尾（台账/快照/埋点）按总纲「## 步协议」执行，收尾命令在同一轮响应中一并提交；未按协议收尾 = 本步未完成。
