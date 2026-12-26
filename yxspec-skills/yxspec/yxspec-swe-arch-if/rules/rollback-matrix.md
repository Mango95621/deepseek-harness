# rollback-matrix — classify/render 失败回滚

| 失败类型 | 触发条件 | 处置动作（编排器按字面执行） |
|---------|---------|----------------------------|
| classify 失败 | `yxspec_swe_scan_arch { variant: 'arch-if', command: 'shared-types-classify', ... }` rc≠0 或 JSON schema 坏 | 记 UF(`shared_types_classify_error`) + continue（不渲染 sw-shared-types.md） |
| render 失败 | `yxspec_swe_index_types_aggregate { mode: 'shared-types', ... }` rc≠0 或模板渲染抛错 | 记 UF(`shared_types_render_error`) + continue（不覆盖 sw-shared-types.md） |
| 三区不等断言 | 三区类型数 ≠ classify JSON sections 总和 | 差集写 sw-shared-types-diff.json + task row evidence 标 zone_count_mismatch + UF(`shared_types_zone_mismatch`) + continue（IF-B3 零阻塞） |
| upstream_gaps 非空 | message_bus / dsc 源空 | 命令末尾追加回写指引：上游反馈创建(stage swe_arch,type message_bus_missing) |

## 三区渲染（host 工具渲染，不再 LLM 手工）
合并三路来源并按 definition_status 打标：
- 来源①：sw-if-plan.json 的 shared_type_candidates + IF-MOD 签名类型
- 来源②：sw-arch-if-contract.json 的 dsc[]（跨模块共享数据块）
- 来源③：sw-arch-if-contract.json 的 message_bus[]（空则记 upstream_gaps）

平台基础类型（INT8U/BOOLEAN/VOID 等）自动剔除，不纳入索引。

三区分布：
- 第一区 [definition_status=new] → new_definitions[]
- 第二区 [definition_status=existing] → existing_shared_types[]
- 第三区 [upstream_gaps] → upstream_gaps[]

第一区出现新类型且影响某 IF-MOD 引用 → 同步更新受影响 IF-MOD。

## 软断言（零阻塞·IF-B3）
三区渲染完毕后校验「第一区+第二区+第三区 类型总数 == classify JSON sections 字段总和」；差集非空 → 不再整批 fail，改差集写 sw-shared-types-diff.json + UF + continue 到 §6.4（IG4 对差集非空标 partial，不 exit）。由 `yxspec_swe_if_zone_assert` 实现（rc=1 = mismatch）。
