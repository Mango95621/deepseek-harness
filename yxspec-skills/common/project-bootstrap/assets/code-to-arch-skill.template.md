<!-- 占位符映射表（project-bootstrap Phase 1C 填充，全部来自该侧机制画像 + chapter-plan）：
  {{PROJECT_NAME}}      项目名
  {{SIDE_LABEL}}        侧别标签（MPU / MCU；实例命名与文档目录的唯一分侧点）
  {{SRC_ROOT}}          源码根
  {{OUT_DIR}}           输出目录（如 project/inputs/baselines/implicit-swe-arch；implicit-* 派生基线族）
  {{DOC_ID_DEFAULT}}    文档编号（如 sw-arch-asbuilt-mpu / sw-arch-asbuilt-mcu）
  {{COMMIT_RULE}}       提交规则（仓库/前缀/中文描述）
  {{GROUP_TABLE}}       结构域分组表（层×域目录；**含平台机制域**，与 SRS 分组极性相反，见 §2.5）
  {{SCAN_OUTPUT}}       Phase 0 扫描脚本的实际产出说明
  {{REGISTRY_SOURCE}}   注册表/装配权威源描述（装配章与契约章的数据权威）
  {{IF_EVIDENCE}}       对外接口证据源描述（通道端点/命令字定义文件）
  {{TRACE_SEMANTICS}}   追溯单元语义（如 MODULE_ID_<LAYER>_<DOMAIN> / 源文件路径）
  {{VENDOR_SDK_DIRS}}   厂商 SDK 目录清单（V 类，引用不建档）
  {{DEAD_CODE_DIRS}}    未编译死代码目录清单（D 类，仅统计登记）
  {{CONSTRAINTS_DOC}}   架构约束文档路径（§约束引用只链接不复制）
  {{PEER_DOC_NOTE}}     跨芯片对端文档说明（无跨芯片链路则删 §对端互引小节）
  {{PROFILE_PATH}}      机制画像路径（唯一事实源）
  {{FEATURE_CONFIG_FILE}} 特性开关文件（Phase 0 现状核对用）
  {{CHAPTER_PLAN}}      chapter-plan.md 要点摘要（人审后的章节装配单）
-->

---
name: code-to-arch
description: |
  从 {{PROJECT_NAME}} {{SIDE_LABEL}} 侧现有代码反推生成 as-built 软件架构文档（ASPICE SWE.2，
  实然架构）。当用户要求"代码反推架构"、"从代码逆推 sw-arch"、"生成实然架构文档"、"整理现有
  代码的架构说明"时触发。按结构域分组，经盲派发（spawn-file + sha256）滑窗并发 ≤5 个子 agent
  深挖，mailbox 收口。仅生成 as-built 架构文档。
---

# 从代码反推 as-built 软件架构文档（{{PROJECT_NAME}} {{SIDE_LABEL}} 侧）

## 1. 适用场景

{{PROJECT_NAME}} {{SIDE_LABEL}} 侧代码库（`{{SRC_ROOT}}`）已有完整实现，反向记录其**实然架构**：
分层结构、模块清单、装配链、并发通信、持久化、对外接口、构建裁剪与证据附录。
本文档回答"代码现在是什么样"，不回答"应该是什么样"——与正向 sw-arch 文档（需求分配）互引不合并。

**范围**：仅 {{SIDE_LABEL}} 侧。对侧为独立代码基，机制不同，另有实例 skill。

## 2. 核心原则

### 2.1 反推路径

```
机制画像（{{PROFILE_PATH}}，唯一事实源）
  → scan_arch.sh 机械抽取（模块清单/注册表解析/开关表/规模统计 = 文档机器段）
  → 各结构域 worker 深挖（模块行 + 域契约行 + 域接口行 + 状态机素材）
    ↓ 装配
as-built 架构文档（章节结构 = chapter-plan 裁剪后的 references/sw-arch-asbuilt.md.tpl）
```

代码里没有的不写，探测不到的进附录B 待确认。

### 2.2 文档与编号体系

```
文档编号：{{DOC_ID_DEFAULT}}（收尾变更历史逐次留痕）
模块行追溯单元：{{TRACE_SEMANTICS}}
机器段：<!-- MACHINE:xxx --> 围栏包裹，可由 scan 重渲染（代码基线更新后只刷机器段）
```

### 2.3 模板驱动 + 证据强制

