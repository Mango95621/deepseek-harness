# mapping-rules — SWR→模块映射硬规则

## primary 归属硬规则
1. 业务需求 primary 必须落到业务编排模块；默认归属 APP 层。
2. SRV 层仅提供非功能性/基础能力扩展，默认不得承载业务需求 primary；被业务使用时写入 secondary/reference。
3. HAL / DRV / BSP 默认不得承载 SWR primary；非用户显式授权不得 `evolve`，只能 secondary/reference。
4. 现有 APP 模块无法承载业务需求时，**优先新增 APP 业务模块**，而非让 SRV/HAL 演进。

## 跨模块归属规则
- 跨模块 SWR 选业务入口/业务状态机/业务上报编排模块为 primary。
- 网络、存储、系统时间、加密、驱动、协议原语等能力提供方只作 secondary/reference。
- 只有纯基础设施需求且无业务入口时，才允许 SRV primary；rationale 必须标 `SRV-primary-exception` 并说明原因。

## 跨协议子能力归属（任务 3.1 规则 6）
当 SWR 标题或上游协议/产品文档**明示**某子能力归属某已规划子模块时，mapping 阶段 primary 必须填该子模块 MOD-ID，禁止把子能力独立拆成顶层 MOD-ID。rationale 必须引用上游明示来源（文档名+锚点）。

**HAL 调用约束**：子能力需求明示"仅调用 HAL 不修改 HAL"时，cross_module_contract.dependencies 必须补两字段（任务 9 落地，本 skill 仅记忆）：
- `forbidden_callee_layers`：列表（如 `["HAL"]`）
- `entry_points`：HAL API 白名单

## 协议内聚约束（§C.6，硬规则）
同一协议族的**协议实现类** SWR 的 primary 必须唯一落在该族的协议模块
（`module_catalog[MOD-ID].protocol_owner=true` + `protocol_family`/`protocol_families` 声明）；
业务模块只能 secondary/reference。**单一归属优先于负载均衡**：协议模块承载 primary 超负载阈值（H）时，
拆 `.c` 文件，**禁止**为摊平负载而把协议实现拆回业务模块。

- 协议族关键词表：`protocol-families.json`（领域级数据，随域维护；cohesion 门据此识别协议族）。
- **协议实现类**（→ primary 必须是协议模块）：报文/帧格式/组帧解帧/编解码/主题 Topic/订阅发布/
  连接保活/登录鉴权/命令字映射/透传/校验/跨协议映射/协议接口。
- **业务编排类**（→ primary 留业务模块，协议模块进 secondary）：上报触发/周期调度/状态机/
  业务处理/业务状态持久化/联动判定。
- **机械门**：`yxspec_swe_mapping_shard_parallel { mode: 'cohesion', familiesFile: '<protocol-families.json>', ... }`——违规 rc=14 停步；
  某族已声明关键词但尚无 `protocol_owner` 模块 → 只告警（候选清单），不阻断。
- **机械门只硬判单族行**：标题（协议族关键词）命中 **>1 个族**的行（如「蓝牙数据透传（1002H/1003H/1008H）」
  同命中 `ble` 与 `intercore`）或含业务动作词的行，登记 `mixed` 交人工裁决，**不阻断**——关键词字面命中
  不足以定族，误伤成本高于漏拦成本；真单族行仍硬核 primary 是否落在该族 `protocol_owner` 模块。
- 无协议模块承载某族协议实现时：**优先新增协议模块（或协议域子模块）**，而非让业务模块继续内联解析。
- 反例：把「X 协议链路」拆成与协议模块同级的独立模块 → 破坏单一归属；协议解析分散在业务模块 → 本规则拦截。

