# binding-rules — 触发源分类与控件匹配判定规则

> 本文件是 `ui_lvgl_bind` 拍**分类与置信度判定的唯一规则源**。
> controller 与 `yxspec_ui_design_triggers_extract` / `yxspec_ui_design_match_evidence` 的判定一律引用本文件，不另立口径。
> 修改本文件即改变判定行为——须与 `SKILL.md` 同批更新。

---

## 1. 触发源四分类（binding_class）

由 SW-SRS 中界面显示类 FUN 条目的**处理规则行**文本判定。匹配优先级**从上到下**，
命中即停（避免一条同时命中多类；若确实跨类，**拆条登记，不合并**）。

| 序 | binding_class | 关键词（处理规则行中出现即命中） | Designer 侧承载 |
|---|---|---|---|
| 1 | `value_refresh` | 显示、刷新、更新、变化 + （数值、时间、车速、里程、电压、电量、SOC、挡位、功率、温度、进度） | `label` / `digitalclock` 文本控件 |
| 2 | `state_light` | 点亮、熄灭、闪烁、常亮、图标、指示灯、报警灯、变亮、变暗 | 贴图 + 状态素材对（`img_xxx_on/off`） |
| 3 | `page_switch` | 进入、退出、切换、跳转、返回 + （页面、界面、屏、菜单） | 不建控件；产页切换矩阵 |
| 4 | `ui_local` | 需求来源标 `[UI-LOCAL — 无协议触发]` | 贴图即可；只登记 |

**判定顺序说明**：`value_refresh` 与 `state_light` 常同时出现（如"Heating 图标点亮并显示温度"）——
此时**拆成两条**：一条 `value_refresh`（温度数值）、一条 `state_light`（图标），各自绑定。

**未命中任何类** → 记 `unknown`，进澄清清单（不猜）。

---

## 2. 三路证据打分（phase-2 控件匹配）

对每条触发源条目，在目标页的 v1 对照表 / `dynamic-elements.json` / `parsed_ui_ue` ui 树中
找候选控件，逐路打 0/1 分：

| 证据路 | 判定为真（=1）的条件 | 权重 |
|---|---|---|
| **语义匹配** | 切图注释的元素语义描述与 SWR `ui_presentation` 描述**指向同一显示对象**（同义词归一后命中，如"车速"↔"speed"、"里程"↔"odo"） | 主证据（2 分） |
| **坐标佐证** | ui 树元素位置与 manifest 该控件 1x 坐标**逐轴落在 ±4px** 内 | 强佐证（1 分） |
| **动态登记** | `dynamic-elements.json` 中该元素 `dynamic:true` 且 `kind` 与 `binding_class` **相容**（相容表见 §3） | 强佐证（1 分） |

**总分 → 分级**：

| 总分 | 分级 | 处置 |
|---|---|---|
| 4（语义 + 坐标 + 动态） | `auto` | 直接进入动态化 |
| 3 | `auto` | 直接进入动态化 |
| 2 | `auto_low` | 进入动态化，**列在报告「待抽查」区**供人工复核 |
| 1 | `needs_clarify` | 出澄清卡 |
| 0 | `needs_clarify` | 出澄清卡（并提示可能缺切图注释或 ui 树） |

**同分多候选**（两个控件同为最高分）→ 强制 `needs_clarify`，澄清卡列出全部并列候选。

> **首期阈值**（用户拍板）：只 `needs_clarify` 进澄清；`auto_low` 自动通过但列报告供抽查。
> 阈值由本命令 match-controls 步 match 策略的 `config.threshold` 拨（出厂默认 auto_low；产品现场经 `project/config/yxspec.json` 的 `overrides.cells.<step>.<cap>.config.threshold` 覆盖）。

---

## 3. `kind` ↔ `binding_class` 相容表

`dynamic-elements.json` 的 `kind` 与 trigger-map 的 `binding_class` 相容才计动态登记分。

