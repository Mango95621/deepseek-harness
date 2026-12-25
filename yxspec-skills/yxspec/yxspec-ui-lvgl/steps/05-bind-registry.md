
> **本步原则**：接口权威单向——msg_ids.h 与 registry 是权威，UI 侧迁就接口：禁止在本步杜撰 ID 或函数名，缺口只登记不改写（走澄清/CR 通道，由 SWE.3 / app_src 侧决策「新增 MSG_* ID」或「改绑现有 ID」）。主锚点是消息 ID 而不是接口函数（函数名只有约 64% 含语义，机制化接口语义全在参数里）。跨类别一律不匹配——这是把「故障灯」与「故障数据」分开的关键。静态展示元素保留 v1 行但 swr_id=—、status=static（静态与动态同表，UE 逻辑层只消费 status ∉ {static} 的行，本表是该页完整「户口本」）。只读上游，产物幂等覆盖（重跑刷新指纹）。

## 会话台账（Step级）

**step 指标台账** —— post 通过后**必须**追加一行（append-only；停步也照记；字段纪律与可选参数见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/ledger-step.py --trace-root project/traceability --stage ui-lvgl --node bind-registry \
  --action "<策略标识，<capability>/<impl>>" \
  --in <输入规模> --out <产出规模> --skipped <跳过数> --retry <重试数> --error <失败数> \
  --summary "<一句话 + 关键计数>"
```

**gate（前置门控）** —— 本步开始前确认**所需输入**就绪；缺任 → 停步，不得自报完成：

```bash
for p in project/specs/ui-lvgl project/specs/ui-lvgl/pages project/specs/sw-arch project/source/app_src/include/msg_ids.h project/config/signal-binding.json project/specs/sw-srs; do
  [ -e "$p" ] || { echo "gate: 输入缺失 $p"; exit 1; }
done
echo "gate: 输入就绪（6 项）"
```

**策略：registry-anchor（消息 ID 锚点绑定 + 终检，Q3 脚本）** —— 把匹配出的绑定绑到**正确的锚点**上，产出对照表 v2 与缺口清单，并做四项校验。锚点规则见 `project/traceability/mounts/rules/binding-rules.md` §6（§6.0 为何锚点是消息 ID / §6.1 category 约束 / §6.2 排序判别键 / §6.3 判定 / §6.4 状态语义 / §6.5 单向权威 / §6.6 辅助接口链）。spec_id 由 `project/config/yxspec.json` 派生。

```bash
python3 project/traceability/mounts/scripts/binding-registry-anchor.py --spec-config project/config/yxspec.json \
  --ui-dir project/specs/ui-lvgl --pages-dir project/specs/ui-lvgl/pages \
  --registry-dir project/specs/sw-arch \
  --registry-status-ok "pass,pass_with_override,partial" \
  --msg-ids project/source/app_src/include/msg_ids.h --signal-binding project/config/signal-binding.json \
  --srs-dir project/specs/sw-srs --template project/traceability/mounts/templates/ui-ue-mapping-v2.md.tpl \
  --keep 6 --write --json
