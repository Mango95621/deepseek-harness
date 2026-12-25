
> **本步原则**：结构权威是模板不是习惯：五节（一 界面分区 / 二 可见元素 / 三 显示条件 / 四 用户操作 / 五 界面跳转）+ 按需 §六 **只可全、不可乱序、不可更名**（模板权威 = `project/traceability/mounts/templates/uiue-ue-template.md`），页头固定字段（交付名 / `UE_P<域>_<屏>` / 域 / 元素数 / UI·效果图·总览链）缺一不可。数据分工单向：坐标、尺寸、类型、图片文件名一律留在 `ui/`，UE 正文只写「界面事实」，**不写 ASCII 布局图、不设元素 id 列、不设溯源节、不设「待确认」章**（MasterGo 没写的不写、不放占位，缺口进覆盖报告）。语义/动态性用产品化文字，**不臆造**：〔待确认：<冲突>〕仅用于 MasterGo 数据冲突/错挂。三种精简机制按分类清单执行：**状态栏公共件**（按名称模式识别，元素名以本屏 manifest 实名为准）每屏折叠一行指向 `ue/_公共/状态栏.md`；**组件切片帧**（manifest 0 元素）不出 ue，并入宿主屏 §二「叠加部件」；**同构屏**（元素集合 + 效果图逐字节一致）写别名文档。大仓级内容（`qa_` 直接下一层、不属于任何单个小仓的跳转关系与场景/口径说明）唯一归宿 = `ue/<大仓>/_大仓说明.md`：**原文照录、不做语义编造**。多 agent 派发时主 agent 收口，子 agent 按屏分工，每屏一写者。

## 会话台账（Step级）

**step 指标台账** —— post 通过后**必须**追加一行（append-only；停步也照记；字段纪律与可选参数见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/ledger-step.py --trace-root project/traceability --stage uiue-parse --node build-ue-docs \
  --action "<策略标识，<capability>/<impl>>" \
  --in <输入规模> --out <产出规模> --skipped <跳过数> --retry <重试数> --error <失败数> \
  --summary "<一句话 + 关键计数>"
```

**gate（前置门控）** —— 本步开始前确认**所需输入**就绪；缺任 → 停步，不得自报完成：

```bash
for p in project/inputs/parsed_ui_ue/ui project/traceability/uiue-parse/corpus/_meta/name_map.json project/traceability/uiue-parse/anno_map.json project/traceability/uiue-parse/full_frames.json; do
  [ -e "$p" ] || { echo "gate: 输入缺失 $p"; exit 1; }
