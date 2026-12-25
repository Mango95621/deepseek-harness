# Standalone migration contract

本参考是 `yxspec-flow-migration` 的完整执行边界。它描述迁移器怎样分析一个目标仓库；其中的审计路径、source 路径和 manifest 路径都不属于生成 target 的运行时配置。

## 1. Source and audit binding

迁移开始时从目标仓库实际布局解析以下概念，并把绝对路径写入审计记录：

```text
REPO_ROOT              target repository root
COMMAND_ROOT           old command/entrypoint root, if present
SOURCE_AGENT_ROOT      old role directory, if present
SKILL_ROOT             canonical skill root, if present
TARGET_SKILL_DIR       generated controller package
MIGRATION_RECORD_DIR   REPO_ROOT/.agents/migration-records/<target-skill-name>/
```

`SOURCE_AGENT_ROOT` 只表示待分析的旧 role location；迁移器不创建全局 role directory，也不把它作为 target runtime dependency。目录名称不是契约，必须以实际 source 为准。

`MIGRATION_RECORD_DIR` 是 validator 和人工审计的中央输出。target 删除、改名或暂时隔离它后仍必须能运行；target controller 不读取其中任何 JSON、manifest、ledger 或 hash。

## 2. Target package

目标是一个显式调用的 user-only controller package：

```text
<TARGET_SKILL_DIR>/
├── SKILL.md
├── agents/openai.yaml        # required host invocation metadata (allow_implicit_invocation: false)
├── prompts/                  # controller-private faithful role bodies
├── scripts/                  # flow-local scripts and optional resolver
├── templates/                # flow-local runtime templates
├── rules/                    # flow-local runtime rules
├── references/               # flow-local runtime reference assets (conditional; see below)
└── contracts/slices/         # inlined slice provenance copies (conditional; see below)
```

`agents/openai.yaml` 仅表达 host 的显式调用策略，不存放 worker prompt。private prompt 不参与 skill discovery。已验证的 shared scripts/templates/rules/contract 不在 target package 内复制；它们必须进入审计声明的 delivery closure，并在 controller 中按 canonical binding 使用。

`references/`（条件目录）是 flow-local 的**运行时参考件**，不是文档区。source 有 worker 直读的附加材料时随包物理复制，controller 在派发时以 package-relative 绝对路径读取或整文件拼接；**缺失即中止派发**。事实先例：`yxspec-prd-analysis/references/dispatch-appendix.md`——controller 在派发每个 PRD worker 前必须 `cp "$PKG/references/dispatch-appendix.md" project/traceability/spawn/appendix-prd.txt`，缺文件即 `exit 9`，属**硬运行时依赖**。无此类 consumer 的 target 不建该目录。

`contracts/slices/`（条件目录）是 source 执行宪法按 LD-015 切片内联后随包保留的**溯源副本**：剥除切片 frontmatter、清除 `.claude/*` / `/yxspec:` / CLAUDE.md 等 LD-014 字面，**运行时零读取、仅人工参考**，target 不得引用 `contracts/` 任何路径；出处追溯以共享切片库 + `rules_inline` 的 sha256 为准（LD-029 要求切片语义变更时同步回填副本）。5 个已迁移包在用（yxspec-init / yxspec-clarify / yxspec-prd-analysis / yxspec-sys-clarify / yxspec-sys-analysis）。无宪法内联的 target 不建该目录。

旧 command、旧 role 和 legacy pipeline 在首轮保留为 source baseline/回滚；target 不通过 legacy pipeline 重新实现同一流程。删除由用户在所有节点完成后手动执行。

## 3. Runtime binding

生成的 controller 不维护 `SKILL_DIR`、`FRAMEWORK_ROOT`、`PROJECT_ROOT` 这类安装路径表。

