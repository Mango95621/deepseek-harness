> 归属：swe-coding-verify-pc 命令级共享规则（run/fix-loop 两步共用）；随 stage assets/rules 走。

# PC 范围与根因分类 + failure_records（run 阶段下沉）

## out_of_pc_scope / env_blocked 判定（按 root cause 类型，非文件位置）

| 状态 | 适用 root cause |
|------|----------------|
| `out_of_pc_scope` | 1. PC twin 启动期真实 NV/PP 文件未初始化（存储驱动在 PC 桩默认 seed 下触发）<br>2. 真实硬件外设交互（蜂窝/卫星/模组寄存器访问）<br>3. 真实 OS tick 精度 / 信号量时序依赖 |
| `env_blocked` | 1. 静态资源路径缺失（项目约定配置文件未挂载）<br>2. 外部依赖服务不通（MQTT broker、串口等） |

不属于上述 → **必须进 fix loop**（即使 root cause 跨 `common/`）。

## S1 verdict 语义边界
`stable` 仅表示"被动空跑期间未观测到硬故障"，不等于"设备不会崩"。S1 不施加激励，对断电自保护、
低概率竞态等"需激励才暴露"的缺陷失明，这类缺陷需由集成/系统测试覆盖。

## failure_records 构造（步骤 5 build-spawn-params 前置）

PC 常用 failure_type（完整 type 表见 coding-fix-loop build_fix_context.py）：

| failure_type | 数据来源 | 必填字段 |
|--------------|---------|---------|
| `compile_error` | build 结果 errors[] | error_signature, candidate_modules |
| `protocol_compliance` | mqtt-check result（字段失配 / CMD handler 缺失 / 参数读写无回包） | case_id, field, expected, actual, protocol_anchor, retest_k, source_file, candidate_modules, fix_hint |
| crash / s1_unstable | crash.log / s1_stability.json | crash_signature / verdict_reasons, involved_files |

> `protocol_compliance` 结构化字段走 `extra_context`，字段级精准指引写 `fix_hint`；三元组卡死检测按
> `(case_id, field)` 细化，多字段协议缺陷可多轮逐个修复。共享基础设施守卫：存储管理类核心文件由分类器
> 拦截不入 candidate_modules，标 `anchor_blocked` 仅报告不自动改。
