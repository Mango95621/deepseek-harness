# Controller skill template

在完成 source inventory、behavior ledger 和用户设计检查点后，复制下面的代码块为目标 `SKILL.md`。它只提供承载层；阶段、产物、gate、确认、retry、stop 和 commit 必须逐项来自 source。不存在的 source 行为写 `none observed`，不要因为模板有一个标题就新增行为。

````markdown
---
name: yxspec-<flow>
description: <one-line user-facing purpose>
disable-model-invocation: true
metadata:
  opencode/autoinvoke: false
---

# <Flow> controller

这是 `<flow>` 的 user-only controller。它承载 source 流程已证明的阶段顺序、产物、门禁、人工决策、重试、停止和提交语义；它不是 worker，也不是第二套业务实现。本 controller 不经任何旧 pipeline 重新路由。

## Runtime binding

随包资源（`prompts/`、`scripts/`、`templates/`、`rules/`）均按 package-relative 位置解析，并由实际加载的 skill/package 跟随 symlink。脚本按自身 realpath 定位同包资源；不要用固定父目录层级或安装目录字符串推导业务 workspace。

本轮 workspace 由宿主提供绝对 `workspace_root`；宿主未提供时，调用随包提供的 workspace resolver，并使用本 flow 已证明的 markers。resolver 返回唯一的绝对 `workspace_root` 与需要的业务目录；零候选或多候选时停止并报告 reason code。package root 不参与 workspace 推导。

运行时输入仅限本 package、业务 workspace 和本 controller 明确列出的 shared delivery closure。

## Authority

按 source 实际存在的规范分层：

- normative rules define the allowed space;
- this controller owns only the observed orchestration and control-plane decisions;
- project config/assets and invocation parameters instantiate one run;
- deterministic scripts/gates adjudicate the observed continue/retry/escalate/close decisions。

具体化不能违反规范；能机械判定的非法配置直接 block。同层冲突无法机械消解时返回 `NEEDS_CONTEXT`。若 source 没有对应规范文件，保留 source 的实际 fallback，并在 controller 中说明其证据。

## Preserved flow

按 source ledger 原样填写以下内容，不从模板推导：

| Phase | Inputs | Owner | Outputs | Gates | Completion criterion |
|---|---|---|---|---|---|
| `<phase-id>` | `<paths>` | `<worker/script/controller>` | `<paths>` | `<commands or none>` | `<mechanical check>` |

阶段之间按 source 的顺序和依赖推进。每个阶段只有在 source 规定的输出、自校和 gate 完成后才进入下一阶段。

## Dispatch (only when source has workers)

每个阶段只加载当前需要的 controller-private prompt。使用宿主提供的 generic fresh subagent；不要依赖 named custom agent、固定 model 或 harness 专属任务原语。每次 dispatch 传递：

```yaml
worker_role: <role>
prompt_path: <absolute package-relative prompt path>
prompt_file: <absolute project/traceability/spawn/dispatch/<role>-<worker-id>.md path of the rendered role prompt>   # default channel (LD-027)
prompt_sha256: <64 hex of that file; worker reads it first and verifies the hash, mismatch => failed/prompt_hash_mismatch>
# inline exception only: when the rendered artifact is ≲4KB AND concurrency=1, prompt_text (full body) may be used instead
workspace_root: <absolute resolved workspace root>
script_dir: <absolute package/shared script directory used by this dispatch>
attempt: <source-bounded attempt number>
run_parameters: <structured source parameters>
output_contract: <source-derived allowed paths and done criteria>
retry_fix_context: <only when source retries/fixes>
rules_inline:
  - slice_id: <slice id from contracts/slices/, inlined into this prompt by the controller>
    sha256: <64 lowercase hex of that slice file>
```

source 执行宪法的规则按 LD-015 以**切片内联**方式进入 prompt/controller 正文（迁移器生成时完成），dispatch 以 `rules_inline` 登记所用切片；不要求 worker 运行时读取任何切片库或迁移记录。模型、工具和推理强度由当前 harness 与用户配置决定，不在此 payload 中规定。

