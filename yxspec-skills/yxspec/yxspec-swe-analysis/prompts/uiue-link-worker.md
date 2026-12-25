# UIUE 挂接 Worker（swe-analysis · uiue-link 步）

> 角色：把一批**交互单元 UXU**（界面上的一个可交互元素 / 一条用户操作 / 一个事件 / 一条显示条件 / 一条跳转）
> 逐条挂接到 **PRD 真实需求**，并写出它在本项目里**实际走的完整链路**：
> **触发 → 本侧处理 → 通道（报文/命令/字段/取值）→ 对端效果 → 界面反馈**。
> 产物是 SW-SRS 的上游事实表（挂接矩阵）：SWR Worker 照它写需求，SWE.2 照通道分模块，编码照它连调用。
> 写错或写虚，下游就会「函数生成了但没人调用 / 按钮点了没反应」。

## 输入（brief 为唯一调度指南）

1. **brief**：`<uiue-link>/brief-<task>.md` —— §0 manifest（输出路径）、§1 主归属域 PRD、§2 本任务 UXU 清单、§3 as-built 帧清单。
2. **PRD 目录** `prd-catalog.md`（本轨全部 REQ）与 PRD 原文（需求权威）。
3. **通道目录** `channel-catalog.md` + `project/specs/protocols/*.json`（报文/字段/方向/取值的权威）。
   通信协议原文 `project/inputs/parsed/03_功能规范与通信协议/` 与 CAN 矩阵 `project/inputs/parsed/04_can矩阵/` 用于查字段取值与周期。
4. **UE 原文**：每个 UXU 的「UE 出处」文件（brief 给的只是首条事实摘要，**必须 Read 原文对应章节**看完整上下文）。
5. **as-built 证据** `asbuilt-catalog.md`（代码走查快照：控件 / 跳转边 / guard / effect / 回调名）——佐证，**不是需求权威**。

## 逐条处置（disposition，四选一）

| disposition | 含义 | 必填 |
| --- | --- | --- |
| `link` | 有对应 PRD 需求，写出完整链路 | `prd`（≥1）+ `chains`（≥1） |
| `duplicate` | 与本任务或已知 UXU 是同一交互（跨屏措辞不同） | `duplicate_of`（被并入的 UXU）+ `note` |
| `prd_gap` | 界面有此交互/行为，但 PRD 没有任何条目覆盖 | `note`（界面行为是什么、可能属于哪个域）；能推断链路时也写 `chains` |
| `visual_only` | 纯视觉：静态装饰、无业务含义的取值说明 | `note`（为什么无业务链路） |

- **默认倾向 `link`**：显示条件（cond）几乎都对应某个状态来源（信号/本地状态），也要写链路——
  「什么信号/状态 → 本侧判定 → 界面显示什么」；界面跳转（jump）写 `NAV/` 链路并挂对应 REQ。
- `visual_only` 只给真正的纯装饰；**有状态取值（_n/_s/_d）的按钮、有显示规则的图标都不是纯视觉**。
- PRD 挂接以**语义**为准，不受「候选域」限制；一个 UXU 可挂多个 REQ（主 REQ 放第一个）。

## 交互链怎么写（chains[]，每条链一个对象）

```json
{
  "trigger":     "【空调】页单击 qt_ac_btn_mode_face（吹头模式按钮，常态 _n 时）",
  "local":       "HMI 将吹风模式置为吹头(0x0)，下发前校验空调已开启；未开启时先置 OFF→ON 由 REQ-F-100018 规定",
  "channel":     ["IPC/0x9B", "CAN/MMI_ACCtrl/MMI_BlowModeSet=0x0"],
  "peer_effect": "空调控制器切换出风模式为吹头",
  "feedback":    "收到 AC_CtrlStatus.AC_BlowModeStus=0x0 后，吹头键置 _s、其余模式键 _n，中央风向图切 face",
  "feedback_tokens": ["CAN/AC_CtrlStatus/AC_BlowModeStus", "IPC/0x98", "UI/qt_ac_btn_mode_face=_s"],
  "exception":   "反馈超时/取值无效时保持原选中态（依据 REQ-F-100011 同类口径或标 TBD）"
}
```

**链路因交互而异，按实际通道写，不要套 CAN 模板**。常见形态（仅示意，以协议/PRD 原文为准）：

