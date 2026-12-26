# Lessons from the 2026-08 controller migration batch

> 本文是 2026-08-28 试点项目 项目"16 个 controller 批量迁移 + 折叠 + 清理"实战经验的回灌。
> 目标：在批量折叠、双树同步和大范围路径替换时，补充 SKILL 主流程的实战检查。本文不覆盖 faithful prompt 和仓库级审计边界。

## 1. 命令=文件夹（单消费方折叠）应为默认终态

> **范围警示**：本节描述的 `stages/<short>/` 折叠形态与 `<SCRIPT_DIR>/<STAGES_DIR>` 占位符约定，是 试点项目 批次的**局部 target 形态**，不是通用规范；target 包形状以 `standalone-contract.md` 的「Target layout」（`SKILL.md/prompts/scripts/templates/rules`，无 stages/）为准。

- **单消费方 stage**（如 `swe-arch-mapping` 只被 `yxspec-swe-arch` 消耗）：仅"already"不够，应**折叠**进
  controller 的 `stages/<short>/`（含 SKILL.md + references + scripts，git mv 保 rename 历史），
  使"一个命令 = 一个文件夹"，可整包拷贝/删除/插入新项目。
- **折叠引用全部占位化**（由编排层派发 payload 注入；target 不写安装路径）：
  `<SCRIPT_DIR>`（已声明的 shared scripts）/ `<STAGES_DIR>`（controller/stages）/
  `<STAGE_DIR>`（本 stage）/ `<SKILLS_DIR>`（顶层引用型工艺）。source role location 只留在审计记录，不成为 target runtime path。
- **多消费者/工艺/工具**（编码规则、编译验证技能、device-*、docx 系等）留在顶层，以 `<SKILLS_DIR>/<name>/…` 引用；
  禁止复制（N 副本）——A/B 分类制不变。
- **跨 stage 引用**（如 contract 调 freeze 的 stamp）写成 `<STAGES_DIR>/<stage>/scripts/…`。

## 2. 批处理自检三件（防"无感错误"）

1. **目标路径字符串逐词核对**：批量脚本的 MOVES 表里曾把 `yxspec-swe-coding-plan` 拼错
   （缺 `spec`），stage 被移进错误目录—— move 完成后**先 `git status` 对账 rename 数量**
   （每个 move 一条 rename），再继续提交。
2. **精确字面替换 + 统计**：替换用"顺序敏感的精确 pairs"（先旧路径→`<SCRIPT_DIR>/`，
   再 `.claude/scripts/`→`<SCRIPT_DIR>/`），每文件输出 residual 计数；残余=0 才算通过
   （历史记载类允许保留，但必须在 ledger 记录条目）。
3. **git 状态灾难恢复**：index 异常（如 1000+ 幽灵删除 stale index.lock）→ 先确认工作树文件完好，
   再 `git reset`（mixed，不动工作树）复位 index；**不要**在锁/异常态上继续写操作。
   子模块场景注意：`git mv` 可能受 index.lock 影响——用 Move-Item + `git add -A` 等效路径并核对 rename。

## 3. 共享层双路径警示（子模块形态）

- `.agents/scripts`（内容根）与 `.claude/scripts`（legacy 归档副本）**可能成对存在**；
  修改共享工具（如 `yxspec_swe_scan_arch`）时**两处都要看**（本次出现"两侧各 1 行同改但未提交"的悬置状态）。
- `.agents/skills` 有"canonical（子模块）+ 根副本（harness 加载源，gitignored）"双树：
  改完 canonical 必须同步根副本（robocopy /E），否则会话加载的是旧内容。

## 4. 验证与审计口径（每个迁移照此验收）

- validator 参数名以宿主工具 `yxspec_product_validate_migration_package` 的 schema 为准；`recordRoot` 指向 `<repo>/.agents/migration-records/<target-skill-name>/`；
- 每命令审计八项：包形态 / validator PASS 语义关键点（参数、Step 序、人工确认点、退出码表、完成条件）/
  `.claude` 运行时残留=0 / 占位符无 `<...>` 残留 / 证据四件套 / 提交态 / 根副本同步；
- worker prompt 首轮采用 **faithful clone**：仅移除前导 discovery frontmatter，正文、标题、状态词和示例原样保留。浓缩或增强属于用户另行批准的 refinement。

## 5. 项目基础设施与框架依赖的区分

- `project/tests/**`（如 it-sandbox-prepare.sh、generate_it_report 等报告生成脚本）、CMakeLists 等**项目资产**= 引用型，
  迁移不复制不创建；缺失走 Gate 失败提示，不属于 A/B 分类。

## 6. 人工裁决点清单化

- 每个迁移 CHECKPOINT 2 必须列出**待用户裁决**的契约项（本次积累：git commit 自动 vs 人工、
  review token 矛盾（如 swe_detail_simple 无合法 token）以 ledger
  记录不裁决、产物命名内部不一致）。未裁决项不得写进 target 对应段（标 deferred-by-decision）。

source frontmatter 的 `model` 不是裁决项：按 harness metadata 移除并记录 provenance，不转换成能力档位。
