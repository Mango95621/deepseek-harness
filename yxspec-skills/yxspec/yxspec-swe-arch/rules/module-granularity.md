# module-granularity — 模块粒度准则

## 三粒度级别
| 级别 | 特征 | MOD-ID | 代码位置 | IF 头 | 装配 |
|------|------|--------|---------|-------|------|
| 独立模块 | 独立业务域、独立生命周期 | 有 | `features/<name>/` | `<name>_if.h` | 独立装配位 |
| 子模块 | 父模块域内专业功能、复用父 IF | 有 | `features/<parent>/<subdir>/` | 可选，经父 IF 间接暴露 | 共享父装配位 |
| 内部组件 | 纯实现细节、无外部调用 | 无 | 父模块根 `.c/.h` | 无 | 无 |

## C.1 升格为子模块的硬条件（须同时满足）
1. 独立协议/接口规约（有独立协议文档或外部接口规范）
2. 外部调用需求（被父模块以外模块直接调用，或需独立演进）
3. 独立演进节奏（可能独立于父模块版本升级或替换）

> **反向声明（负载不是升格条件，mapping-rules §C.7）**：primary 数量多 / 待执行 SWR 多 / 代码体积大
> **不构成**升格子模块或新增 MOD-ID 的理由；负载的正确消化层级是模块内部 `.c` 文件拆分（内部组件粒度），
> 禁止为摊平负载拆模块。

## C.2 子模块编码约束
| 序号 | 规则 | 等级 |
|------|------|------|
| SM1 | 不得重复声明父模块已提供接口 | MUST |
| SM2 | init 禁止重复父模块已完成的资源分配（连接客户端、定时器池等） | MUST |
| SM3 | 通过父模块内部头文件访问共享能力，该头文件不对外暴露 | MUST |
| SM4 | 向外部暴露能力必须经父模块 `*_if.h` 间接提供 | MUST |
| SM5 | 装配序号与父模块相同，不独立占位 | MUST |

## C.3 代码基线检测（code-inventory 自动）
- 递归扫描 `features/` 子目录（深度 2），子目录名按通用命名+源码身份证据匹配。
- 输出 `type: "submodule"` + `parent_module`。
- 已有独立 MOD 身份（基线 MOD-ID 或源码 `MODULE_CREATE`+`REG_*_MODULE`）→ 承接新 SWR 判 `evolve`。
- 父模块根内部能力升格独立 MOD-ID → 判 `new` + `new_type: "split_from_parent"`（即使复用原内部代码）。
- 内部能力候选按通用证据识别（协议/链路/客户端类型常量 + 同能力函数族 + 无独立身份）；**禁止脚本写死某协议名**。

## C.4 MOD-ID 与 module_action 规则
`mod-swr-mapping.json` 内嵌 `module_catalog` 为唯一模块身份目录（不新增 module-registry.json）。
| 场景 | MOD-ID | module_action |
|------|--------|---------------|
| 基线已有独立 MOD | 复用原 | retain / evolve |
| 代码仅父模块内部实现 | 新分配 | new（`new_type=split_from_parent`，记 parent_module+reuse_source） |
| 原代码完全无实现 | 新分配 | new |
| 未匹配代码目录但可证已有独立模块 | 复用原 | evolve（rationale 写代码证据） |

新增 MOD-ID 分配：先保留 baseline `reserved_mod_ids` 与现有 catalog MOD-ID，再从 MOD-001 选最低未占用空洞；**禁止默认追加到最大 ID 之后**。源码宏数值仅作代码身份辅助证据，不直接映射 SW-ARCH MOD-ID。

## C.5 链路/客户端平级注册
父模块承载多链路/多客户端注册表时，新增链路以**平级 link_id** 注册，不得新增独立 MOD-ID 充当"二级父模块"。
- 命中任一即平级注册：新需求对应代码基线已有 `<PROTOCOL_FAMILY>` 链路占位但未注册；SWR 标题明示"在 <父模块> 下新增某协议链路"。
- `new_link_id = max(已占用 link_id 整数集) + 1`，禁止跳号。
- code-inventory 输出追加 `link_registrations[]`（parent_module / link_id / protocol_family / entry_point）。
- 反例：把"X 协议链路"独立拆为 MOD-NNN+1 放与父同级 → 破坏 SM2/SM5。
