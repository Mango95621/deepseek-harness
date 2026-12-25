# 控件绑定澄清卡 — ui_lvgl_bind phase-2

> **生成时间**：{generated_at}
> **spec_id**：{spec_id}
> **待澄清条目**：{item_count} 条（占本页绑定条目 {clarify_ratio}）
> **投递通道**：本文件按 `yxspec-clarify` 的 `clq_io.py` 通道投递到 `project/inputs/clarify/`，
> 复用既有澄清流程；**不另造澄清机制**。

---

## 填写约定

| 写法 | 含义 |
|---|---|
| `選:` 留空 | 接受**首选推荐**（recommended 字段值），记 status=`auto_accepted` |
| `選: <组件名>` | 指定绑定到该控件 |
| `選: none` | 确认本条**不绑定任何控件**（如纯状态计算、无界面呈现） |
| `選: defer` | 推迟决策，下轮再答 |

**禁止**：修改 SWR 编号、删除候选行、把答案写成多行。

---

## 待澄清条目

{cards}

---

## 附：判定依据说明

每条条目给出三路证据的实际命中情况，供判断参考：

| 证据路 | 权重 | 说明 |
|---|---|---|
| 语义匹配 | 2 分 | `切图注释` 元素语义 ↔ SWR 功能描述（同义词归一后命中） |
| 坐标佐证 | 1 分 | ui 树元素位置 vs v1 对照表坐标（±4px 内） |
| 动态登记 | 1 分 | `dynamic-elements.json` 标动态且 `kind` 与 `binding_class` 相容 |

**分级**：≥3 分 → `auto`（自动通过）；2 分 → `auto_low`（自动通过，报告供抽查）；
≤1 分或**同分多候选** → `needs_clarify`（即本卡条目）。

规则权威见 `rules/binding-rules.md` §2（本命令规则单源，随策略 cell 交付；运行期经包根 junction 解析）。
