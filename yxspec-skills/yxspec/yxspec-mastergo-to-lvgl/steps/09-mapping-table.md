
> **本步原则**：对照表是**交付物**：组件名/素材名即导出代码与 UE 逻辑层的对接标识，必须见名知义（禁随手起名），且与 Designer 里真实存在的名字逐条一致（同名不覆盖会加 _copy 后缀——以实际入库返回的 assetName 为准）。本步在素材库去重**之后**生成，使「素材名」列反映最终库状态；若去重改过 `img_path`（组件名不跟着变），按改指向清单回填并留痕。语义列取自切图注释，缺注释时如实标注而非编造。上游交接件同源同批（v1 表的行集 = 对照表行集，命名权威唯一），动态性取切图注释 ＞ v4 语料 manifest 的 `dyn` ＞ 对照表说明，三源都判不出即 `dynamic=false`（**不编造**）；交接件的文件名与字段口径以消费方 `ui-lvgl` 的声明为准（改名即下游硬门⑤⑥ 失败），本命令不改写、不搬移下游产物。

## 会话台账（Step级）

**step 指标台账** —— post 通过后**必须**追加一行（append-only；停步也照记；字段纪律与可选参数见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/ledger-step.py --trace-root project/traceability --stage mastergo-to-lvgl --node mapping-table \
  --action "<策略标识，<capability>/<impl>>" \
  --in <输入规模> --out <产出规模> --skipped <跳过数> --retry <重试数> --error <失败数> \
  --summary "<一句话 + 关键计数>"
```

**gate（前置门控）** —— 本步开始前确认**所需输入**就绪；缺任 → 停步，不得自报完成：

```bash
for p in project/inputs/mastergo-lvgl/staging/import_list.json project/inputs/mastergo-lvgl/staging project/inputs/parsed_ui_ue/ui-v4; do
  [ -e "$p" ] || { echo "gate: 输入缺失 $p"; exit 1; }
done
echo "gate: 输入就绪（3 项）"
```

**策略：table-gen（资源命名对照表 + 上游交接件）** —— 两个子命令：`table` 产《资源命名对照表.md》（交 UE 逻辑层，**每页一份**），`handoff` 由前者 + v4 语料 + 切图注释产**下游 `ui-lvgl` 硬门⑤⑥ 要的两件上游交接件**。

**① 资源命名对照表（`table`）**：

```bash
python3 project/traceability/mounts/scripts/mapping-table-gen.py table --src project/inputs/mastergo-src \
  --staging project/inputs/mastergo-lvgl/staging --page "<页面名>" \
  --out project/specs/mastergo-lvgl/资源命名对照表.md --desc-map "" \
  --text-like "" \
  --product-config project/config/yxspec.json \
  --report project/traceability/invocations/mastergo-to-lvgl/mapping-table.json --json
```

- **产物**：组件名 ↔ 素材名 ↔ 坐标尺寸 ↔ 语义 的**全图层表** + 「动态数据 ↔ 逻辑接口建议」。语义列优先取切图注释（`00-*_切图注释.md`）或 `--desc-map` 给出的 `{素材名: 中文语义}`；**两者都没有时如实标注缺语义，不编造**。
- **文本类素材名清单**（`--text-like`）标记「现贴图占位、后续换文本控件」的层。源内置的默认清单是**某个产品的默认主页素材名**（产品专名，17 项）——**已剥离**：本命令默认从 `project/config/yxspec.json` 的数据节 `mastergo_text_like` 直读（小体量数据表随产品走），没有该键就不标注（不阻塞）。
- **与素材库去重的交互**：本步排在 asset-refine 之后，表内「素材名」列应反映**最终库状态**。若去重改过 `img_path`，**组件名不会跟着变**（MCP 不支持改名）——按改指向清单 `project/inputs/mastergo-lvgl/asset-dedup-plan.json` 回填素材名并在表内留痕，**不要按组件名反推素材名**。
- **命名纪律**：组件名/素材名全局唯一（页内组件名唯一）、C 安全（字母/数字/下划线、非数字起首）；这些名字就是导出代码与 UE 逻辑层的对接标识，**不许随手起名**。
- **多页**：每页各出一份（`--page` 与 `--out` 随页变），素材库为项目级、跨页去重自动生效。

**② 上游交接件（`handoff`；补跨命令契约缺口，源无此产物）**：

```bash
python3 project/traceability/mounts/scripts/mapping-table-gen.py handoff --page "<页面名>" \
  --mapping-table project/specs/mastergo-lvgl/资源命名对照表.md \
  --ui-dir project/inputs/parsed_ui_ue/ui-v4 --cutout-src project/inputs/mastergo-src \
  --pages-dir project/specs/ui-lvgl/pages \
  --mapping-v1-name "ui-ue-mapping-v1.md" \
  --dynamic-name "dynamic-elements.json" \
  --schema "yxspec.ui-dynamic-elements/v1" \
  --report project/traceability/invocations/mastergo-to-lvgl/mapping-handoff.json --json
