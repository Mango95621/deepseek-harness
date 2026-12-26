# preview-format — 预览表格与质量决策维度

> 渲染来源：模块清单表 + 负载分析由 `yxspec_swe_scan_arch { variant: 'freeze', command: 'mapping-preview-render', mapping: '<mapping>' }` 机械渲染（机械列与 SW-ARCH §6 同源，AI 仅填 source_of_truth / parent_link 语义占位）；审核清单由 `yxspec_swe_scan_arch { variant: 'freeze', command: 'mapping-review-render', mapping: '<mapping>' }` 机械渲染。下列列定义供 AI 填语义占位与人工审核时参照。

## 模块清单表列定义
| 列 | 取值 |
|----|------|
| source_of_truth | baseline / codebase / both / conflict_unresolved（§A.1）；conflict_unresolved 必须任务 8 拍板，不得默认 |
| 链路注册 link_id | 链路管理型父模块下平级注册的链路 ID（§C.5）；非链路型填 null |
| parent_link | 当前 MOD-ID 注册到哪个父链路管理模块；顶层父模块填 null |

## 模块负载分析口径
- 已实现数 = 该模块 primary SWR 中 impl_status=existing 的条数
- 待执行需求数 = 承载需求数 − 已实现数（含 partial 与 new，均需编码/补全）
- 由 freeze 步 `yxspec_swe_freeze_user_confirm { mode: 'entry', json: true, ... }` 的 `load[]` 从 mod-swr-mapping.json 现算派生（与 SW-ARCH §6 同源）

### 负载阈值（强制 N/M/H/U 四值，禁自由措辞）
| 状态 | 条件 |
|------|------|
| N（正常） | 待执行 ≤ 10 |
| M（中） | 待执行 11~20 |
| H（高·须拆 .c） | 待执行 > 20（须在"建议"列写拆分方案，如"拆为 *_core.c + *_xxx.c"） |
| U（严重不均） | 模块间待执行极差 > 15（max−min>15，"建议"列点名两端模块；均衡手段 = 文件/任务级，非模块拆分） |

> **逐模块列取值**：`base_level` = 逐模块 **N/M/H** 原级（真实分级，始终可读）；`level` = 展示级 =
> `base_level`，仅当全局极差超阈时把**非 H** 模块的展示位标 `U`（**H 永不被 U 覆盖**）；
> `u_spread`（① `json: true` 全局布尔）+ `load_spread`（极差数值）= 全局不均信号。
> **U 是全局信号，不是逐模块级**：极差超阈时只把非 H 模块的展示位标 U，H 模块保留 `level=H`——
> 否则「H → 须写 .c 拆分方案」的触发被 U 抹平、preview 里不可见（曾整表全 U，H 丢失）。

> **单源**：上表阈值由策略 config `load_threshold_m: 10` / `load_threshold_h: 20` / `load_threshold_u_spread: 15`
> 定义（freeze 步 `yxspec_swe_freeze_user_confirm { mode: 'entry', ... }` 按 `thresholdM`/`thresholdH`/`thresholdUSpread` 参数读取，零内嵌默认），本表同步更新。

> **负载消化层级（全模块通用，mapping-rules §C.7：拆文件不拆模块）**：任一模块（**不限协议模块**）承载
> primary 超 H 阈值时，"建议"列必须写 `.c` 拆分方案；**禁以负载为由拆分或新增 MOD-ID**（模块拆分仅
> module-granularity C.1 三条件 / §C.6 协议域收归可授权）。协议模块在此之上叠加 §C.6 单一归属硬约束：
> 只拆 `.c` 文件、禁把协议实现拆回业务模块，"建议"列按 C.6.3 命名写方案（如
> `mqtt_core.c + mqtt_codec.c + mqtt_topic.c`）。协议内聚由 mapping 步 ⑨ `yxspec_swe_mapping_shard_parallel { mode: 'cohesion', ... }`
> 机械校验（rc=14 停步），负载告警不阻断。

## 模块质量决策初判表（C1~C5，元层面，无业务数字/阈值）
对每个 **new/evolve** 模块必填；retain 可选。答"否"也必须显式写（可追溯决策，非沉默缺失）。字段存在性由**本步机械门**兜底：freeze 步 `yxspec_swe_freeze_user_confirm { mode: 'entry', ... }` 逐 `module_catalog` 核 new/evolve 模块 `quality_decisions` 的 C1~C5 齐备且 `answer ∈ {是,否}`，缺失即 stderr 列名单 + `rc=2` 停步（仅校验字段齐全，不校验 design 内容）；同判据的 canonical 实现 = `yxspec_swe_scan_arch { variant: 'freeze', command: 'mapping-validate', requireArchComplete: true, ... }`（见本步 ①）。
- **C1 共享数据**：有无跨线程/跨 ISR 共享数据？有→声明保护方式（mutex/atomic/消息）。
- **C2 事件即时性**：有无"状态变化需立即响应"的事件？有→声明立即上报通道，不能只靠周期轮询。
- **C3 外部依赖失效**：有无外部依赖会断连/超时/无数据/异常？有→声明降级或兜底行为。
- **C4 资源/初始化生命周期**：init 失败如何回退？资源谁释放（cleanup 配对）？
- **C5 协议数据来源**：协议字段是否全部取自协议原文（而非"取用得到的"）？

**单源渲染（消除双写漂移）**：`module_catalog[MOD-ID].quality_decisions` 是唯一事实源。preview 表用 `yxspec_swe_scan_arch { variant: 'freeze', command: 'quality-decisions-table', mapping: '<mapping>' }` 从 JSON 渲染后粘贴，禁止手写表值；SW-ARCH.md 表由 `yxspec_swe_gen_sw_arch` 同源渲染。每格格式：`是：<一句话设计>` 或 `否`（answer 为空→`-`）。

JSON 形态（写入 module_catalog[MOD-ID].quality_decisions，**键名固定为 `C1`~`C5` 裸编号**——
带后缀变体键（如 `C1_共享数据`）不被 `mapping-validate --require-arch-complete` 识别，会报
"缺失或无 answer"；SI-22 canonical 样例）：
```json
"quality_decisions": {
  "C1": {"answer": "是", "design": "<一句话保护方式：mutex/atomic/消息 + 保护对象>", "derived_from": "<SWR-ID 或 baseline>"},
  "C2": {"answer": "是", "design": "<一句话立即上报通道，禁只靠周期轮询>", "derived_from": "<SWR-ID 或 baseline>"},
  "C3": {"answer": "是", "design": "<一句话断连/超时/无数据时的降级或兜底行为>", "derived_from": "baseline"},
  "C4": {"answer": "否", "design": "", "derived_from": "<SWR-ID>"},
  "C5": {"answer": "否", "design": "", "derived_from": "baseline"}
}
```
要点：五维**必齐**（答"否"也要显式写）；`answer` 只允许 `是`/`否`；`design` 一句话设计
（答"否"可空）；`derived_from` 填 SWR-ID 或 `baseline`。