### C.6.1 组包/解包集中律（MUST，动作单模块·数据多模块）
同一协议族的**组包**（业务数据 → 完整报文）与**解包**（完整报文 → 结构化数据）动作，必须在**唯一一个**
模块内一次完成，禁止跨模块接力（半个模块拼头部、另一个模块拼载荷 = 违规）。**数据面放宽（对偶条款）**：
组包所需的字段数据可来自多个模块、解包结果可交给多个模块——数据来源/去向记 secondary +
`[data_source: …]` 标注（worker Step 1a 机制）；**字节级协议操作不随数据流拆分**：数据多进多出 ≠
协议操作拆分。

### C.6.2 无 owner 收拢（MUST）
某协议族尚无 `protocol_owner` 模块时，该族全部组包/解包类 SWR 的 primary 必须收拢到**映射内自洽的
唯一模块**（同一族不得两模块各持一半协议动作），rationale 标 `codec-cohesion-owner-candidate`；由主会话
在 ⑦/⑨ 裁决是否升格协议模块（升格走 module-granularity C.4 `split_from_parent`）。cohesion 门对该情形
聚合 `fragmentation` 告警（同族 codec primary 落 ≥2 个模块时给收归建议），不阻断。

### C.6.3 代码集中度（SHOULD，前向约束）
组包/解包实现收拢在模块内**专属文件**（命名模式 `<module>_<family>_codec.c` 或
`<module>_pack.c`/`<module>_parse.c`，family 取 `protocol-families.json` 键，不写死协议名）；业务 `.c`
只调用不内联协议字节操作。该约束写入模块 duty/rationale 后，由 freeze 超阈值拆分方案与下游 coding-plan
协议锚点（recv_handler → 解析+回包函数名）消费。

## 负载消化层级律（§C.7，硬规则：拆文件不拆模块）
- **任何模块**（不限协议模块）承载 primary 超负载阈值 H（单源 = freeze `LOAD_TH_H`，默认 20）→ 拆分
  手段是模块内部 `.c` 文件（module-granularity 内部组件粒度，无新 MOD-ID），**禁止为摊平负载新增或
  拆分 MOD-ID**。
- 负载（primary 数量 / 待执行 SWR 数 / 代码体积）**不构成**模块拆分理由；唯一合法拆分依据 =
  module-granularity C.1 三条件（独立协议规约 / 外部调用 / 独立演进）或 §C.6 协议域收归。负载均衡属于
  文件与任务编排层，不属于模块拓扑层。
- §C.6「单一归属优先于负载均衡」是本条在协议模块上的特例：协议模块超 H 同样只拆 `.c`，且额外禁止把
  协议实现拆回业务模块。
- 拆分方案落 freeze preview「建议」列，格式如 `<module>_core.c + <module>_<域>_xxx.c`（协议模块按
  C.6.3 命名）。机械口径见 freeze preview-format N/M/H/U 四值表；负载告警不阻断，负载拆 MOD-ID 禁止。

## ARCH-R1 分层约束（生成依赖表时逐条检查）
- 层级顺序：`LAYER_ORDER = {"APP":3, "SRV":2, "HAL":1, "DRV":1, "HAL_DRV":1, "BSP":0}`
- 校验：`LAYER_ORDER[caller_layer] >= LAYER_ORDER[callee_layer]`（上层调下层）。
- 违规 → **跳过该依赖条目 + 诊断 + mapping 该位记 `layer_violation_skipped=true` + UF + continue**（ARCH-B5 零阻塞）。
- 违规示例：SRV 调 APP（2≥3 不成立）；HAL 调 SRV（1≥2 不成立）。

## 映射策略自检（必须通过）
- `SWR-FUN-*` primary 默认不得落非 APP 层；例外时 `module_catalog[MOD-ID].primary_allowed=true` 且 `primary_allowed_rationale` 非空。
- `module_action=evolve` 必须追到 baseline MOD-ID 或源码独立模块身份；非 APP 层 evolve 需用户显式授权。
- 业务需求无现有 APP 模块承载 → 必须建议新增 APP 模块。
- `module_catalog` 中 `new` 不得绑定 `code_status=existing_mod`。
- `module_catalog` 中 `new_type=split_from_parent` 必须含 `parent_module` 与非空 `reuse_source`。