```

产两件（落 `project/specs/ui-lvgl/pages/<页面名>/`，**每页一份**，**缺任一件下游 `ui-lvgl` 硬门⑤⑥ 即停步**）：

| 产物 | 内容（字段口径取自消费方） | 消费方判据 |
| --- | --- | --- |
| `ui-ue-mapping-v1.md` | 六列对照表 `\| z \| 组件名 \| 素材名 \| 坐标(x,y) \| 尺寸(w×h) \| 语义说明 \|` | `ui-lvgl` 硬门⑥（每页存在）；`match-controls` 的候选控件来源（`ROW_RE` 逐行解析该六列） |
| `dynamic-elements.json` | `{"schema":"yxspec.ui-dynamic-elements/v1","page":<页名>,"elements":[{component,asset,dynamic,kind,note}]}` | `ui-lvgl` 硬门⑤（≥1 页）；`match-controls` 的「动态登记」证据路（按 `component` 索引，读 `dynamic`/`kind`） |

**数据来源（三源，字段一律取自源件，禁编造）**：

1. **《资源命名对照表.md》**（本策略 `table` 子命令的产物）——**行集与命名权威**：v1 表的行与它逐行一致（组件名/素材名/坐标/尺寸原样搬），故下游按同一套名字找控件。
2. **v4 语料 manifest**（`project/inputs/parsed_ui_ue/ui-v4/**/<页面名>/manifest.json`，build-doc 步产物）——语义/动态性**佐证**：元素的 `sem` / `dyn` / `base` / `src_layer`。按「元素名 → ASCII 安全化名（bulk_v4 口径）→ 坐标(x,y,w,h)」三级匹配；三级都不中即如实记 `v4_unmatched`，**不猜**（同名屏歧义用 `` 显式指定）。
3. **切图注释 `00-*_切图注释.md`**（切图包内）——语义/动态性的**首选来源**（源 §1.2 口径：元素含义、动态性：点亮/闪烁/数值刷新）：按元素名在注释全文里取同段文本。

**动态性 → `kind` 映射**（值域 = 消费方 `binding-rules.md` §3 相容表 `value_refresh`/`state_light`/`page_switch`/`unknown`；来源优先级 **切图注释 ＞ v4 manifest 的 `dyn` ＞ 对照表「说明」列**，先判出结论者生效）：

| 文本线索 | `kind` | `dynamic` |
| --- | --- | --- |
| 含「静态」 | `unknown` | `false` |
| 换页 / 切页 / 切换页面 / 表盘页 / 挡位 | `page_switch` | `true` |
| 数值刷新 / 刷新 / 读数 / 伸缩 / 百分比 / 里程 / 速度 / 时间 / SOC / 电量 / 填充 | `value_refresh` | `true` |
| 点亮 / 闪烁 / 状态 / 显隐 / 显示 / 出现 / 消失 / 条件满足 | `state_light` | `true` |
| 其余但含「动态」 | `unknown` | `true`（有动态性但类别判不出 → 消费方该路不计分，如实标注） |
| 三源都没有关键词 | `unknown` | `false`（**不编造动态性**） |

元素集 = **全图层**（含静态元素，`dynamic=false`）——消费方 `load_dynamic_index` 按 `component` 建索引后逐个判 `dynamic`，给全量比只给动态项更有用；`ui_local` 类不参与打分，故不造该 kind。

**停步语义**：`handoff` `rc=0` 两件交接件落盘 / `rc=1` 落盘但**对照表行数 ≠ 该页 v4 manifest 元素数**（对照表按切图包生成、v4 按解析语料重建，不同批时必然不等——报数交人裁决，**不静默、不机械对齐**）/ `rc=2` 输入不可读（对照表缺失或无图层表行 / `--page` 含路径分隔符 / v4 树不可读）。`--json` 回报 `mapping_rows` / `dynamic_true` / `v4_matched` / `v4_unmatched` / `warnings`。

**post（后置门控）** —— 本步完成后确认**产出物**落盘；缺任 → 停步重做，不得自报完成：

```bash
for p in project/specs/mastergo-lvgl/资源命名对照表.md project/specs/ui-lvgl/pages/*/ui-ue-mapping-v1.md project/specs/ui-lvgl/pages/*/dynamic-elements.json; do
  [ -e "$p" ] || { echo "post: 产物缺失 $p"; exit 1; }
done
echo "post: 产物就绪（3 项）"
```

**step 快照（全局回溯点）** —— post 通过后把**本步产物**单独提交并打快照 tag（幂等/非仓不停步；回溯用法见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/snapshot-git-checkpoint.py --trace-root project/traceability --stage mastergo-to-lvgl \
  --node mapping-table --outputs "project/specs/mastergo-lvgl/资源命名对照表.md project/specs/ui-lvgl/pages/*/ui-ue-mapping-v1.md project/specs/ui-lvgl/pages/*/dynamic-elements.json" --repo "" \
  --tag True --tag-prefix "yxspec"
```

**失败埋点（on-failure 协议）** —— 本步**任何失败先记 fault 再停步**（不记就停 = 丢现场；severity/字段纪律与可选参数见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/fault-capture.py record --trace-root project/traceability --stage mastergo-to-lvgl \
  --node mapping-table --phase <gate|execute|post|dispatch|other> \
  --category <gate_missing_input|exec_error|post_missing_output|contract_mismatch|env_dep|prose_ambiguity|other> \
  --rc <失败命令退出码，机械抄> --repro "<可重放的失败命令行，机械抄>" \
  --evidence "<错误输出头几行/缺失路径，机械抄>"
```

> 本步收尾（台账/快照/埋点）按总纲「## 步协议」执行，收尾命令在同一轮响应中一并提交；未按协议收尾 = 本步未完成。
