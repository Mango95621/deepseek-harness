# project/traceability/mounts/prompts/ — Worker agent 作者侧共享段

本目录存放跨多个 worker agent 共享的 prompt 段落。**仅用于作者维护**，不强制 worker 在运行时 Read。

## 包含

| 文件 | 共享性 | 用于哪些 worker |
|------|--------|----------------|
| timestamp-convention.md | 完全同构 | coding-worker / verify-plan-worker / protocol-handshake-worker / protocol-fields-worker |
| read-plan-frontmatter-skeleton.md | 通用骨架 | 同上 4 个 worker |

## 接入约定

worker.md 文件本体保留**完整内容**（不强制运行时 Read），在对应章节起头加注释：

```markdown
<!-- BEGIN _shared/timestamp-convention.md
     维护：此段来自 project/traceability/mounts/prompts/timestamp-convention.md，请同步更新 -->
... 章节内容 ...
<!-- END _shared/timestamp-convention.md -->
```

未来可写 `update_workers_from_shared.py` 构建脚本批量同步，但不在当前实施范围。

## 不抽

以下三类内容**不抽**到 _shared，原因：

- **anti-hallucination**：coding-worker 独有，含 0a-4 TASK 遍历与状态写入约束，verify-plan-worker / protocol-* worker 无对应需求。
- **self-check-fields**：coding-worker 独有，含 C0/C1 静态契约字段，其他 worker 的 self_check 字段集差异较大。
- **result-schema**：4 worker 的 JSON 返回结构差异大（coding-worker 含 commit_sha / files_changed / verify_quick_log；verify-plan-worker 输出 verify-plan.yaml 文件路径；protocol-* worker 输出 protocol_field_anchors 表）。强抽产生虚假复用，不利后续维护。

仅抽真正完全同构（timestamp）+ 通用骨架可定制（read-plan-frontmatter）两类。
