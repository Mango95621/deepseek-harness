
> **本步原则**：Q2 是本命令唯一大的 AI 自由度，但拍板权不在脚本也不在 AI：证据打分与分级全部机械判定，「≤1 分 / 同分多候选 / 阈值收紧」一律进澄清，禁止无证据臆造绑定；一条触发源绑多个控件时必须全部登记，禁止只记第一个。半停止语义——澄清卡落盘即本轮 run 到此为止，等人工回填；回填后重跑本步（幂等：已回填条目以人工指定为准、不再重复投卡，未回填条目保持 matched 不进入动态化）。只读上游（v1 对照表 / dynamic-elements / ui 树），产物 = 回写后的 trigger-map + 澄清卡。

## 会话台账（Step级）

**step 指标台账** —— post 通过后**必须**追加一行（append-only；停步也照记；字段纪律与可选参数见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/ledger-step.py --trace-root project/traceability --stage ui-lvgl --node match-controls \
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

**策略：evidence（三路证据匹配 + 分级，Q2 脚本）** —— 对每条触发源条目，在目标页 v1 对照表 / `dynamic-elements.json` / ui 树中找候选控件，按 `project/traceability/mounts/rules/binding-rules.md` §2 打分（语义匹配 `2` 分 / 坐标佐证 `1` 分 / 动态登记 `1` 分，相容表见 §3），分级后**回写** `project/specs/ui-lvgl/ui-trigger-map-<spec_id>.json`。

```bash
python3 project/traceability/mounts/scripts/match-evidence.py --spec-config project/config/yxspec.json \
  --ui-dir project/specs/ui-lvgl --pages-dir project/specs/ui-lvgl/pages \
  --parsed-ui-ue project/inputs/parsed_ui_ue --answers-dir project/inputs/clarify/ui_lvgl_bind \
  --threshold auto_low --score-semantic 2 \
  --score-coord 1 --score-dynamic 1 \
  --auto-score 3 --auto-low-score 2 \
  --coord-tolerance 4 --keep 5 \
  --write --json
```

**分级**（源 phase-2.1 逐字；首期阈值 = `auto_low`）：

| 总分 | 分级 | 处置 |
|---|---|---|
| ≥ `3` | `auto` | 直接进入动态化 |
| = `2` | `auto_low` | 进入动态化，**列在报告中供抽查** |
| ≤1 分 / **同分多候选** / 无候选 | `needs_clarify` | 出澄清卡（clarify 策略投递） |

阈值收紧为 `auto` 时 `auto_low` 也升级为澄清（`--threshold auto`，由 `auto_low` 拨）。

**禁止**：无证据臆造绑定；一条触发源绑多个控件时必须**全部登记**（候选全留，不截成第一个）。`page_switch` / `ui_local` 不参与控件匹配（前者走页切换矩阵、后者走旁路登记）。

**半停止回收（本步是两段式的回收端）**：`--answers-dir` 指向澄清卡目录——人工回填后重跑本步即回收，以人工指定为准（`match_grade=manual`）：

| 卡片 `選:` 行 | 处置 |
|---|---|
| 留空 / `選:` | 接受卡上「推荐」候选（首选推荐），记 `status=matched` |
| `選: <组件名>` | 绑定到该控件（`matched_component` 覆写），记 `status=matched` |
| `選: none` | 确认不绑定任何控件 → `status=ui_local`（终绑步四项校验对 static/ui_local 跳过） |
| `選: defer` | 推迟决策 → 保持待澄清，下次仍出卡 |

未回填条目保持 `matched` 前的状态，**不进入动态化**（dynamic-apply 步只处理已定级条目）。

**语义匹配派发（源 Dispatch 节）**：单页条目量 > `50` 时，语义匹配可由宿主通用 subagent 承载（run.py 的机械打分仍为唯一回写者；subagent 只产出候选证据，不改 status）。派发纪律**落到工具调用粒度**：同一批次发出全部窗口内 worker 调用（或逐个 `run_in_background` 后统一等待结果），**禁止逐桶阻塞等待**（逐桶等待 = 实际串行，总耗时=各桶之和）。

> 幂等：`--write` 只更新被处理页的条目（其余原样保留），重跑同输入同结果；已回填条目按人工答案覆写。
> 坐标证据路不可用时（ui 树缺失/不可解析）如实标注「该路不计分」，**不臆造坐标**；无候选/语义未命中 → `needs_clarify`（并提示可能缺切图注释或 ui 树）。

