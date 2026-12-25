# docgen-flags — gen_sw_arch flag 语义

## glob 单文件化（防 argparse 崩）
`gen_sw_arch.py` 用 `Path(args.baseline_sw_arch)` 只接受**单一**路径；基线目录若有多份 `SW-ARCH-*.md`，glob 会被 shell 展开成多参 → argparse 报 `expected one argument`。**禁止直接传 glob**，必须先 `ls | sort | tail -1` 解析最新一份。

## --lenient（结构校验失败行为可配置）
生成器内建 4 项结构校验：章节重复 / 基线 §6+ 泄漏 / Mermaid 语法 / 模块表格行数。
- 不传 `--lenient`：FAIL → exit(1) 阻断。
- 传 `--lenient`（本 skill 默认）：FAIL → exit(2)（partial），产物标 `validation.status=partial` + UF（`structure_check_partial`）+ continue（ARCH-B12 零阻塞）。
- 检测逻辑（mermaid_node / 基线边界检测 / 结构校验）为通用框架，禁止修改检测本身；`--lenient` 仅切换 FAIL 退出码。

## rc 含义
| rc | 含义 |
|----|------|
| 0 | 结构校验 ALL PASS |
| 2 | partial（--lenient 下 FAIL）→ UF(structure_check_partial) + continue |
| 其他 | 未预期 → 执行期降级：UF + continue（不硬停） |

## 无基线（首次项目合法场景）
未找到基线 SW-ARCH → 跳过基线继承 + UF(`baseline_sw_arch_missing`) + 不传 `--baseline-sw-arch`（ARCH-B11 零阻塞）。

## 生成器覆盖内容
- §1~§5：目的范围 / 架构概述 / 分层 Mermaid / 架构特性 / 强制约束（基线逐字继承）
- §6：完整模块清单表格（基线+新增全部）+ 父需求明细子节
- §7：依赖表 / Mermaid 依赖图 / 消息总线 / DSC（从 cross_module_contract 渲染）
- §8：系统状态机 Mermaid 图（从 cross_module_contract.state_machines 渲染）
- §9：需求追溯矩阵