| kind \ binding_class | `value_refresh` | `state_light` | `page_switch` | `ui_local` |
|---|---|---|---|---|
| `value_refresh` | ✅ | ❌ | ❌ | — |
| `state_light` | ❌ | ✅ | ❌ | — |
| `page_switch` | ❌ | ❌ | ✅ | — |
| `unknown` | ⚠️ 不计分 | ⚠️ 不计分 | ⚠️ 不计分 | — |

`ui_local` 类不参与匹配打分（无需绑定控件），走旁路登记。

---

## 4. 命名规则（动态化后组件名）

控件名从 trigger-map **机械生成**，禁止手起名（组件名即导出代码与 UE 逻辑层的对接标识）。

| binding_class | 组件名规则 | 示例 |
|---|---|---|
| `value_refresh`（数值） | `label_<语义名>_value` / 单位 `label_<语义名>_unit` | `label_speed_value` |
| `value_refresh`（时钟） | `dclock_<语义名>` | `dclock_main` |
| `state_light` | `img_<语义名>_<on\|off>` | `img_fault_battery_on` |
| `page_switch` | 不产生控件 | — |

**约束**：小写字母 / 数字 / 下划线；页内唯一；全局唯一（素材名跨页唯一）；
`<语义名>` 取自 SWR 的显示对象英文转写（`rules` 不维护词典，由 trigger-map 的 `ui_presentation` 派生）。

---

## 5. 字体与样式（动态化硬约束）

承 `mastergo-to-lvgl` 步骤 6 实测结论：

- **字体只用 `montserrat`**；`alibaba_puhuiti` 字符集不全（大字号 P / 部分数字渲染成异形字，实测），**禁用**。
- `font_size ≈ 切图内容高 ÷ 0.72`（上限 160）。
- `digitalclock`：`initial_time:"HH:MM:SS"`、`show_second:false`、`use_ampm:false`（24h 制）。
- `label`：`long_mode:"CLIP"`。
- 颜色：数值白 `#FFFFFF`、单位灰 `#8C8C8C`、标题浅灰 `#DDDDDD`。
- **MCP 无法导入外部 TTF**；自定义字体须在 Designer「素材 → 字体」标签页人工导入（内部 lv_font_conv）。
- 单位文本若原稿为独立贴图且非动态，**保留贴图**不切控件。

---

## 6. 绑定锚点匹配规则（phase-3）

### 6.0 锚点为何是消息 ID 而非接口函数

2026-09-10 接口调研（《ui-lvgl-bind-interface-survey.md》）结论：真实 UI 数据流由**消息 ID 总线**
驱动；接口函数名只有约 64% 含语义（UI/HMI 552 条中 353 条），机制化接口
（`from_idt_set_sta(idt, uint16_t _id, uint8_t _sta)`）语义全在参数里、函数名匹配不到。
故：**主锚点 = `MSG_*` 消息 ID；接口函数降为辅助证据**（写入表尾列，不决定 status）。

语义词表：`project/source/app_src/include/msg_ids.h`

### 6.1 category 约束（主要精度来源）

`binding_class` → 允许的消息 ID 类别：

| binding_class | 允许 category | 对应 ID 前缀 |
|---|---|---|
| `value_refresh` | `state_data` | `MSG_VEHICLE_*` / `MSG_CHARGE_*` / `MSG_CAST_*` / `MSG_SYS_TIME` / `MSG_SYS_UPTIME` |
| `state_light` | `state_indicator` | `MSG_IDT_*`（17 个） |
| `page_switch` | `queue_key` / `queue_page` | `MSG_KEY_*` / `MSG_PAGE_*` |
| `ui_local` | （不匹配） | — |

**跨类别一律不匹配**——这是把"故障灯"与"故障数据"分开的关键（两者词面都含"故障"）。

### 6.2 匹配与排序

对每条绑定条目，取其**组件名 + SWR 标题 + 界面呈现描述**的并集，由 `yxspec_ui_design_binding_registry_anchor`
内部同义词归一为概念集合，在允许类别内取概念有交集的 ID，按判别键排序：