done
echo "gate: 输入就绪（4 项）"
```

## 本步

### ① 分类（确定性，派发前必跑）

```bash
python3 project/traceability/mounts/scripts/ue_slim_migrate.py --classify-only
```

产出 `project/traceability/uiue-parse/ue-fragments.json`（组件切片帧 → 宿主屏 / 判定方式 / 屏外连续组）与 `ue-aliases.json`（同构组：主屏 + 别名成员）。规则：

| 类 | 判定 | 本步怎么写 |
|---|---|---|
| 组件切片帧 | manifest 0 元素 | **不写 ue**；其语义作为宿主屏 §二「叠加部件」组的一行（元素列链到切片帧 `ui/…/效果图.png`）；屏外连续组单列「屏外部件组」并在宿主 §六（或大仓说明 §五）登记一条归属待设计确认 |
| 同构屏 | manifest 元素集合（名/坐标/尺寸/切片）一致 **且** 效果图逐字节一致 | 主屏写全文；成员写别名文档（模板 §六）。元素集合一致但效果图不同 = 不同界面，写全文 |
| 常规屏 | 其余 | 按模板五节写全文 |

`rc` 非 0 或清单缺失 → 停步，不得凭目测判定伪屏 / 同构。

### ② 派发（per-screen，语义型）

**分窗**：按屏切窗，单窗 `6` 屏（同大仓优先整窗）；同时在飞上限 `4`。派发时**在同一批次发出当前窗口内全部调用**（或 `run_in_background` 后统一等待），**禁止**逐个阻塞串行。

**派发契约**（每个子 agent 的 prompt 必须自带）：

| 要素 | 内容 |
|---|---|
| 角色与唯一写目标 | 「你是 uiue-parse 的 UE 编写者；**只写**分配给你的这 N 屏 `ue/<大仓>/<小仓>.md`（MasterGo 没写的不写、不放占位），不改任何其它文件」 |
| 只读输入 | 该屏 `ui/<大仓>/<小仓>/`（md / manifest / note_join / 效果图）、宿主屏另带其叠加切片帧的 `ui/` 目录、别名屏另带主屏 ue、`ue-fragments.json` / `ue-aliases.json`、`project/traceability/uiue-parse/anno_map.json`、`corpus/_meta/name_map.json`、模板 `project/traceability/mounts/templates/uiue-ue-template.md`、契约 `project/traceability/mounts/references/uiue-output-contract.md`、`ue/_公共/状态栏.md` |
| 结构约束 | 五节 + 按需 §六，节名逐字一致；§二 表列 `元素 \| 语义与显示规则`，manifest 每个元素名都要出现（含折叠行 / 叠加部件行）；状态栏公共件（名称模式见模板 §五，实名取自本屏 manifest）≥3 个时折叠一行 |
| 原文保留 | note_join `element_notes` 每条唯一原文以 `〔设计注：原文〕` 留在对应元素行 |
| 信息来源（硬） | **UE 的一切内容只来自 MasterGo**：设计注/屏旁备注（`note_join.json`）、组件变体状态（manifest `variant`：集合 / 本帧取值 / 全部取值）、文本显示文字（manifest `text`）、元素名与层级。**禁止**整车实现、代码基线、行业常识、几何推导跳转、从元素名猜动态性；没有出处的不写（缺口进覆盖报告）。带 `variant` 的元素，该元素行必须逐字写 `〔变体：<set>｜本帧：<current>｜全部：<all 用 / 连接>〕`（机检核对），另用中文说明状态含义（只写取值名/设计注能支撑的）；集合只定义一态的如实写「设计稿仅提供 X 态」 |
| 零臆造 | MasterGo 没写的**不写、不放占位**（本技能不设澄清、不提问；缺口由覆盖报告承载）；`〔待确认：<原因>〕` 只用于 MasterGo 数据本身冲突/错挂（如屏旁备注挂到了别的屏）；状态栏公共件问题写入 `ue/_公共/状态栏.md`「未决项」节，由主 agent 汇总）；**禁止**推断补全，禁写「本帧为默认态」类帧描述 |
| 变体与素材 | `all` 是状态语义，**不是素材清单**：切图按帧按节点导出，未在本包任何帧渲染过的态没有图。写完后主 agent 跑 `scripts/ue_variant_asset_coverage.py` 生成 `extracted/uiue/variant-asset-coverage.json`；该清单报 **variant_foreign**（取值挂在别的元素名下，如 auto ← defrost）的行必须在正文补 `〔待确认：<冲突>〕`，否则 `ue_wave_accept.py` H1 判失败；`current_conflict`（同名同本帧取值但切图不同）由 H2 告警提示人工核对 |
| 输出契约 | 返回 `{written: [...], pending_marks: [{screen, item}], failed: [...]}` |
| 重试 | `retry_max` = `1`，重派带上次失败原因；失败一律上报，**禁止**主 agent 静默代写 |
| 纪律 | 不执行 git、不写台账、不越界改别人屏 |

### ③ 大仓级文档（按需）

```bash
python3 project/traceability/mounts/scripts/mg_domain_doc.py --tree project/traceability/uiue-parse/anno_map.json --name-map project/traceability/uiue-parse/corpus/_meta/name_map.json \
  --root project/inputs/parsed_ui_ue --apply
