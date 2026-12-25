# UI↔UE 绑定契约（{page}）— 对照表 v2

> **spec_id**：{spec_id}
> **生成时间**：{generated_at}
> **上游指纹**：sw-srs `{sw_srs_sha}` / signal-binding `{signal_binding_sha}` / registry `{registry_sha}` / msg_ids `{msg_ids_sha}`
> **依据**：`rules/binding-rules.md`；本表是 SWE.4 编码的 UI 契约面（advisory 参考材料）。

---

## 阅读说明

- **主锚点是消息 ID**（`MSG_*`），不是接口函数。真实 UI 数据流由消息 ID 总线驱动：
  状态类走 Observer 模式订阅，事件类走队列模式。语义词表见
  `project/source/app_src/include/msg_ids.h`。
- **`辅助接口` 列仅供参考**（由组件名关键字匹配 registry 得到），**不决定绑定**——
  具体由哪个函数消费该消息 ID 由 UE 层决定，不在本节点契约内。
- **本表是该页的完整"户口本"**：动态绑定行 + 静态装饰行同表；UE 逻辑层**只消费 `status ∉ {static}` 的行**。
- `pending_*` 状态行表示锚点尚未就绪，**编码前必须先闭环**（走 `registry-diff-{spec_id}.md` 的处置通道）。

---

## 绑定表

| 组件名 | 素材名 | 坐标(x,y) | 尺寸(w×h) | 控件类型 | 需求编号 | 触发源 | 绑定类别 | 消息 ID | ID 值 | 状态语义 | 辅助接口 | 状态 |
|---|---|---|---|---|---|---|---|---|---|---|---|---|
{rows}

---

## 汇总

| 项 | 值 |
|---|---|
| 已绑定（bound） | {n_bound} |
| 锚点缺口（pending_new_api） | {n_new_api} |
| 待澄清（pending_clarify） | {n_clarify} |
| 页切换（page_switch） | {n_switch} |
| 本地交互（ui_local） | {n_local} |
| 静态装饰（static） | {n_static} |

---

## 状态图例

| status | 含义 | 编码前处置 |
|---|---|---|
| `bound` | 已绑到 `msg_ids.h` 的消息 ID | 可直接编码（UE 层订阅/发送该 ID） |
| `page_switch` | 页切换事件已绑到 KEY/PAGE 事件 ID | 可直接编码 |
| `pending_new_api` | `msg_ids.h` 无该类别的匹配 ID | 走澄清/CR，由 SWE.3 / app_src 侧新增 ID 或改绑 |
| `pending_clarify` | 多个并列候选 ID，需人工选定 | 澄清后回填 |
| `ui_local` | 纯本地交互，无协议触发（V36 豁免口径） | 无需绑定 |
| `static` | 静态装饰元素，无触发源 | 无需绑定 |

> **状态语义**（指示灯类）：`0=灭 1=亮 2=500ms闪 3=250ms闪` —— 定义于 `msg_ids.h`，
> 由上游维护，本表直接引用，不自行设计。