### Prompt rendering（LD-018，机械渲染）

渲染产物到 dispatch payload 的实例化遵循以下承载规则（盲派发，LD-027）。

一是**盲派发（blind dispatch，LD-027）**：controller 不得让渲染产物全文经过自身上下文——渲染、落盘、计 hash、派发四步全部由 shell 机械完成（`render_prompt.py ... > project/traceability/spawn/dispatch/<role>-<id>.md` → `sha256sum` → 派发），controller 只消费 stderr 诊断 JSON（replacements 计数）；禁止为派发而 Read 渲染产物全文，也禁止「Read 模板 → 物化 → 再 Read」的多趟循环。worker 以 `prompt_file`+`prompt_sha256` 交付（首个动作 Read+核对 hash，不符即 failed/prompt_hash_mismatch），核对通过后文件即唯一 role 依据。渲染产物文件名必须含 per-worker 唯一 id（同 role 并发严禁共用同一路径，共用会因重渲染截断造成假 hash 失败）。controller 不得为排查 hash 失败而 Read 渲染产物全文，排查只用 stderr 诊断行与 `sha256sum` 输出比对。

二是**确定性机械渲染**：渲染由随包脚本按 controller 在本 SKILL.md 声明的锚点映射表完成——先按最长锚点优先摘出全部裸值锚点，再以本轮 `run_parameters` 的权威值填充完整路径，填值后不再对已填值二次替换，杜绝双重残留；`run_parameters` 为权威执行值，与 prompt 正文示例冲突时以 `run_parameters` 为准。渲染输入只有包内 prompt 常量与本轮参数，不含 attempt、时间戳或环境状态——同桶同参数的任何重派（retry、增量重派、门控重入）重渲染必须逐字节一致，retry 的语义差异只由 `retry_fix_context` 承载。替换不由 AI 凭语义改写；渲染后残留锚点计数非零即渲染失败，不带残留派发。

三是**边界不变 + 派发双通道（LD-027）**：渲染只作用于交付副本，`prompts/` 原文保持 byte-faithful（存储副本的正文 hash 由迁移审计守门，写回即破坏忠实性）；渲染产物驻留内存、管道或仓库内 `.spawn` 临时文件，不落包内其它路径。通道由 controller 按机械规则自行判定（**不是用户决策点，禁止向用户提问**）：默认 spawn-file——controller 把渲染产物写入仓库内 `project/traceability/spawn/` 绝对路径，payload 以 `prompt_file`+`prompt_sha256` 交付，worker 首个动作 Read+核对 sha256，不符即 failed/prompt_hash_mismatch，核对通过后文件即唯一 role 依据，语义等同注入；仅当渲染产物 ≲4KB 且并发=1 时可退化 inline（`prompt_text` 全文注入）。两通道 payload 均登记 `prompt_sha256`；同桶同参数重派出同一 hash（渲染确定性）。worker 禁止读取 `prompts/<role>.md` 原件（未渲染）及切片库/审计目录充当 role 依据——禁的是未渲染定义件，不是渲染产物的合法落盘副本。hash 不符时的处置为「先重渲染一次比对，仍不符才 failed」——同桶同参数渲染逐字节一致，故可据此区分截断与真不一致。

锚点映射表（source 固定示例值 → 本轮真值的顺序敏感 pairs 与必含锚点清单）声明在本 controller SKILL.md，不放进 `prompts/` 目录；映射表由迁移器按各 prompt 常量与本 flow 的参数键生成后填入。

worker 只负责 source role 的输出和 source 规定的返回状态；controller 负责 workflow state、阶段状态、人工决策、attempt、retry、stop 和 commit authorization。若 source 没有 worker，删除本节。

## Phases and gates

将上方 phase table 展开为 source 的真实步骤。对每个 phase：