- package-local `prompts/`、`scripts/`、`templates/` 和 `rules/` 按实际加载 package 的相对资源解析；脚本从自身 `realpath` 定位同包资源。
- `workspace_root` 由 host 传入绝对路径，或由复制进 target 的 `resolve_workspace.py` 按 flow-specific markers 从进程位置向上唯一解析。
- package root 只能用于 package-local resource lookup，绝不能参与 workspace 搜索；不使用固定 `.parent[N]` 推导业务根。
- workspace 零候选或多候选时停止并报告 `WORKSPACE_ROOT_NOT_FOUND` 或 `WORKSPACE_ROOT_AMBIGUOUS`；不得猜测。
- 运行时 shared resources 只有在 controller 明确列为 delivery closure 后才能使用。

resolver 模板见 [`../assets/resolve_workspace.py`](../assets/resolve_workspace.py)。复制到 target 的 `scripts/resolve_workspace.py`；它是只读 bootstrap，不读取审计目录、不写 state、不创建目录。

## 4. Authority and execution contract

按职责区分三层，不建立单一覆盖链：

```text
Normative authority       source constraints / execution contract → role prompt → controller control plane
Instantiation             project config/assets → invocation runtime parameters
Deterministic adjudication scripts and gates → persisted gate result for execution decisions
```

下层只能在允许空间内实例化或收窄上层规则；机械可判定的非法配置直接 block。gate result 对继续、retry、escalate 和 close 的执行决策是最终输入，但不重新定义规范。同层规则无法机械消解时返回 `NEEDS_CONTEXT`。

如果 source 有执行宪法，按 LD-015 切片体制处理：`.agents/contracts/slices/` 是纯生成期切片库，迁移器按受众选取切片、做内容三分修订后内联进 target prompts/controller，dispatch 以 `rules_inline`（slice_id+sha256）登记。target 运行时对切片库零感知；内联时剥离切片 frontmatter 并清除旧载体字面（LD-014）。历史全文注入机制（execution_contract）仅向后兼容既有记录，不用于新迁移。

## 5. Controller behavior

controller 仅承载 source 已证明的控制行为：阶段顺序、输入输出、gate、人工确认、并发、retry、stop、resume 和 commit authorization。每一项都必须有 source path、脚本/test/runtime evidence；没有 source 证据的行为写 `none observed` 或 deferred。

首轮允许的 carrier adaptation：

- command → user-only controller skill；
- named agent → host-native generic fresh subagent；
- agent body → faithful private prompt；
- source `name`/`description`/`tools`/`model` frontmatter → 删除并记录审计；
- single-consumer resource → physical copy into target package；
- proven multi-consumer resource → one canonical shared root + declared closure；
- fixed installation paths → package-relative resources + independent workspace binding；
- harness-specific dispatch primitive → neutral payload and controller-owned state；
- source execution constitution → slice inlining（`contracts/slices/` 生成期内联 + 内容三分 + `rules_inline` 登记，LD-015）；
- source prompt 机械可替换锚点 → 随包渲染脚本派发（`script-rendered-prompt-dispatch`，LD-018 渲染三则：复制 assets/render_prompt.py 为 target scripts、锚点映射表进 controller、prompts/ 正文保持 faithful）；交付走 **spawn-file 盲派发**（LD-027 三次裁决 / LD-032① 取代 LD-018 的「controller 单次 Read + 注入 prompt_text」承载方式）：默认 `project/traceability/spawn/dispatch/<role>-<per-worker-id>.md` + `prompt_sha256`，worker 首个动作 Read+核对 hash（不符先重渲染比对，仍不符才 failed/prompt_hash_mismatch），**渲染产物全文不进 controller 上下文**（渲染/落盘/hash/派发全 shell 机械，controller 只消费 stderr 诊断行；禁止为派发或排查而 Read 全文），worker 瘦回报（状态词/计数/产物路径，产物落盘不回传）；仅渲染产物 ≲4KB 且并发=1 可退化 inline（`prompt_text`）。通道选择是 controller 自主机械判定，不是用户决策点；同 role 并发严禁共用同一路径（LD-032②）。禁止 ruflo 系（LD-028）。

不自动添加 preflight、capability gate、workflow confirmation、running-session choice、retry/phase/artifact/commit policy、prompt restrictions、model/capability tiers 或业务抽象。

