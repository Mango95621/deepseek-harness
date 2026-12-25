# CLQ 答题模板 — {bucket_id}

> **角色**：本桶共 **{clq_count}** 条 CLQ。**只需必答 blocking 部分即可**（见下方"必答区"）；important 与 minor 可选答。
> **生成时间**：{generated_at}

---

## 填写约定

| 写法 | 含义 |
|---|---|
| `answer:` 留空 | **接受默认推荐**（自动用 default 字段值，confidence=default_accepted） |
| `answer: <文字>` | 自定义答案（覆盖 default） |
| `answer: skip` | 显式跳过本条（不影响推进，记 status=skipped） |
| `answer: deferred` | 推迟决策（status=deferred，下轮再答） |
| `confidence:` | 可选 high / medium / low；留空默认 medium |

**禁止**：修改 CLQ-ID、删除 default 行、把答案写成多行。

---

## ▶ 必答区（blocking）— {blocking_count} 条

> 这些是阻塞下游 SPEC 生成的关键澄清项，**强烈建议必答**。留空将自动接受推荐默认值。

{blocking_blocks}

---

## ◐ 次答区（important）— {important_count} 条

> 影响产品质量但不阻塞推进。可选答；不答则视为接受默认推荐。

{important_blocks}

---

## ○ 选答区（minor）— {minor_count} 条

> 风格 / 措辞 / 低优先级。**可全部跳过或留空**。

{minor_blocks}

---

## 回收方式

填完后保存本文件，回仓库根续跑 clarify 回收段（导入答案 → 写回副本 → 生成决策与日志）：

```
python3 steps/commands/req/clarify/_core_vendor/exec/inject/inject.py --stage clarify --goto clq-import
```

（或直接对主 agent 说「继续 yxspec-clarify 回收段」；不要 `--reset` 重来——已填内容受保护，但 `--goto` 最直接。）
