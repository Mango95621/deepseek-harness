# contract-schema — cross_module_contract 数据格式

写入 `mod-swr-mapping.json` 的 `cross_module_contract` 字段，`yxspec_swe_gen_sw_arch` 从此渲染 §4/§7~§8。

```json
{
  "cross_module_contract": {
    "dependencies": [
      {"caller": "MOD-NNN", "callee": "MOD-NNN",
       "type": "API|MSG|CALLBACK", "desc": "依赖说明"}
    ],
    "dsc_items": [
      {"name": "数据项名", "type": "C类型", "writer": "MOD-NNN",
       "readers": ["MOD-NNN"], "sync": "mutex|semaphore|atomic|无", "desc": "说明"}
    ],
```

> **type 字段约束（ISSUE-11，mapping-validate 强校验）**：必须是 C 标识符
> （`^[A-Za-z_][A-Za-z0-9_]*$`；推荐以 `_t` 结尾的类型名或基础 C 类型）。禁止中文与
> 自然语言描述（如「定位数据结构体」）——该字段会被 shared-types-classify 当
> type_name 提取，中文描述名将连锁污染渲染 md 与 shared-types-validate。尚无实体的
> 新类型用规划名 `<name>_t`。

```json
    "state_machines": {
      "system_modes": [
        {"id": "MODE-001", "name": "模式名", "enter": "进入条件",
         "exit": "退出条件", "derived_from": "baseline"}
      ],
      "system_transitions": [
        {"from": "MODE-001", "to": "MODE-002", "label": "触发条件"}
      ]
    },
    "arch_characteristics": [
      {"name": "特性名", "desc": "一句话描述", "impl": "实现方式（模块/API）"}
    ]
  }
}
```

## 分析步骤
1. **继承基线** — Read 基线 SW-ARCH §7~§8，提取已有依赖/DSC/消息/状态机。retain 模块间依赖直接继承（caller/callee 均在 catalog 即有效）。
2. **分析 new/evolve 模块依赖**：
   a. Glob 模块源码目录（code_inventory[].dir）下 `*_if.h`/`.h`，提取已有 API。
   b. 新增依赖：可由 SWR 标题推断**候选**，但只有具备 `*_if.h`/源码调用或 message_bus 证据时才入 `dependencies[]`；无证据候选须本任务内向用户逐条确认处置（采纳→补证据后入；驳回→丢弃记原因），**不得以"待确认"带入 docgen**。基线继承依赖（步骤 1）不受此证据约束。
   c. 判定依赖类型：API（函数调用）/ MSG（消息总线）/ CALLBACK（回调注册）。
3. **DSC** — new/evolve 是否需模块间共享数据；每条指定 writer + readers（MOD-ID）。
4. **消息总线** — type=MSG 的依赖渲染为消息总线条目；基线已有复用，新增跨模块消息写新条目。
5. **状态机** — 基线系统状态机逐字继承；业务特定状态机（链路/电源）生成后手动补。
6. **架构特性** — 基于 catalog + 契约推导，禁照搬其他项目；每条写描述 + 实现模块/API。