```

- **原文照录**；`【NN-NN】` 按 `name_map.anno` 解析为当前大仓内小仓名（映射按大仓限定）；流程分支保持原文；MasterGo 没写的不写。
- 跳转关系同时进各小仓 UE「§五 界面跳转」（每条落起点屏），大仓文档留完整原文表。
- 无大仓级内容不生成空文件；rc 非 0 → 停步，**不得**手写 `_大仓说明.md` 顶替脚本。

### ④ 收口（主 agent 必做）

1. 汇总状态栏问题去重写入 `ue/_公共/状态栏.md`「未决项」节；公共件显示规则按各屏写法与设计注收敛。
2. 跑 UE 机检，`rc=0` 才算本步完成：

```bash
python3 project/traceability/mounts/scripts/ue_wave_accept.py
```

   覆盖报告（缺口只在这里，不进 UE 正文）：`python3 project/traceability/mounts/scripts/ue_coverage_report.py` → `project/traceability/uiue-parse/ue-coverage.md`。
   检查：五节齐全 / 别名口径、页头 UE_P 与元素数、manifest 元素名全覆盖、设计注原文留存、无骨架占位、动态铁律、UI 链有效、无旧结构残留（ASCII 图 / 元素 id 列 / 溯源节 / 待确认章 / 残留澄清链接）。
3. 去重：同一事实不在两屏重复承载（同构屏走别名）；越界写入（ui/ue 互串）零容忍。失败屏重派或上报——**不静默吞掉**。

> 存量产物从旧「八节」结构迁移：`python3 project/traceability/mounts/scripts/ue_slim_migrate.py`（dry-run，报告与预览落 `project/traceability/uiue-parse/ue-slim/`）→ 确认后 `--apply`。已是新结构时脚本拒绝重跑。

**post（后置门控）** —— 本步完成后确认**产出物**落盘；缺任 → 停步重做，不得自报完成：

```bash
for p in project/inputs/parsed_ui_ue/ue project/inputs/parsed_ui_ue/ue/_公共/状态栏.md project/traceability/uiue-parse/ue-fragments.json project/traceability/uiue-parse/ue-aliases.json; do
  [ -e "$p" ] || { echo "post: 产物缺失 $p"; exit 1; }
done
echo "post: 产物就绪（4 项）"
```

**step 快照（全局回溯点）** —— post 通过后把**本步产物**单独提交并打快照 tag（幂等/非仓不停步；回溯用法见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/snapshot-git-checkpoint.py --trace-root project/traceability --stage uiue-parse \
  --node build-ue-docs --outputs "project/inputs/parsed_ui_ue/ue,project/traceability/uiue-parse/ue-fragments.json,project/traceability/uiue-parse/ue-aliases.json" --repo "" \
  --tag true --tag-prefix "yxspec"
```

**失败埋点（on-failure 协议）** —— 本步**任何失败先记 fault 再停步**（不记就停 = 丢现场；severity/字段纪律与可选参数见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/fault-capture.py record --trace-root project/traceability --stage uiue-parse \
  --node build-ue-docs --phase <gate|execute|post|dispatch|other> \
  --category <gate_missing_input|exec_error|post_missing_output|contract_mismatch|env_dep|prose_ambiguity|other> \
  --rc <失败命令退出码，机械抄> --repro "<可重放的失败命令行，机械抄>" \
  --evidence "<错误输出头几行/缺失路径，机械抄>"
```

> 本步收尾（台账/快照/埋点）按总纲「## 步协议」执行，收尾命令在同一轮响应中一并提交；未按协议收尾 = 本步未完成。
>
> `project/traceability/mounts/assets/dispatch-per-domain/prompts/legacy-uiue-worker.md` 是旧 7 段聚合链 worker（**LEGACY · 现役不跑**），**现役派发不得引用它**。