**策略：card（澄清卡投递 + 半停止）** —— 把 `project/specs/ui-lvgl/ui-trigger-map-<spec_id>.json` 里**待澄清**条目（`match_grade` 空、或 `match_note` 含同分多候选/无候选、或阈值升级为澄清的 `auto_low`）按页渲染澄清卡，投递到 `project/inputs/clarify/ui_lvgl_bind/`。**不另造澄清机制**——通道是 `yxspec-clarify`（外部能力，本命令只投递不编排）。

**① 生成卡片**（每页一份：`project/inputs/clarify/ui_lvgl_bind/clq-ui-lvgl-<page>.md`）：

1. 读 `project/traceability/mounts/templates/clarify-card.md.tpl`，填 `{generated_at}` / `{spec_id}` / `{item_count}` / `{clarify_ratio}` / `{cards}`（写文件前 `project/inputs/clarify/ui_lvgl_bind` 不存在则建）；
2. `{cards}` 每条的**卡块格式**（回收段按此解析，格式变更须与 match 策略同批更新）：

```markdown
### SWR <swr_id> — <swr_brief>
- 触发源：`<trigger>`｜绑定类别：<binding_class>｜目标页：<page>
- 界面呈现：<ui_presentation>
- 候选：`<组件名>`（<score> 分：<evidence…>）｜…（无候选写「无」）
- 推荐：`<recommended>`（无候选写 `none`）
- 選:
```

3. **禁止**：改 SWR 编号、删候选行、代填 `選:` 行（签名级人工输入，AI 禁填）。

**② 半停止**：卡片落盘即本轮 run **到此为止**——向用户复述卡片路径与待澄清条数，提示：

> 控件绑定澄清卡已投递（`project/inputs/clarify/ui_lvgl_bind/`）。请人工填写各卡 `選:` 行后，重跑本步回收答案
> （`match-controls`：match 策略读 `--answers-dir project/inputs/clarify/ui_lvgl_bind` 以人工指定为准），
> 再 `--next` 进入 dynamic-apply。**签名/裁决由人工填写，AI 禁填。**

填写约定（源卡模板同口径）：`選:` 留空 = 接受卡上「推荐」；`選: <组件名>` = 绑定该控件；`選: none` = 确认不绑任何控件；`選: defer` = 推迟（下次仍出卡）。

**③ 未回填的条目**：`status` 保持原状、**不进入动态化**（dynamic-apply 只处理已定级条目）；本步幂等——重跑只对仍未回填的条目重新出卡，已回填条目由 match 策略覆写后不再进卡。

> 待澄清条目 = 0 时**不产卡片文件**（不建空目录）——post 门控按「待澄清=0 或卡片已落盘」成对判定。
> 投递只写 `project/inputs/clarify/ui_lvgl_bind/`（运行态三分区：流程产物落 project/ 内，禁 /tmp）。

**post（后置门控）** —— 本步完成后确认**产出物**落盘；缺任 → 停步重做，不得自报完成：

```bash
for p in project/inputs/clarify/ui_lvgl_bind project/specs/ui-lvgl; do
  [ -e "$p" ] || { echo "post: 产物缺失 $p"; exit 1; }
done
echo "post: 产物就绪（2 项）"
```

**step 快照（全局回溯点）** —— post 通过后把**本步产物**单独提交并打快照 tag（幂等/非仓不停步；回溯用法见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/snapshot-git-checkpoint.py --trace-root project/traceability --stage ui-lvgl \
  --node match-controls --outputs "project/inputs/clarify/ui_lvgl_bind project/specs/ui-lvgl" --repo "" \
  --tag True --tag-prefix "yxspec"
```

**失败埋点（on-failure 协议）** —— 本步**任何失败先记 fault 再停步**（不记就停 = 丢现场；severity/字段纪律与可选参数见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/fault-capture.py record --trace-root project/traceability --stage ui-lvgl \
  --node match-controls --phase <gate|execute|post|dispatch|other> \
  --category <gate_missing_input|exec_error|post_missing_output|contract_mismatch|env_dep|prose_ambiguity|other> \
  --rc <失败命令退出码，机械抄> --repro "<可重放的失败命令行，机械抄>" \
  --evidence "<错误输出头几行/缺失路径，机械抄>"
```

> 本步收尾（台账/快照/埋点）按总纲「## 步协议」执行，收尾命令在同一轮响应中一并提交；未按协议收尾 = 本步未完成。