- 章节结构严格按 chapter-plan（人审装配单）+ `references/sw-arch-asbuilt.md.tpl`（已按 plan 剪裁），不可缺漏、不得增章。
- 每个事实必须可 grep 复现（`文件:行号`）；**否定性断言**（"无 X"）必须附实跑命令与结果登记附录A。
- 章节挖掘要点见 `references/structure-guide.md`（chapter-spec 各章 evidence/guide 的实例化）。

### 2.4 并发编排

按结构域组派发 `general-purpose` 子 agent：滑窗并发 ≤5、盲派发（渲染产物全文不进主会话）、
mailbox 完成信号（decision.json 落盘）、watchdog 超时收口、断点续传（详见 §3 Phase 3）。
横切章（分层/装配/调度/构建/约束引用等）由 controller 依据画像与 scan 产物直接撰写，不派发。

### 2.5 边界归类（V/P/S/D 四类，**极性与 code-to-srs 相反**，规则单点：`references/boundary_rules.json`）

**平台机制不是排除项，而是架构文档的建档内容**（装配/调度/持久化章的主体）。规则权威在 `references/boundary_rules.json`，三层执行：

| 层 | 执行点 | 动作 |
|----|--------|------|
| L1 分组归类 | Phase 1 生成 params.json | 每域标边界归类：V 厂商SDK（引用不建档）/ P 平台机制（不建模块卡，由装配/调度章承载）/ S 自研业务（模块清单建档）/ D 未编译死代码（仅 §2 统计登记） |
| L2 深挖约束 | worker prompt 硬性约束 R1~R5 | 证据行号强制 / 否定断言留痕 / 实然语气（禁"应/需要"目标措辞）/ 待确认进 tbd / 同构归并 |
| L3 merge 校验 | Phase 4 + `scripts/check_structure.py` | 章节与 chapter-plan 一致；模块表合计 = §2 边界统计；`{{`/`<!-- ` grep 归零 |

类别：V 厂商SDK（{{VENDOR_SDK_DIRS}}）｜P 平台机制（装配链/注册表/内核，进 §5/§6 章）｜S 自研业务（模块清单逐条）｜D 死代码（{{DEAD_CODE_DIRS}}）。

## 3. 执行流程

### 目录约定

```
BDIR  = {{OUT_DIR}}                         # 输出目录
OUT   = $BDIR/{{DOC_ID_DEFAULT}}.md
SPAWN = $BDIR/.spawn-arch/                  # 邮箱目录（草稿不入库）
  ├── G{NN}.params.json / dispatch/arch-worker-G{NN}.md
  ├── G{NN}.fragment.md / G{NN}.decision.json
  └── worker_runtime.jsonl / worker_timeouts.jsonl
```

### Phase 0: 结构扫描

```bash
mkdir -p $BDIR/.spawn-arch
bash .agents/skills/code-to-arch/scripts/scan_arch.sh > $BDIR/.spawn-arch/structure_scan.md
```

脚本产出：{{SCAN_OUTPUT}}。
人工补充：① 读 {{FEATURE_CONFIG_FILE}} 核对开关现状；② 注册表解析以 {{REGISTRY_SOURCE}} 为唯一权威；③ chapter-plan 有无因基线漂移需修订（对照画像 V2.1 增量章节）。

### Phase 1: 分组策略 + params.json 落盘

分组原则（**先过 §2.5 边界 L1 层**）：S 类结构域每 1~2 个一组；P 类平台机制域**并入横切章素材**（不派组，其内容= 画像 §装配/调度 + scan 注册表解析）；V/D 类不派组。每组头文件 ≤2000 行；总组数 6~12。

{{GROUP_TABLE}}

每组落盘 params.json 并校验：

```bash
python3 .agents/skills/code-to-arch/scripts/collect_check.py --check params \
    --params-file $BDIR/.spawn-arch/G03.params.json
```

params.json 字段与 code-to-srs 同 schema（group_id / group_name / spec_id / scope / processes[{name, main, modules[{id, cn_name, src_dir, est_lines}]}]），其中 modules = 该组结构域清单、`scope` 恒 `full`（arch 无 business 排除语义）。

### Phase 2: 文档骨架初始化

复制 `references/sw-arch-asbuilt.md.tpl`（Phase 1C 已按 chapter-plan 剪裁）到 `$OUT`；填骨架变量（代码基线 commit/画像版本/日期/范围）；机器段（§2 边界统计 / §3 分层 / §7 模块表框架 / §15 构建表）由 scan 产物预填；横切章叙述由 controller 依据画像撰写。