1. 准备 source 规定的输入和 runtime parameters；
2. 依 source 顺序运行 script 或派发 worker；
3. 检查 source 规定的 self-check 和输出；
4. 运行 source 规定的 gate，并保存其真实 envelope/sidecar；
5. 按 source 行为更新 state，决定继续、重试、升级或停止。

不要因为迁移而新增 capability preflight、workflow confirmation、running-session 选择或 gate；只有 source 已有，或用户单独批准，才能写入这些步骤。

## Failure, retry, stop and commit

将 source 的失败 reason、retry 上限、停止时机、用户取消语义和提交授权逐项写在这里：

| Trigger | Source-preserved action | Evidence/output |
|---|---|---|
| `<condition>` | `<retry/block/ask/stop/continue>` | `<path or reason>` |

缺失输入、写盘失败、坏 gate 或不可解析结果必须沿 source 的失败路径可见；不得合成成功。若 source 没有某项，明确写 `none observed`，不要从本模板补出默认政策。

## Finalization

完成 source 规定的最后 gate 和 artifact checks 后，按 source 的状态词报告结果、产物和未决项。提交严格沿用 source 的授权与时机；迁移不得额外增加确认，也不得把未授权提交解释为 controller 默认职责。
````

## Filling rules

- 替换所有 `<...>`，目标 `SKILL.md` 中不得留下迁移模板占位符。
- 保留 `disable-model-invocation: true`。**必须生成** `<target-skill>/agents/openai.yaml` 作为宿主显式调用策略（validator 硬性要求存在且含 `allow_implicit_invocation: false`）；它不是 worker role 目录，也不替代 `prompts/`。
- 旧 agent 正文只复制到 `prompts/`，首轮仅移除 leading YAML discovery frontmatter；不要加新 frontmatter、限制、标题或状态词。
- `model` 和 `tools` 是 source harness metadata，直接删除并写入审计 manifest；不翻译为模型名、推理档位、能力档位或工具 allowlist。
- source 执行宪法的规则在生成时按受众从 `contracts/slices/` 内联进本模板对应章节；dispatch 只登记 `rules_inline`（slice_id+sha256）。target 运行时对切片库零感知；内联时剥离切片自身的 frontmatter。不要恢复旧的全局角色目录。
- 只在 source 有 worker dispatch 且 prompt 正文含机械可替换锚点（示例 ID、文件名 slug、参数槽位）时，复制 [`../assets/render_prompt.py`](../assets/render_prompt.py) 到 target 的 `scripts/render_prompt.py`，并在 resources-manifest 以 kind=renderer 登记（byte-identical，reason 写明 migrator-authored carrier asset）；这份脚本不读取审计记录。渲染秩序、必含锚点与边界见 Dispatch 节「Prompt rendering」。
- source 产物命名带大小写或格式约定的（如产物文件名用小写 slug、字段值 ID 保留大写），按 source 事实填入 Preserved flow 的 Outputs 与 `output_contract`，并落成命令里的显式转换；这是如实搬运 source 行为，不作为通用规则新增。
- 宿主 shell 经命令替换消费 jq 输出时按目标 shell 事实处理行尾（Git Bash 下 `jq -r` 输出带回车符，取值赋变量或喂循环一律先 `tr -d '\r'` 剥离），并在每个消费点逐一落实、不留单一遗漏点；这是宿主承载容错，不改变 source 判定语义。
- 只在 source 有业务 workspace 时复制 [`../assets/resolve_workspace.py`](../assets/resolve_workspace.py) 到 target 的 `scripts/resolve_workspace.py`，并按 flow markers 调用；这份脚本不读取审计记录。
- 单消费者 script/template/rule 物理复制进 target；真实的第二个独立 consumer 才能进入 shared closure。见 [`resource-ownership.md`](resource-ownership.md)。
- 迁移记录、flow contract、prompt/script/resource manifest 和 ledger 只在审计目录生成。目标 controller 不引用它们；删掉审计目录后 target 仍必须可运行。
- 迁移完成只输出 `manual_cleanup_candidates`，不自动删除 source command/agent/pipeline；不自动 commit 或 push。
