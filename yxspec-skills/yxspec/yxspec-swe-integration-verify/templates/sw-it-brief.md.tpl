# Briefing Pack — {group_name} ({group_id}) 集成测试

> swe-integration-verify Briefing Pack 结构基准（旧文 Step 4 模板逐字迁移）。
> `{group_id}` / `{group_name}` / `{level}` 等由编排器按分组替换；`[仅 L3]` 段 = level=L3 才产出。

## §1 分组元信息
- group_id: {group_id}
- group_name: {group_name}
- level: {L1/L2/L3}
- participating_modules: [MOD-XXX, MOD-YYY]
- covered_interfaces: [IF-XXX, IF-YYY]
- source_branch: {source_branch}
- sandbox_commit: {sha}

## §2 参与模块源文件 / 头文件
- MOD-XXX:
    src: features/xxx/xxx.c
    if:  features/xxx/xxx_if.h
    ddd: project/specs/sw-ddd-2026-001-ddd-modxxx.md
- ...

## §3 待测接口清单
| 接口 ID | 接口描述 | 定义文件 | 调用方 | 被调方 |
|---------|----------|----------|--------|--------|
| IF-xxx  | ...      | xxx_if.h | MOD-A  | MOD-B  |

## §4 信号流 / 数据流描述
- 起点模块 MOD-A (触发事件: xxx) → 接口/消息 xxx → 终点模块 MOD-B (响应: xxx)
- ...

## §5 故障注入点
| 故障点 | 注入方式 | 期望行为 |
|--------|----------|---------|
| AL 定时器失败 | Mocktimer_install_IgnoreAndReturn(0xFF) | 模块 init 返回 RTN_ERR |

## §6 Mock / Fake 边界
- AL 全 Mock：ia_*.h 对应的 Mock{header}.h
- Fake（保留信号流）：
    - dsc_if.h → fake_dsc.c（保留 pub/sub 可见）
    - msg_bus_if.h → fake_core_msg.c（保留消息路由）

## §7 测试框架规则
### 测试命名规范
test_it_{group_id_lower}_{type}_{scenario}
type ∈ {iface, sigflow, fault, e2e}

### CMakeLists 注册模板
[见 role prompt（it-worker）Phase 5]

### trace.yml 格式
[见 role prompt（it-worker）Phase 4]