## 6. Prompt fidelity

每个 source role 先完整读取并保留不动，再把去掉 leading YAML discovery frontmatter 后的正文复制到 target `prompts/`。正文标题、顺序、状态词、示例、工具说明和措辞全部保留；不添加 frontmatter、Input/Output contract、self-check 或新限制。

首轮可移除的 frontmatter discovery keys 只有 `name`、`description`、`tools`、`model`。source 中出现未知 key、未闭合 frontmatter 或需要重写正文时停止，请用户决定 refinement。`prompt-manifest.json` 保存 source revision、删除字段及 source/body/target hash。

## 7. Resource ownership

按独立 consumer flow 分类，而不是按 caller 文件：

- 一个 verified flow → `flow-local`，物理复制到 target；
- 两个以上 verified flow 且契约兼容 → `shared`，使用唯一 canonical root；
- 文档引用但无运行时读取证据 → `reference-only`，不进入 target closure；
- 无法证明 → `deferred`，不移动。

脚本细节见 [`script-ownership.md`](script-ownership.md)，脚本、模板、规则和 resolver 的统一 manifest/closure 见 [`resource-ownership.md`](resource-ownership.md)。

## 8. Verification and status

先跑 source baseline，再在隔离 fixture 验证 target。至少覆盖：

- target package 在真实目录、skills 整体 symlink、单 skill symlink 和外置 package 下的资源解析；
- explicit workspace、ancestor marker、零候选和多候选；
- normal/empty/malformed input、gate envelope、exit code、artifact hash 和重复运行；
- source 已有的阶段顺序、并发、retry、确认、stop、resume 和 commit timing；
- audit directory 不存在时的 target smoke。

**终审硬门（LD-008，不可跳过）**：静态与 fixture 验证完成后必须实跑随迁移器携带的 validator 并保留原始输出——

```bash
python3 <本 skill 目录>/scripts/validate-migration-package.py <TARGET_SKILL_DIR> \
  --contract <record-root>/flow-contract.json \
  --legacy-command <旧入口路径> \
  --record-root <record-root>
```

退出码必须为 0（输出 `RESULT: PASS`）。任何 FAIL 项先修 target 或审计记录再重跑；不得用「模型自检通过」替代终审，也不得在 FAIL 状态下宣布迁移完成；`static-validation.md` 必须记录本次退出码与 FAIL→修复→重跑过程。没有 validator 证据的 `STATIC_PORTED=complete` 无效。

focused/static tests 只能产生 `STATIC_PORTED`。显式 harness invocation probe 才能产生 `ENTRY_PORTED`；要求的多 harness 同 fixture E2E 才能产生 `FLOW_PORTABLE`。模型不同导致的文本/粒度差异单独登记，不把它当成 controller equivalence 证据。

## 9. Completion and cleanup

完成静态迁移后，审计目录至少保存 component map、flow contract、prompt manifest、scripts manifest、resources manifest、static validation 和 migration ledger。每个运行时资源有唯一 owner、hash 和 closure；target 不依赖审计目录。

达到 `ENTRY_PORTED` 后只输出 `manual_cleanup_candidates`：旧 command、旧 roles、legacy pipeline 及已被 target 收编的 flow-local resources。迁移器不删除、不自动 commit、不 push。source 删除后需要复验时，用记录的 Git revision/path 执行 `git show`，不要复制另一套运行时 source。

## Completion criterion

迁移完成只在以下条件全部满足时报告 `STATIC_PORTED`：source control flow 有逐项 target 映射；private prompt 通过 faithful hash；每个 runtime resource 有明确 owner/closure；package/workspace binding 可从非默认 cwd 复验；target 删除整个审计目录仍可运行；**validator 终审实跑退出码 0（`RESULT: PASS`）且退出码与 FAIL→修复→重跑过程入档 `static-validation.md`（LD-008——终审是 `STATIC_PORTED` 的唯一机械前置）**；未完成的 harness、portability 和用户决策保持 pending。