```

**主锚点是消息 ID，不是接口函数**：对每条条目取「组件名 + SWR 标题 + 界面呈现描述」的概念集合，在 `binding_class` 允许的 category 内匹配 `msg_ids.h` 的 `MSG_*`：

| binding_class | 允许 category | ID 前缀 |
|---|---|---|
| `value_refresh` | `state_data` | `MSG_VEHICLE_*` / `CHARGE_*` / `CAST_*` / `SYS_TIME` |
| `state_light` | `state_indicator` | `MSG_IDT_*`（17 个） |
| `page_switch` | `queue_key` / `queue_page` | `MSG_KEY_*` / `MSG_PAGE_*` |

排序判别键 `= (-概念交集数, 有修饰词, ID 自身概念数)`：**判别键唯一 → `bound`**；并列 → `pending_clarify`；零命中 → `pending_new_api`（锚点缺口）。**接口函数降为辅助证据**（关键字匹配结果写入 v2 表末列「辅助接口」，不决定 status）。

**页切换类（`page_switch`）**：脚本只做事件 ID 绑定（`MSG_KEY_*` / `MSG_PAGE_*`，无命中或并列 → `pending_clarify`）。页切换矩阵**脚本不产出**，由本策略在 run.py 之后按 `project/traceability/mounts/rules/binding-rules.md` §7 列定义渲染 `project/specs/ui-lvgl/page-switch-matrix-<spec_id>.md`（列：`from_page` / `to_page` / `trigger` / `swr_id` / `msg_id` / `condition`；数据取 trigger-map 的 `page_switch` 条目 + 其 `target_pages`，`condition` 取 SWR 约束条件原文）——触发侧 `MSG_KEY_*` 与动作侧 `MSG_PAGE_PUSH/POP/...` 判别键并列时应**进澄清**（由业务判断绑触发侧还是动作侧），页跳转的实现属 SWE.4 UE 逻辑层。**无 `page_switch` 条目时不产该文件**（post 成对判定）。

**四项绑死校验（`rc=0` 才过；产物仍写出，由主 agent 处置）**：① v2 每行动态行的 `swr_id` 存在于 `id-map`；② `trigger` ⊆ signal-binding 键集或显式 `[UI-LOCAL]`；③ `msg_id` 存在于 `msg_ids.h` 且类别与 `binding_class` 相符；④ 无未闭环残留状态（`pending_*` 必须已逐条登记 registry-diff）。

**产物**：`project/specs/ui-lvgl/ui-ue-mapping-<page>.md`（v2，模板 `project/traceability/mounts/templates/ui-ue-mapping-v2.md.tpl`，文件头 frontmatter 记 spec_id / page / generated_at / sources{sw_srs,signal_binding,registry,msg_ids 的 sha256}）、`registry-diff-<spec_id>.md`（锚点缺口清单 + 处置通道）、`page-switch-matrix-<spec_id>.md`（有 page_switch 条目时）。**静态展示元素**保留 v1 行但 `swr_id="—"`、`status="static"`（静态与动态同表）。

**结果判定**：`ok=true`（无 problems）→ 本步完成，抄 `page_stats` / `diff_count` / `msg_id_count` / `interface_count` 进台账；`ok=false`（rc=2）→ **停步上报**：逐条复述 `problems`（校验①~④），按处置通道修正后重跑本步（禁止手改产物绕过——一切修正走重跑再生）。

> 幂等：`--write` 重算 `matched`/`dynamic_done`/`bound`/`pending_*` 全部条目并覆盖 v2 / diff / trigger-map（`bind_run` 记本轮指纹）；上游变更后由 stale-report 报过期、重跑本步即自愈。
> 单向权威：缺口**禁止**杜撰 ID——`pending_new_api` 与 `pending_clarify` 逐条登记 registry-diff，走 `yxspec-clarify` 或 CR 通道。

**post（后置门控）** —— 本步完成后确认**产出物**落盘；缺任 → 停步重做，不得自报完成：

```bash
for p in project/specs/ui-lvgl; do
  [ -e "$p" ] || { echo "post: 产物缺失 $p"; exit 1; }
done
echo "post: 产物就绪（1 项）"
```

**step 快照（全局回溯点）** —— post 通过后把**本步产物**单独提交并打快照 tag（幂等/非仓不停步；回溯用法见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/snapshot-git-checkpoint.py --trace-root project/traceability --stage ui-lvgl \
  --node bind-registry --outputs "project/specs/ui-lvgl" --repo "" \
  --tag True --tag-prefix "yxspec"
```

**失败埋点（on-failure 协议）** —— 本步**任何失败先记 fault 再停步**（不记就停 = 丢现场；severity/字段纪律与可选参数见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/fault-capture.py record --trace-root project/traceability --stage ui-lvgl \
  --node bind-registry --phase <gate|execute|post|dispatch|other> \
  --category <gate_missing_input|exec_error|post_missing_output|contract_mismatch|env_dep|prose_ambiguity|other> \
  --rc <失败命令退出码，机械抄> --repro "<可重放的失败命令行，机械抄>" \
  --evidence "<错误输出头几行/缺失路径，机械抄>"
```

> 本步收尾（台账/快照/埋点）按总纲「## 步协议」执行，收尾命令在同一轮响应中一并提交；未按协议收尾 = 本步未完成。
