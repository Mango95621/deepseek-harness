# needs-review-matrix — needs_review 决策矩阵

`needs_review` 接口**禁止进入 SWE.4 cross_module_api_contract[] 白名单**，必须在 IF-INDEX 保持 needs_review 状态直到 review_owner 完成升级判定。下游消费（SWE.4 plan 读 needs_review 后的上报/挂起）由 `SWE.4 编码计划流程` 定义，本阶段只负责标记。

## 升级路径
| 触发场景 | 升级路径 | review_owner（默认） |
|---------|---------|---------------------|
| 跨模块破坏性变更（接口签名/语义变化） | 上游架构确认 → 改 allowed 或保持 provider_only | SWE.2 架构师 |
| 涉及安全路径（ASIL B+） | 安全分析 → 加 saf_qm_required 字段 → allowed | 安全负责人 |
| 复用 SDK 接口（跨 BSP/HAL） | SDK owner 确认稳定性 + 签名不变 → allowed | SDK owner |
| 仅占位且当前无 caller | 保持 provider_only，不入 needs_review 队列 | （无） |

## 升级流程三步
1. IF-INDEX 添加 review_owner + review_reason（≥2 句说明）
2. review_owner 在 IF-INDEX 定版前（§6.2 完成前）拍板（allowed / provider_only / drop）
3. IF-INDEX 状态字段更新

下游 SWE.4 plan 读 needs_review 后的上报动作由 SWE.4 编码计划流程 定义，不在本阶段。

## 接口质量分级（§1.4.E，registry 消费）
| 条件 | quality 字段 | SWE.4 处理 |
|------|--------------|------------|
| 函数名以 _api / _api_N 结尾 | name_status=placeholder_like | 不作为稳定跨模块调用白名单 |
| 签名含 const void *request 泛型请求参数 | signature_status=generic_request_status | 不作为稳定跨模块调用白名单 |
| API 质量稳定且 caller/provider 明确 | call_permission=allowed | 可进入 cross_module_api_contract[] |
| API 泛型/占位但无 caller | call_permission=provider_only | 仅 provider 待实现接口证据 |
| API 泛型/占位且存在 caller | call_permission=needs_review | SWE.4 不得直接调用，必要时产生 unresolved |