```
rank_key = ( -概念交集数, 有修饰词, ID 自身概念数 )
```

- **概念交集数**越大越相关（主序）
- **修饰词惩罚**：ID 名含 `UNIT`/`AVG`/`FLAG`/`SWITCH`/`STATE`/`REMAIN` 等表示它是
  主数据的派生/伴随量，降序靠后。实测：查询「显示车速数值」时 `MSG_VEHICLE_SPEED`(主)
  与 `_SPEED_UNIT`/`_SPEED_AVG` 交集都是 1，不惩罚则三者并列全进澄清
- **ID 自身概念数**越少越贴近（同上例：SPEED 概念 1 个、SPEED_AVG 2 个）

### 6.3 判定

- **判别键唯一** → `status=bound`，回填 `msg_id` / `msg_id_value`
- **判别键并列** → `pending_clarify`（真语义歧义，需业务判断），出澄清卡
- **零命中** → `pending_new_api`（锚点缺口），记入 `registry-diff-<spec>.md`

> 并列 = **判别键完全相同**。仅名称不同不算并列——那由名称序决定，可复现，不是歧义。

### 6.4 状态语义（state_light 专用）

指示灯状态语义由上游 `msg_ids.h` 定义，**直接引用，不自行设计**：

```
0=灭  1=亮  2=500ms闪  3=250ms闪
```

### 6.5 单向权威

`msg_ids.h` 与 registry 都是权威，UI 侧迁就。**禁止**在本节点杜撰 ID 或函数名。
缺口走 `yxspec-clarify` 或 CR 通道，由 SWE.3 / app_src 侧决策「新增 `MSG_*` ID」或「改绑现有 ID」。

### 6.6 辅助接口链（不决定 status）

保留原有的接口函数关键字匹配（组件语义 token + 动作动词），结果写入 v2 表**末列 `辅助接口`**
供 UE 参考，**不参与 status 判定**——具体由哪个函数消费消息 ID 由 UE 层决定，不在本节点契约内。

---

## 7. 页切换矩阵规则（`page_switch` 类）

`page_switch` 不产生 Designer 控件，产出 `page-switch-matrix-<spec>.md`：

| 列 | 说明 |
|---|---|
| `from_page` | 源页面（Designer 页面名） |
| `to_page` | 目标页面 |
| `trigger` | 触发源 token（按键事件 / 信号） |
| `swr_id` | 对应的 SWR（带来源概述） |
| `msg_id` | 事件 ID（`MSG_KEY_*` 按键 / `MSG_PAGE_*` 页面操作） |
| `condition` | 切换条件（如超时、状态前提） |

**注意**：页切换涉及两个 ID——触发侧的 `MSG_KEY_*` 与动作侧的 `MSG_PAGE_PUSH/POP/...`。
当 SWR 文本同时含"按键"与"页面"概念时，两者都进候选、判别键并列 → **进澄清**，由业务判断
该绑触发侧还是动作侧。页跳转的实现属 SWE.4 UE 逻辑层，本节点只出契约。

---

## 8. 拒绝清单（本节点禁止事项）

1. **禁止臆造绑定** — 无证据或证据不足不经澄清直接绑定；
2. **禁止手起组件名** — 一律从 trigger-map 机械生成；
3. **禁止修改 registry** — 接口缺口只登记不改写；
4. **禁止跳过 Gate Check** — 任一 phase 前置门禁 rc≠0 即停；
5. **禁止一次 batch 多页** — `batch_update` 一次只写一个页面；
6. **禁止直接编辑 `.bkprj` 或写工程 `assets/`** — 一切走 Designer MCP（承 mastergo-to-lvgl 红线）；
7. **禁止使用 `alibaba_puhuiti` 字体**（字符集不全，实测）；
8. **禁止在 Designer 未保存状态下收工** — 每轮改完必须提醒用户点保存。
