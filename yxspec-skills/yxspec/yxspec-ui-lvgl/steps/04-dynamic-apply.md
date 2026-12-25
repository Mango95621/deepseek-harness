
> **本步原则**：Designer 边界诚实——Designer MCP 无事件绑定/信号订阅能力，本步交付控件与绑定契约而非可运行交互；信号订阅/事件回调/页面跳转的实现属 SWE.4 swe-coding-do。不预造能力——探测不到即如实记录（state_light 按「双素材切换」契约定案），禁止臆断 Designer 支持某属性。操作纪律（承 mastergo-to-lvgl 红线）：一次 batch_update 只动一页（多页拆多个 batch）；组件名从 trigger-map 机械生成，禁止手起名；每页完成后 get_current_page_screenshot 目检 + 动态控件坐标一致性校验（对齐原贴图坐标，容差 0px）；每轮改完提醒用户在 Designer 点保存（AI 改动事务性，未保存关工程即全丢）；遇 NO_PROJECT_OPEN / AI_WORKSPACE_PATH_REQUIRED / AI_WORKSPACE_MISMATCH 立即停下告知用户，不盲试。禁止直接编辑 .bkprj 或写工程 assets/——一切走 Designer MCP。不重跑上游合成差值门控（动态化是有意偏离原稿，改用截图目检 + 坐标一致性校验）。

## 会话台账（Step级）

**step 指标台账** —— post 通过后**必须**追加一行（append-only；停步也照记；字段纪律与可选参数见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/ledger-step.py --trace-root project/traceability --stage ui-lvgl --node dynamic-apply \
  --action "<策略标识，<capability>/<impl>>" \
  --in <输入规模> --out <产出规模> --skipped <跳过数> --retry <重试数> --error <失败数> \
  --summary "<一句话 + 关键计数>"
```

**gate（前置门控）** —— 本步开始前确认**所需输入**就绪；缺任 → 停步，不得自报完成：

```bash
for p in project/specs/ui-lvgl project/specs/ui-lvgl/pages; do
  [ -e "$p" ] || { echo "gate: 输入缺失 $p"; exit 1; }
done
echo "gate: 输入就绪（2 项）"
```

**策略：designer-caps（Designer 能力探测，前置一次）** —— **本脚本不调用 MCP，也不应尝试调用**（实测：Designer bridge 只监听 Windows 回环，跨环境直连不通；MCP 握手由主 agent 的 MCP 客户端完成）。职责切分：脚本做环境预检 + 结果落盘；主 agent 用 `mcp__beken_lvgl_ui_designer__*` 执行 `batch_get`。

**① 环境/bridge 预检**（rc=3 = Designer 未运行 / bridge 不通 → 提示用户后停步，不盲试）：

```bash
python3 project/traceability/mounts/scripts/probe-designer-caps.py --check-env --port 39001 \
  --timeout 25 --snapshot project/traceability/invocations/ui-lvgl/probe-env.json --json
```

**② 打印待探测项与结果 schema**（主 agent 据此发起 `batch_get`）：

```bash
python3 project/traceability/mounts/scripts/probe-designer-caps.py --schema --json
```

探测四项（源 PROBE_ITEMS 逐字）：`component_visible_property`（组件是否支持 visible/hidden 类属性——用于 state_light 亮灭切换）/ `component_property_names`（显隐相关键名原文）/ `widget_types_available`（可创建控件类型，确认 `label` / `digitalclock` 可用）/ `font_available`（`montserrat` 可用？`alibaba_puhuiti` 字符集不全，实测禁用）。

**③ 落盘主 agent 的 MCP 探测结果**（把 batch_get 结论写成 schema 形态 JSON 后交给 `--record`）：

```bash
python3 project/traceability/mounts/scripts/probe-designer-caps.py --record <probe-result.json> --spec-config project/config/yxspec.json \
  --ui-dir project/specs/ui-lvgl --json
