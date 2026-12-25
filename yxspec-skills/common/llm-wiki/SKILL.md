---
name: llm-wiki
description: LLM Wiki —— 构建与查询互链 markdown 知识库（Karpathy LLM Wiki 模式的本 harness 适配版）：raw 原始层 / wiki 页面层 / SCHEMA 规范层三层结构，摄取→交叉引用→查询→lint 四类操作。当用户要求创建/维护/查询 wiki 或知识库、摄取资料源、健康检查知识库时触发。
version: 2.2.0
author: Hermes Agent（原版）；YXSpec Team（harness 适配与中文化）
license: MIT
platforms: [linux, macos, windows]
metadata:
  tags: [wiki, knowledge-base, research, notes, markdown, rag-alternative]
  category: research
  adaptation_note: 2026-09-15 审计整改——原第三方 skill（Hermes Agent 生态）全英文且依赖本 harness 不存在的 web_extract/search_files 工具；本版完成中文化与工具映射（web_extract→WebFetch/webReader、search_files→Grep/Glob、read_file→Read、execute_code→Bash）。
---

# llm-wiki — 互链 markdown 知识库

> 模式来源：[Andrej Karpathy's LLM Wiki pattern](https://gist.github.com/karpathy/442a6bf555914893e9891c11519de94f)。
> 与传统 RAG（每次查询从零重新发现知识）不同，wiki 一次编译知识并持续保持最新：
> 交叉引用已就位、矛盾已标记、综合页反映全部已摄取内容。
> **分工**：人类策划来源、主导分析方向；agent 负责摘要、交叉引用、归档与一致性维护。

## 触发条件

用户要求：
- 创建 / 构建 / 启动一个 wiki 或知识库
- 摄取（ingest）、添加资料源到已有 wiki
- 在已有 wiki（配置路径存在）上提问
- lint / 审计 / 健康检查 wiki
- 在研究语境中提到「wiki」「知识库」「笔记」

## Wiki 位置

经环境变量 `WIKI_PATH` 设置；未设置时默认 `~/wiki`。wiki 就是一个 markdown 目录，
可用 Obsidian / VS Code / 任意编辑器打开，无数据库、无特殊工具依赖。

```bash
WIKI="${WIKI_PATH:-$HOME/wiki}"
```

## 三层架构

```
wiki/
├── SCHEMA.md           # 规范层：约定、结构规则、领域配置
├── index.md            # 分节内容目录（每页一行摘要）
├── log.md              # 按时间的动作日志（append-only，逐年轮转）
├── raw/                # 第 1 层：不可变原始素材
│   ├── articles/       # 网络文章
│   ├── papers/         # PDF / 论文
│   ├── transcripts/    # 会议记录 / 访谈
│   └── assets/         # 图片 / 图表
├── entities/           # 第 2 层：实体页（人物/组织/产品/模型）
├── concepts/           # 第 2 层：概念/主题页
├── comparisons/        # 第 2 层：对比分析页
└── queries/            # 第 2 层：值得留档的查询结果
```

- **第 1 层 raw/**：不可变。agent 只读，绝不修改。
- **第 2 层 wiki 页**：agent 拥有的 markdown 文件，由 agent 创建/更新/交叉引用。
- **第 3 层 SCHEMA.md**：定义结构、约定与标签分类法。

## 会话开始必须先定向（CRITICAL）

对已有 wiki，**任何操作前先定向**：

① **Read `SCHEMA.md`** —— 理解领域、约定与标签分类法。
② **Read `index.md`** —— 了解现有页面与摘要。
③ **Read `log.md` 最近 20~30 条** —— 了解近期活动。

未定向就操作会导致：为已存在实体建重复页、漏交叉引用、违反 schema 约定、重复已完成工作。
大型 wiki（100+ 页）在新建任何页前，还要先用 **Grep** 搜一遍主题关键词。

## 初始化新 wiki

1. 确定 wiki 路径（`$WIKI_PATH` 或询问用户；默认 `~/wiki`）
2. 创建上述目录结构
3. 询问用户 wiki 覆盖的领域（要具体）
4. 按下方模板写 `SCHEMA.md`（按领域定制）
5. 写初始 `index.md`（分节表头）
6. 写初始 `log.md`（创建条目）
7. 确认就绪并建议首批摄取来源

### SCHEMA.md 模板（按领域裁剪）

```markdown
# Wiki Schema

## Domain
[本 wiki 覆盖什么 —— 如「AI/ML 研究」「竞品情报」]

## Conventions
- 文件名：小写 + 连字符，无空格（如 `transformer-architecture.md`）
- 每个 wiki 页以 YAML frontmatter 开头（见下）
- 页间用 `[[wikilinks]]` 链接（每页至少 2 条出链）
- 更新页面时必更新 `updated` 日期
- 每个新页必须加入 `index.md` 对应节
- 每个动作必须追加到 `log.md`
- **溯源标记**：综合 3+ 来源的页面，在论断来自特定来源的段落尾追加 `^[raw/articles/source-file.md]`

## Frontmatter
  ```yaml
  ---
  title: 页面标题
  created: YYYY-MM-DD
  updated: YYYY-MM-DD
  type: entity | concept | comparison | query | summary
  tags: [来自下方分类法]
  sources: [raw/articles/source-name.md]
  # 可选质量信号：
  confidence: high | medium | low        # 论断的支持强度
  contested: true                        # 存在未解决矛盾时置位
  contradictions: [other-page-slug]      # 冲突页面
  ---
  ```

`confidence` / `contested` 可选但推荐：lint 会把 `contested: true` 与 `confidence: low`
的页面提请用户复核，防止弱论断悄悄固化为「wiki 事实」。

### raw/ frontmatter（再摄取漂移检测）

```yaml
---
source_url: https://example.com/article
ingested: YYYY-MM-DD
sha256: <正文（frontmatter 之后）的十六进制摘要>
---
```

同一 URL 再摄取时重算 sha256 比对：一致则跳过，不一致标记漂移并更新。

## Tag 分类法
[为领域定义 10~20 个顶层标签。新标签必须先登记到这里再使用。]

## 页面阈值
- **建页**：实体/概念出现于 2+ 来源，或单来源的核心主题
- **补页**：来源提及已有页面覆盖的内容
- **不建页**：顺带提及、细枝末节、领域外内容
- **拆页**：超过 ~200 行——拆子主题并交叉链接
- **归档页**：内容被完全取代——移入 `_archive/` 并从 index 移除

## 实体页 / 概念页 / 对比页
- 实体页：概述 / 关键事实与日期 / 与其他实体的 `[[wikilinks]]` 关系 / 来源引用
- 概念页：定义 / 当前认知状态 / 开放问题与争论 / 相关概念链接
- 对比页：对比对象与动机 / 对比维度（优先表格） / 结论或综合 / 来源

## 更新策略（信息冲突时）
1. 比对日期——新来源一般取代旧来源
2. 真矛盾则双立场并存（带日期与来源）
3. frontmatter 标记 `contradictions: [page-name]`
4. 在 lint 报告中提请用户复核
```

### index.md / log.md 模板

- **index.md**：按 type 分节，每条一行 wikilink + 摘要；表头记 `Last updated` 与 `Total pages`。
  任一节超 50 条时按首字母/子域拆小节；总数超 200 条时建 `_meta/topic-map.md` 按主题分组。
- **log.md**：append-only，格式 `## [YYYY-MM-DD] action | subject`
  （action ∈ ingest/update/query/lint/create/archive/delete）；超 500 条轮转为 `log-YYYY.md`。

## 核心操作

### 1. 摄取（Ingest）

用户提供来源（URL / 文件 / 粘贴文本）时：

① **落原始件**：
   - URL → 用 **WebFetch**（或 webReader MCP）取正文为 markdown，存 `raw/articles/`
   - PDF → 用 **WebFetch** / pdf 技能提取，存 `raw/papers/`
   - 粘贴文本 → 存对应 `raw/` 子目录
   - 文件名描述性命名（如 `raw/articles/karpathy-llm-wiki-2026.md`），并加 raw frontmatter
     （`source_url` / `ingested` / 正文 `sha256`；再摄取时比对防漂移）
② **与用户讨论要点**（自动化场景可跳过）
③ **查已有内容**——Read `index.md` + **Grep** 搜提及的实体/概念，避免重复建页
④ **写/更新 wiki 页**：
   - 新页须满足 SCHEMA 页面阈值；旧页补新信息并 bump `updated`
   - 冲突走更新策略；每页至少 2 条出链 `[[wikilinks]]` 并检查回链
   - 标签只取分类法内；3+ 来源综合页加 `^[...]` 溯源标记
   - 观点性强/快变/单源论断 frontmatter 标 `confidence: medium|low`
⑤ **更新导航**：新页按字母序入 `index.md` 对应节，刷新计数与日期；追加 `log.md` 条目并列出全部
   新建/更新文件
⑥ **向用户报告变更清单**

单个来源触发 5~15 个页面更新是正常且期望的——这正是复利效应。

### 2. 查询（Query）

① Read `index.md` 找相关页；② 100+ 页的 wiki 再用 **Grep** 全库搜关键词；
③ **Read** 相关页；④ 综合作答并引用来源页（「基于 [[page-a]] 与 [[page-b]]…」）；
⑤ 有价值的回答（实质对比/深挖/新综合）归档到 `queries/` 或 `comparisons/`，
  琐碎查询不归档；⑥ `log.md` 记查询与是否归档。

### 3. Lint（健康检查）

① **孤儿页**：无入链 `[[wikilinks]]` 的页面（用 Bash 跑 python 扫全库建入链映射）
② **断链**：指向不存在页面的 `[[links]]`
③ **index 完整性**：文件系统 vs index 条目逐一比对
④ **frontmatter 校验**：必填字段（title/created/updated/type/tags/sources）齐全，标签在分类法内
⑤ **过期内容**：`updated` 落后同主题最新来源 90+ 天
⑥ **矛盾页**：同主题不同事实；列出全部 `contested: true` / 有 `contradictions:` 的页面
⑦ **质量信号**：`confidence: low` 页与「单源且未标 confidence」页清单
⑧ **源漂移**：`raw/` 带 `sha256` 的文件重算比对，不一致报告（原始件不可变，漂移=URL 已变）
⑨ **超长页**：>200 行的拆分候选
⑩ **标签审计**：使用中但不在分类法的标签
⑪ **日志轮转**：>500 条即轮转
⑫ **按严重度分组报告**（断链 > 孤儿 > 源漂移 > 矛盾页 > 过期 > 风格），给具体路径与建议动作
⑬ **追加 log**：`## [YYYY-MM-DD] lint | N issues found`

### 检索速查（工具映射）

```bash
# 按内容找页 → Grep pattern="transformer" path="$WIKI" glob="*.md"
# 按文件名找页 → Glob pattern="**/*.md" path="$WIKI"
# 按标签找页   → Grep pattern="tags:.*alignment" path="$WIKI" glob="*.md"
# 近期活动     → Read "$WIKI/log.md"（尾部 20 行）
```

### 批量摄取 / 归档

- **批量摄取**：先读全部来源 → 跨源识别实体概念 → 一轮搜索查重（不是 N 轮）→ 一轮建/改页 →
  末尾一次性更新 index → 单条 log 记整批
- **归档**：建 `_archive/` → 按原路径移入 → 从 index 移除 → 把他页指向它的 wikilink 改为
  纯文本 +「(已归档)」→ log 记档

### Obsidian 集成（可选）

wiki 目录天然是 Obsidian vault：`[[wikilinks]]` 可点击、Graph View 可视化、YAML frontmatter
支持 Dataview 查询。建议：附件目录设为 `raw/assets/`、开启 Wikilinks、装 Dataview 插件。
无显示器的服务器场景可自行评估 obsidian-headless 等第三方同步方案（非本 skill 依赖）。

## 坑位清单

- **绝不修改 `raw/`** —— 来源不可变，更正写在 wiki 页
- **先定向再操作** —— 跳过 SCHEMA/index/log 定向必产重复页与漏链
- **index.md 与 log.md 必须随动** —— 导航骨干缺失 = wiki 退化
- **不为顺带提及建页** —— 遵守页面阈值；脚注里出现一次的名字不配实体页
- **不建无交叉引用的孤页** —— 每页至少 2 条出链
- **frontmatter 必填** —— 搜索/过滤/过期检测都靠它
- **标签只取分类法** —— 自由标签会退化为噪音；新标签先登记 SCHEMA 再使用
- **页面保持 30 秒可读** —— 超 200 行拆页，深挖放专页
- **批量改动先确认** —— 一次摄取要动 10+ 既有页时先与用户确认范围
- **日志要轮转** —— >500 条转 `log-YYYY.md`
- **矛盾显式处理** —— 不静默覆盖；双立场并存 + frontmatter 标记 + 提请复核

## 相关工具

[llm-wiki-compiler](https://github.com/atomicmemory/llm-wiki-compiler)（Node.js CLI）可把来源目录
批量编译为同模式概念 wiki（Obsidian 兼容）。取舍：它接管建页判断、面向小语料；要 agent 在环策划
用本 skill，要批量编译用 compiler。
