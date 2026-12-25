---
cr_id: "CR-{{YYYYMMDD}}-{{NNN}}"
title: "变更请求标题"
version: "{{VERSION}}"
date: "{{DATETIME:YYYY-MM-DD HH:mm:ss}}"
status: "open"          # open / in_progress / closed
aspice_process: "SUP.10"
change_type: "source_ingestion"   # source_ingestion（全是新增源）/ source_modification（含修改源）/ mixed
affected_stages:                  # 受影响 specs-owning 阶段 token（由变更管理流程 Step 4 推导，scan_changes 读此维护索引）
  - prd
  - swe_analysis
---

# 变更请求 {{CR_ID}}

> 本模板由变更管理流程在 diff 驱动方式下生成（流程 Step 5）。
> 受影响阶段的状态跟踪下沉到各 `specs/{stage}/cr-{id}/cr-{id}-impact.md` stub，
> 本文档只记录**差异**与**受影响范围**，不再做 stale 标记 / 重跑计划（精简决策 D3）。

## 1. 基本信息

| 字段 | 值 |
|------|-----|
| 变更编号 | {{CR_ID}} |
| 申请人 | |
| 申请日期 | {{DATETIME:YYYY-MM-DD HH:mm:ss}} |
| 优先级 | {{PRIORITY: Critical / High / Medium / Low}} |
| 变更类型 | {{TYPE: source_ingestion / source_modification / mixed}} |
| 影响范围概述 | {{SCOPE}} |

## 2. 变更源清单（input → raw 比对）

> 变更管理流程 Step 3 逐文件比对 `project/changes/cr-{id}/input/**` 与 `project/inputs/raw` 的结果。

| input 文件 | 比对结果 | raw 基线路径 | 差异摘要 |
|------------|----------|-------------|----------|
| input/source/xxx.md | 新增源 | —（raw 无同名） | 全新文档，涵盖 … |
| input/source/协议V1.0.64.md | 修改源 | raw/04开发协议/…V1.0.63.md | +3 字段 / 改 2 字段 / 删 1 段 |

## 3. 差异分析（逐文件）

### 3.1 `<文件名>` — 新增源 / 修改源

- **新增点**：
- **修改点**：
- **删除点**：

> 修改源附 line-level diff 引用，或把详细 delta 落档到
> `project/inputs/extracted/change/<cr-id>-delta-<n>.md` 后在此引用路径。

### 3.2 `<文件名>` — …

## 4. 受影响阶段与产物

> 变更管理流程 Step 4 由 source-category → stage 映射 + 级联规则推导。每个 specs-owning 阶段
> 由流程 Step 7 脚手架生成一个 stub（pending），下游阶段执行时回填并置 done。

| 阶段（stage token） | 触发原因 | 入口/级联 | 影响产物 | specs stub 路径 |
|---------------------|----------|-----------|----------|-----------------|
| prd | 新增产品级需求源 | 入口 | PRD-ext | specs/prd/cr-{id}/cr-{id}-impact.md |
| swe_analysis | 协议字段变更 | 入口 | SW-SRS | specs/sw-srs/cr-{id}/cr-{id}-impact.md |
| sys_analysis | PRD 变更级联 | 级联 | SYS-REQ | specs/sys/cr-{id}/cr-{id}-impact.md |

> 非 specs 阶段（编码 SWE.4 / UT / IT）受影响时仅在此登记，不建独立 stub（决策 D5）。

## 5. 备注 / 发现项

> 非本 CR 范围、但 diff 过程中发现的协议未实现 / 上游产物缺陷 / 期望值待澄清等，
> 建议独立走上游反馈闭环通道，此处只留指针：

- （无）

## 6. 关联

- **Upstream Feedback**：若本 CR 由 UF 修复引发范围变化，登记 `UF-...`；完成后回填 UF 的 `fix.related_cr_id`。
- **审批记录**（按需）：申请人 / 技术评审 / 项目经理 / 质量负责人。
