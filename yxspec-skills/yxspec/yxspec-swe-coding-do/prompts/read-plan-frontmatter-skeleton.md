# 读 plan + frontmatter 骨架（worker 共享段）

所有 worker 第一步都需要按以下骨架读取 plan 文件和 frontmatter。
具体 frontmatter 字段需求**由每个 worker 自行补充**（本骨架仅给通用骨架）。

## 通用步骤

1. Read `{coding_plan_file}`，提取：
   - 全部 TASK 列表（含 task_id、name、type、status）
   - frontmatter 通用字段：
     - `module_id` / `module_name` / `module_type`
     - `baseline_action_actual` / `source_files[]`
     - `swrs[]` 锚点表（含 srs_anchor / role / primary_mod）

2. 文件不存在 → `self_check: failed`（或对应 worker 的 fail 路径），原因 `"coding_plan_file 不存在"`。

## worker 特定字段（在 worker 自己的 §1 中追加）

- **coding-worker**：upstream_apis / protocol_related / protocol_docs / unresolved / resolution / assembly / pin_mapping / repo_interfaces_file / if_file（本模块 IF-MOD，new API 设计意图回读源）
- **verify-plan-worker**：assembly.module_id_macro / log_macro_set 探测
- **protocol-handshake-worker**：protocol_docs / protocol_field_anchors / 状态机相关字段
- **protocol-fields-worker**：protocol_docs / protocol_field_anchors

## 局部窗口读 SW-SRS（如 worker 需要业务上下文）

对 plan frontmatter `swrs[]` 每条 `srs_anchor`（形如 `sw-srs-2026-001.md:L2313`）：

```
Read {srs_file} offset=<L-20> limit=40
```

合并所有窗口到 worker 上下文，作为编码/验证的核心业务上下文。
