---
cr_id: "{CR_ID}"                     # scan_changes 读（占位：CR-YYYYMMDD-NNN，由 change 命令填）
stage: "{stage}"                     # scan_changes 读（占位：prd/sys/sw-srs/sw-arch/sqt-tr/sqt-tc/sqt-tp）
status: "{pending|done}"             # scan_changes 读
created_at: "{YYYY-MM-DD HH:mm:ss}"  # 人读（change 建 stub 时填）
filled_at:   "{YYYY-MM-DD HH:mm:ss}" # 人读（阶段重跑回填时填）
---

# {stage} 阶段变更档案 — {CR_ID}

## 1. 变更范围与上游落点
一句话说明本次 CR 触发本阶段的原因 + 上游条目落点（不复述 CR 全局背景，
全局背景见 `changes/cr-{id}/cr-{id}.md`）。
（占位：本次 CR 的上游条目 → 本阶段落点。如「源自 {上游产物} 的 {条目区间}，
落为本阶段的 {本阶段条目}」。）

## 2. 详细变更内容（delta）—— why & how
> 记录变更决策（before→after→原因→证据），不是产物当前态快照。
> 每行必须带可追溯证据（源码行号 / commit / review 编号），无证据不通过 self-check。
> §2 按**本阶段 delta 维度**分行组织，维度名由阶段命令「CR 变更档案收尾」段指定。各阶段典型维度：
>   swe-arch = 模块action变更 / SWR归属纠正 / 新增SWR映射 / 契约·冻结点；
>   swe-arch-if = IF-MOD增量 / IF-INDEX重渲染 / shared-types变更；
>   prd = 需求条目 adds/extends/supersedes；sw-srs = SWR 增删改；sys = sys-req 分配/属性扩展；
>   sys-arch = SR 分配/HSI/架构要素（SYS.2+SYS.3 共用 sys 目录 stub）；
>   sqt-tr = 测试需求扩条目；sqt-tc = 用例增删改；sqt-tp = 策略补充。

| 维度 | 条目ID | 旧 | 新 | 原因 | 证据 |
|------|--------|-----|-----|------|------|
| {维度名} | {条目ID} | {旧值} | {新值} | {变更原因} | {源码行号/commit/review} |

## 3. 受影响文件索引 —— what
> 扁平产物文件清单（含 JSON / IF-MOD / index 等非主文档文件），给人快速扫描。
> 与 §2 互补：§2 按变更维度（模块/SWR），§3 按文件维度。
| 文件 | 变更类型 | 变更描述 | derived_from |
|------|----------|----------|--------------|
| {产物文件路径} | {modify/add} | {变更摘要} | {上游ID} |

## 4. 审查与验证（一行指针，不复述审查内容）
review-{stage_token}-{yyyy}-{nnn} {verdict}（{偏离数} 偏离）；commit {hash}。
