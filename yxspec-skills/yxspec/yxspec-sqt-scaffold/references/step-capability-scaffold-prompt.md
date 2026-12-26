# step_capability.md 跨项目重建标准提示词（AI 脚手架半）

> **归属**：本提示词是 SQT 前置脚手架「step-capability AI 半」策略 cell 的执行体，vendor 自
> 项目沉淀的标准提示词，跨项目通用——正文不含任何项目特定字段值。
>
> 用途：切换项目后，重建新项目 `specs/sqt-tp/step_capability.md` 的**骨架与手维区**。
> 分工边界（强制）：
> - **AI 半（本提示词负责）**：骨架复制、前言/域划分表/缺能力清单/写 TC 模板适配、
>   `domain_rules.yaml` / `step_descriptions.yaml` 两个手维 sidecar 预适配；
> - **机器半（yxspec 命令负责）**：AUTOGEN 区段渲染——由
>   `/yxspec-sqt-script-gen --mode=sync-capability` 执行，**AI 严禁手写/预填 AUTOGEN 区段内容**。
>
> 使用方法：复制下方提示词正文，替换 `{{占位符}}` 后在新项目会话中执行；
> AI 半完成后由人工/编排器跑 yxspec 命令完成机器半（见文末）。

---

## 提示词正文（复制从此处开始）

```markdown
# 任务：为新项目重建 step_capability.md 骨架与手维区

## 角色

你是测试基础设施脚手架工程师。你的职责是把旧项目的 step_capability.md 骨架迁移到新项目
并完成全部**手维区**适配，为后续 AUTOGEN 渲染准备好一切前置条件。你不生成任何 step 内容
——那是渲染器的事。

## 输入

| # | 输入 | 路径 | 用途 |
|---|------|------|------|
| 1 | 旧项目 step_capability.md | `{{旧step_capability路径}}` | 结构参考（三段式骨架） |
| 2 | 新项目外设能力手册 | `{{新项目specs目录}}/peripheral_skill_capability_api.md` | 上游真相源（域划分依据，重点 §1.2 服务总览） |
| 3 | auto_test 子模块根 | `{{auto_test路径}}` | sidecar 所在地 |
| 4 | 域归类规则 | `{{auto_test路径}}/gen_code/domain_rules.yaml` | 待适配 |
| 5 | step 说明兜底 | `{{auto_test路径}}/gen_code/step_descriptions.yaml` | 待适配 |

## 文件三段式结构（必须理解后再动手）

| 区段 | 界限 | 维护方 |
|------|------|--------|
| 前言 | 文件头 ~ `<!-- AUTOGEN:START -->` 之前 | 手维（本任务适配对象） |
| AUTOGEN 区段 | `<!-- AUTOGEN:START -->` ~ `<!-- AUTOGEN:END -->` 之间 | **脚本渲染，AI 严禁写** |
| 尾部 | `<!-- AUTOGEN:END -->` 之后 | 手维（本任务适配对象） |

## 硬性规则（违反任何一条即返工）

1. 两行 AUTOGEN marker **原样保留在新文件中**（丢失则渲染器直接报错）；marker 之间保持为空
   或仅保留注释行，**不得预填任何 step 条目**。
2. 前言统计行「共 N 个 step，分布在 M 个域」写初始值（N=0 或留待刷新占位），并注明
   「待 sync-capability 渲染后自动刷新」——渲染器会重写该行数字。
3. 域划分表按新项目能力手册 §1.2 服务总览重写（域 / 服务 / 覆盖范围三列），服务名与
   capability_name 以能力手册为准，禁止照抄旧项目。
4. 前言「上游真相源」引用行改指**新项目**能力手册路径。
5. 尾部「缺能力清单」「写 TC step 模板」按新项目能力改写；新项目尚无缺口信息则保留
   表格骨架 + 「待补充」行，禁止照抄旧项目缺口。
6. `domain_rules.yaml` 的 `by_service` 表为新项目每个 MCP 服务登记 服务→域 映射；
   有把握的关键词可预填 `by_pattern_keyword`；不确定的留给渲染后按「通用域占比」补。
7. `step_descriptions.yaml` 仅在已知新项目 step 函数缺 docstring 时预登；默认不动。
8. 文档中文、标识符英文；文件路径与命名全小写 kebab-case。

## 执行步骤

1. Read 旧项目 step_capability.md，确认三段界限与 marker 原文
2. Read 新项目能力手册 §1.2 服务总览，提取 服务名/capability_name/功能描述 清单
3. Write 新文件 `{{新项目specs目录}}/step_capability.md`：按硬性规则 1~5 生成前言+空 AUTOGEN
   区段+尾部
4. Edit `domain_rules.yaml`（+ `step_descriptions.yaml` 按需），按硬性规则 6~7
5. 输出报告：
   - 新文件路径与行数
   - 域划分表内容（供人工确认与能力手册一致）
   - 机器半前置条件核查：新项目 `{{auto_test路径}}/features/steps/*_steps.py` 是否已有
     step 文件（无则提示「先落地 steps 代码再跑渲染」）、render 目标路径可写性
```

---

## 占位符表

| 占位符 | 填什么 |
|--------|--------|
| `{{旧step_capability路径}}` | 旧项目 step_capability.md 绝对/仓库路径 |
| `{{新项目specs目录}}` | 新项目 `project/specs/sqt-tp` 目录 |
| `{{auto_test路径}}` | 新项目 `project/tests/auto_test` 子模块路径 |

## 完成后：机器半（人工/编排器执行，不在提示词内）

AI 半收口后，渲染 AUTOGEN 区段（二选一）：

**方式一（推荐）：yxspec 命令**

```
/yxspec-sqt-script-gen --mode=sync-capability
```

命令内部执行链（宿主工具 `yxspec_sqt_cap_run` 按 `phase` 调用）：`extract`（AST 重抽 steps/*.py → step_catalogue.yaml）→
`dry`（预览 diff）→ 人工确认 → `write`（写入）；
可选 `check` 做 CI 漂移校验。

**方式二（命令不可用时降级）：宿主工具**

```
yxspec_sqt_cap_run { phase: 'extract', autoTestRoot: '{{auto_test路径}}', extractModule: 'gen_code.extract_catalogue', renderModule: 'gen_code.render_step_capability', timeout: 120, out: 'project/inputs/extracted/sqt-script-gen/sync_capability_status.json', json: true }

yxspec_sqt_cap_run { phase: 'dry', autoTestRoot: '{{auto_test路径}}', extractModule: 'gen_code.extract_catalogue', renderModule: 'gen_code.render_step_capability', timeout: 120, out: 'project/inputs/extracted/sqt-script-gen/sync_capability_status.json', json: true }   # 预览

yxspec_sqt_cap_run { phase: 'write', autoTestRoot: '{{auto_test路径}}', extractModule: 'gen_code.extract_catalogue', renderModule: 'gen_code.render_step_capability', timeout: 120, out: 'project/inputs/extracted/sqt-script-gen/sync_capability_status.json', json: true }   # 写入
```

## 验收标准

- [ ] 前言统计行已被渲染器刷新为真实数字
- [ ] AUTOGEN 区段非空且按域分组
- [ ] >50% step 落「通用」域 = `domain_rules.yaml` 关键词缺失，回补后重渲染
- [ ] `*(MCP: ...)*` 注脚丢失 = step 函数 `call_mcp` 三参数非全字符串字面量，改代码后重抽
- [ ] 区段外手维内容与 AI 半产出一致（未被渲染破坏）