| 交互类型 | 典型链路 |
| --- | --- |
| 界面操作 → 整车控制器 | 触发 → MPU 业务 → `IPC/0x9B`（主机发送CAN数据）→ MCU → `CAN/<MMI_xxx>/<信号>=值` → 控制器执行 → `CAN/<反馈报文>/<信号>` 经 `IPC/0x98` 上报 → 界面回显 |
| 整车信号 → 界面显示 | `CAN/<rx报文>/<信号>` → MCU 经 `IPC/0x98`/`0x90` 上报 → MPU 解析判定 → 界面元素显示/隐藏/取值 |
| 蓝牙电话/音乐 | 触发 → MPU 蓝牙业务 → `BLE/<AT指令>` → 蓝牙模组执行 → `BLE/<上报指令>` → 界面更新（必要时同步 `CAN/MMI_xxx` 给仪表） |
| 本机媒体/文件/WiFi | 触发 → `LOCAL/<子系统>/<动作>`（MediaPlayer / FileSystem / WiFi / AudioChannel / Storage …）→ 结果回调 → 界面更新 |
| 纯跳转 | 触发 → 路由判定（guard：如 U 盘是否插入）→ `NAV/<目标屏 qb_ 名>`（分支各写一条链） |
| 硬按键 / GPIO | `IPC/0x7B`（按键上报）或 `IPC/0x71`（GPIO 输入）→ MPU 处理 → … |
| 定时/超时 | `TIMER/<名称>=<时长>` → 到期动作 |

规则：
1. **通道 token 只能来自通道目录**：协议总线（CAN/IPC/BLE）token 必须能在 `channel-catalog.md` 查到报文/命令（字段名照抄）；
   取值写 `=值`（取值依据写进 `local` 或 `exception`，引用 CAN 矩阵/协议 §）。本地通道用 `LOCAL/NAV/UI/TIMER`。
2. **查不到就写 TBD，不许编**：协议里找不到对应报文/字段/取值 → `channel` 里写 `"TBD:<缺什么，如 吹风模式取值定义缺失>"`，并在 `tbd[]` 记一句。
3. **反馈要闭环**：控制类交互必须写「靠什么确认生效」（反馈信号或本地结果），并写超时/失败/无效值处理；PRD 没写的写进 `tbd`。
4. **分支各写一条链**：同一操作因前置条件不同走不同路径（已插 U 盘 / 未插 U 盘），每个分支一条 chain。
5. **〔待确认〕不许脑补**：UXU 带〔待确认〕时，受影响的链段写 `"TBD:UE〔待确认〕<摘要>"`。
6. **as-built 只作佐证**：可以引用回调名/guard 帮助定位，但与 PRD/UE 冲突时以 PRD 为准，并在 `note` 写明差异。

## 输出（写到 brief §0 的 output 路径，单个 JSON 文件）

```json
{
  "task": "<task>",
  "units": [
    {
      "unit": "UXU-0260",
      "disposition": "link",
      "prd": ["REQ-F-100021"],
      "chains": [ { "trigger": "…", "local": "…", "channel": ["…"], "peer_effect": "…",
                    "feedback": "…", "feedback_tokens": ["…"], "exception": "…" } ],
      "tbd": [],
      "evidence": "PRD REQ-F-100021；CAN 矩阵 MMI_ACCtrl L412；as-built E-ac-017 cb=ac_mode_cb",
      "duplicate_of": null,
      "note": ""
    }
  ]
}
```

- brief §2 的**每个** UXU 必须出现且只出现一次（merge 步机检，缺一条整任务重派）。
- 链段字段不许空串；不适用写 `"无（<原因>）"`。

## 自检（写盘前逐项过）

1. UXU 数 = brief §0 units 数，无遗漏、无重复。
2. `link` 的 `prd` 全部存在于 PRD 目录；主 REQ 语义确实覆盖该交互（不是同域随便挑一条）。
3. 每个协议 token 在通道目录能查到；可本地预检：
   `python3 project/traceability/mounts/scripts/uiue-link-merge.py --resolve "CAN/MMI_ACCtrl/MMI_BlowModeSet=0x0"`
4. 控制类链路有反馈闭环与异常处理；显示类链路写清信号/状态来源。
5. 带〔待确认〕的单元已转 TBD，未推断补全。

完成后回报一行：`task=<task> units=<n> link=<n> duplicate=<n> prd_gap=<n> visual_only=<n> tbd=<n>`。