### Phase 3: 逐组深挖（滑窗盲派发）

状态机/渲染/打点/派发/收口四关与 code-to-srs 同款（render_prompt.py 锚点体系不变）：

```bash
SKILL=.agents/skills/code-to-arch
python3 "$SKILL/scripts/render_prompt.py" --prompt "$SKILL/prompts/arch-worker-prompt.md" \
  --map '{group_id}=G03' --map '{group_name}=…' --map "{spawn_dir}=$PWD/$SPAWN" \
  --map "{template_file}=$PWD/$SKILL/references/sw-arch-asbuilt.md.tpl" \
  --map "{structure_guide}=$PWD/$SKILL/references/structure-guide.md" \
  --map '{epoch}=<int(time.time())>' \
  --require '{group_id}' --require '{group_name}' --require '{spawn_dir}' \
  --require '{template_file}' --require '{structure_guide}' --require '{epoch}' \
  > "$DISPATCH"
```

收口四关：watchdog / decision / fragment / 计数>0；每组最多重派 1 次；断点续传按产物存在性。

### Phase 4: 收尾（merge）

1. fragment 机械拼接：MODULES 行 → §7 表、CONTRACT 行 → §8 表、IFACE 行 → §10 表、STATE 素材 → §13 小节（分节标记剥离）
2. 横切章补全 + 附录 A/B/C 填写（反证留痕合并各组 negations；待确认合并各组 tbd）
3. {{PEER_DOC_NOTE}}
4. 结构校验：`python3 $SKILL/scripts/check_structure.py --plan <chapter-plan> --doc $OUT`（章节一致 + grep 归零）
5. 数字三处一致核对：本文档 ↔ 画像 ↔ {{CONSTRAINTS_DOC}}（模块数/注册表条目/开关数/命令码数）

### Phase 5: 提交

{{COMMIT_RULE}}；`$SPAWN/` 草稿不入库（确认 .gitignore）。

## 4. 失败与停止

| 触发 | 动作 |
|------|------|
| render rc=3 | 补锚点重渲染 |
| prompt_hash_mismatch / watchdog 超时 / decision 未落盘 / fragment 空或标记不全 | failed + attempt+1 重派一次 |
| 跨芯片对称性核对不一致 | **停步上报**，禁止单侧定稿（双侧项目） |
| worker blocked | 保留进报告（上下文不足/需人工决策，不猜测） |
| 全部 failed | 停止，首查域粒度过大 |

## 5. 质量检查清单

- [ ] 章节与 chapter-plan 一致（无多章/漏章；N/A 章在附录B 留痕）
- [ ] §7 模块表合计 = §2 边界统计；每 S 类模块至少 1 行且边界归类正确
- [ ] 每个注册表/对外通道/命令字文件在文档中至少 1 处证据引用
- [ ] 抽查 ≥2 条/章 事实可 grep 复现；否定性断言全部在附录A 留痕
- [ ] `{{` 与 `<!-- ` grep 归零；机器段重渲染幂等（同 commit 同 sha256）
- [ ] mermaid 状态机为安全子集：stateDiagram 标签无第二半角冒号/半角括号/方括号/分号，证据在图外（check_structure 第 4 项过闸）
- [ ] 关键数字三处一致（本文档/画像/约束文档）；跨芯片章对称性核对通过（若适用）

## 6. 输入参数

| 参数 | 缺省 |
|------|------|
| --doc-id | {{DOC_ID_DEFAULT}} |
| --out | {{OUT_DIR}}/{{DOC_ID_DEFAULT}}.md |
| --domains | 见 §3 Phase 1 分组表 |
| --concurrency | 5 |
| --timeout | 1800 |
| --src-root | {{SRC_ROOT}} |

## 7. 与其它资产的关系

| 资产 | 关系 |
|------|------|
| 机制画像 {{PROFILE_PATH}} | 唯一事实源；基线漂移须先走 Phase 0R 增量重探（见画像 V2.1+ 章节） |
| 架构约束 {{CONSTRAINTS_DOC}} | §约束引用只链接不复制；数字不一致时以约束文档为准并登记差异 |
| chapter-plan（本 skill references/） | Phase 1C 人审装配单；改章节结构先改 plan 再重剪模板 |
| project-bootstrap（团队 skill） | 本 skill 的生成器（Phase 1C）；换代码基须重新实例化 |
| 对侧实例 | 跨芯片章互引 + 对称性核对门（若适用） |