```

产物 `project/specs/ui-lvgl/designer-caps-{spec_id}.json`（有效 spec_id 代入）：`caps` / `designer_reachable` / `ai_workspace_path` / `probe_items_answered` / `probe_items_missing` / `notes`。**四项缺任一 → 复述缺项并停步**（未探测项禁止臆断）。

**state_light 承载决策**（脚本按 `component_visible_property` 直接给结论，落进 JSON）：

| 探测值 | 结论 |
|---|---|
| `supported` | Designer 内配置显隐（state_light 走组件属性切换） |
| `unsupported` | Designer 不支持 → UE 侧按**双素材切换契约**实现（本命令只定契约） |
| `unknown` / 未探测 | 禁止臆断，重新探测后再定 |

> 幂等：预检快照与 caps 落盘均覆盖写；重跑同环境同结论。探测结果**每个工程一次**即够（下游不重复探测）。
> 外部依赖（只读，不编排）：`mastergo-to-lvgl` 的 `scripts/wsl-launch-mcp.sh`（预检调用书，跨宿主按名探测；缺失只降级为 bridge 单路探测，不阻断）。

**策略：four-class（Designer 侧动态化执行，四分类）** —— 按 `project/specs/ui-lvgl` 里每条已定级条目的 `binding_class` 执行 Designer 侧动作；`state_light` 承载决策读 `project/specs/ui-lvgl/designer-caps-{spec_id}.json`（探测结论）。命名规则见 `project/traceability/mounts/rules/binding-rules.md` §4，字体/样式硬约束见 §5，拒绝清单见 §8。

| binding_class | Designer 侧动作 | 纪律 |
|---|---|---|
| `value_refresh` | 删贴图组件 → 按原坐标重建 `label` / `digitalclock`（可逆） | `font_size ≈ 切图内容高 ÷ 0.72`（上限 `160`）；字体**只用 `montserrat`**（`alibaba_puhuiti` 字符集不全，实测禁用）；`long_mode:"CLIP"`；数值白 `#FFFFFF` / 单位灰 `#8C8C8C` / 标题浅灰 `#DDDDDD`。单位文本若原稿为独立贴图且非动态，**保留贴图** |
| `state_light` | 确认状态素材对（`img_xxx_on` / `img_xxx_off`）在素材库；仅做命名登记 | 素材对命名由 trigger-map 机械生成；能力探测通过（`component_visible_property=supported`）则在 Designer 内配置显隐，否则记入**差异清单**由 UE 侧按双素材切换契约实现（本命令只定契约） |
| `page_switch` | **不改 Designer**；只产 `page-switch-matrix-<spec_id>.md`（终绑步产出） | 页跳转属 UE 实现 |
| `ui_local` | **不改 Designer**；登记清单（v2 表 `status=ui_local` 行） | 不入触发源闭环（V36 豁免口径） |

**操作纪律（源逐条，承 `mastergo-to-lvgl` 红线）**：

1. 一次 `batch_update` 只动一页；多页拆多个 batch。
2. 组件名从 trigger-map **机械生成**（`label_<语义名>_value` / `dclock_<语义名>` / `img_<语义名>_<on|off>`），**禁止手起名**。
3. 每页完成后 `get_current_page_screenshot` 目检，并对动态控件做**坐标一致性校验**（控件坐标 vs 原贴图坐标，容差 `0`px）。
4. **每轮改完提醒用户在 Designer 点保存**（AI 改动事务性；未保存关工程即全丢，恢复路径 = 按 v2 记录重放建控件 batch，素材库不受影响）。
5. 遇 `NO_PROJECT_OPEN,AI_WORKSPACE_PATH_REQUIRED,AI_WORKSPACE_MISMATCH` 立即停下告知用户，**不盲试**。

**留痕（本步产物）**：逐页结论写 `project/traceability/invocations/ui-lvgl/dynamic-apply.json`（JSON：`page` / 逐条 `{swr_id, component, binding_class, action, result, note}` / `unsupported_diff`（能力不足项与处置）/ `reminded_save` / `finished_at`）——Designer 工程内改动无仓内文件，本留痕 + 探测 caps 是本步可判定的落盘物。

**边界**：不重跑合成差值门控（该门控属上游静态还原的坐标/素材校验；动态化是有意偏离原稿，改用截图目检 + 坐标一致性校验）。禁止直接编辑 `.bkprj` 或写工程 `assets/`——一切走 Designer MCP。Designer 未运行 / 未开工程 → **停步上报**（probe 策略的 `--check-env` rc=3 或 MCP 错误码）。

> 幂等：以 trigger-map 的 `status` 为准——已 `dynamic_done` 的条目重跑不重复建控件；页面被重放（v1 变更）时按 stale-report 指引重跑本步。

**post（后置门控）** —— 本步完成后确认**产出物**落盘；缺任 → 停步重做，不得自报完成：

```bash
for p in project/traceability/invocations/ui-lvgl/dynamic-apply.json project/specs/ui-lvgl project/traceability/invocations/ui-lvgl; do
  [ -e "$p" ] || { echo "post: 产物缺失 $p"; exit 1; }
done
echo "post: 产物就绪（3 项）"
```

**step 快照（全局回溯点）** —— post 通过后把**本步产物**单独提交并打快照 tag（幂等/非仓不停步；回溯用法见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/snapshot-git-checkpoint.py --trace-root project/traceability --stage ui-lvgl \
  --node dynamic-apply --outputs "project/traceability/invocations/ui-lvgl/dynamic-apply.json project/specs/ui-lvgl project/traceability/invocations/ui-lvgl" --repo "" \
  --tag True --tag-prefix "yxspec"
```

**失败埋点（on-failure 协议）** —— 本步**任何失败先记 fault 再停步**（不记就停 = 丢现场；severity/字段纪律与可选参数见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/fault-capture.py record --trace-root project/traceability --stage ui-lvgl \
  --node dynamic-apply --phase <gate|execute|post|dispatch|other> \
  --category <gate_missing_input|exec_error|post_missing_output|contract_mismatch|env_dep|prose_ambiguity|other> \
  --rc <失败命令退出码，机械抄> --repro "<可重放的失败命令行，机械抄>" \
  --evidence "<错误输出头几行/缺失路径，机械抄>"
```

> 本步收尾（台账/快照/埋点）按总纲「## 步协议」执行，收尾命令在同一轮响应中一并提交；未按协议收尾 = 本步未完成。
