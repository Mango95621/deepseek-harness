# init Bucket Brief — {bucket_id}

> **本桶入参材料（数据面）**：本桶读哪些文件、哪些算/不算歧义（product_scope / exclusions / xref_context）。
> 识别规则、JSON schema 与硬约束的**唯一契约见你随派发收到的 role prompt**（worker-native / worker-convert），本 brief 只供数据、不含契约。

## 桶元信息

| 字段 | 值 |
|---|---|
| bucket_id | `{bucket_id}` |
| kind | `{kind}`（native=直接读 md 副本；convert=桶级转换） |
| partition | `{partition}` |
| file_count | {file_count} |
| total_size | {total_kb} KB |
| generated_at | {generated_at} |

---

{product_scope}

{exclusions}

{xref_context}

---

## 文件清单（仅读 parsed/ 副本；禁止读 raw/）

| 源文件（raw/ 相对路径） | 副本（项目根相对路径） |
|---|---|
{file_table}

---

## 输出

将识别结果以**严格 JSON** 写入 `{output_json}`（schema / 分类白名单 / local_id / ≤40 / ASCII 引号等硬约束按 role prompt；若本桶无歧义写 `ambiguities: []`）。

下游 `merge-amb` 会合并本桶 JSON 统一分配全局 `AMB-NNN` 并追加 Clarification Notes（见 role prompt 下游契约）。
