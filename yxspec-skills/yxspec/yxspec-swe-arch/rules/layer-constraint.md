# layer-constraint — ARCH-R1 分层约束

## 层级顺序（基线四层把 HAL/DRV 合并为 HAL_DRV）
```
LAYER_ORDER = {"APP": 3, "SRV": 2, "HAL": 1, "DRV": 1, "HAL_DRV": 1, "BSP": 0}
```

## 校验规则
`LAYER_ORDER[caller_layer] >= LAYER_ORDER[callee_layer]`（上层调下层）。

## 违规处置（ARCH-B5，零阻塞）
- 跳过该依赖条目（不入 `cross_module_contract.dependencies[]`）
- 输出诊断
- mapping 该依赖位记 `layer_violation_skipped=true`
- 记 UF（`layer_violation_skipped`）
- continue 到下一依赖

数据层已跳过的依赖，docgen 生成器层 ARCH-R1 兜底不再命中。

## 违规示例
- SRV 层模块调用 APP 层模块（`2 >= 3` 不成立）→ 上移业务逻辑至 APP 层，或引入事件总线解耦。
- HAL 调 SRV（`1 >= 2` 不成立）→ 同理。
