
> **本步原则**：**先机械复制，再写任何自创结构**——先按自创骨架重写、事后再改成 faithful 是实测证实的最高成本返工路径。首轮只允许移除文件开头的 YAML discovery frontmatter 和一个约定分隔空行；标题、顺序、状态词、示例、工具说明和措辞**全部保留**；private prompt 不加新的 frontmatter。`name`/`description`/`tools`/`model` 是 harness discovery metadata：删除，且**不替换**为固定模型、推理档位、能力档位或工具限制。正文里的模型/档位自述行按 LD-001 改写为中性表述并登记 `body_adaptation` 理由——已声明的改写不算 fidelity 违规，未声明的正文偏离仍算。未知 frontmatter 字段、未闭合 frontmatter、正文改写、补充限制、标题重排或状态词统一 → **停并请求 refinement 决定**。

## 会话台账（Step级）

**step 指标台账** —— post 通过后**必须**追加一行（append-only；停步也照记；字段纪律与可选参数见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/ledger-step.py --trace-root project/traceability --stage flow-migration --node prompt-migrate \
  --action "<策略标识，<capability>/<impl>>" \
  --in <输入规模> --out <产出规模> --skipped <跳过数> --retry <重试数> --error <失败数> \
  --summary "<一句话 + 关键计数>"
```

**gate（前置门控）** —— 本步开始前确认**所需输入**就绪；缺任 → 停步，不得自报完成：

```bash
for p in project/inputs/migration-records; do
  [ -e "$p" ] || { echo "gate: 输入缺失 $p"; exit 1; }
done
echo "gate: 输入就绪（1 项）"
```

**策略：faithful-copy（private prompt 忠实搬运）** —— 每个旧 agent **先保留不动**，把正文（strip frontmatter 后）逐字放进 target `<steps/commands>/<stage>/prompts/`。prompt-manifest.json 的字段模板见 `project/traceability/mounts/references/evidence-templates.md`；LD-001（model/tools 处置）口径见 `project/traceability/mounts/references/locked-decisions.md`。

**顺序铁律：先机械复制，再写任何自创结构。** 先按自创骨架重写、事后再改成 faithful，是实测证实的最高成本返工路径（要重写 prompt、重写测试断言、重跑 manifest 三连）。首轮**只允许**移除文件开头的 YAML discovery frontmatter 和一个约定分隔空行；标题、顺序、状态词、示例、工具说明和措辞**全部保留**；private prompt **不加**新的 frontmatter。

- 可移除字段白名单 = `['name', 'description', 'tools', 'model']`（harness discovery metadata）。它们**不替换**为固定模型、推理档位、能力档位或工具限制——模型/工具/推理资源完全交给当前 harness 与用户配置。来源字段、删除字段、source/body/target hash 全部写进 `prompt-manifest.json`。
- **正文中的模型/档位自述行**（如 `**模型**：\`sonnet\``）是 frontmatter metadata 在正文里的延伸，同按 LD-001 处置：改写为中性表述（"由当前 harness 与用户配置决定"）并在 manifest 条目登记 `body_adaptation` 理由。**已声明的改写不算 fidelity 违规；未声明的正文偏离仍算违规。**
- worker 的运行时上下文（绑定参数、workspace 路径）放在 **dispatch envelope**，**不写回** faithful prompt。

```bash
# 机械复制：strip frontmatter（首个 --- 到第二个 --- 之间）+ 紧随的一个约定分隔空行，其余逐字
python3 - <<'PY'
import pathlib, re
src_root = pathlib.Path(r"project/inputs/migration-records")   # 旧世界源根见 component-map.md 的 source path 列
# for each old agent file: 读正文 → 切 frontmatter → 写 target 的 prompts 目录（同名 .md，正文逐字）
PY
# 等价性检查（每个 prompt 都要过：source 正文去 frontmatter 后的规范化 hash == target 全文 hash）
python3 - <<'PY'
import hashlib, pathlib, re
def norm(t: str) -> str: return t.replace("\r\n", "\n").replace("\r", "\n").strip()
def body(t: str) -> str:
    if t.startswith("---"):
        end = t.find("\n---", 3)
        if end > 0: t = t[end + 4:]
    return norm(t)
# 逐对比较 source/target，不等即停并报告该文件（不许把不等当"语义等价"放过）
PY
```

**停并请求 refinement 的情形（不许自行处置）**：未知 frontmatter 字段、未闭合 frontmatter、正文改写、补充限制、标题重排、状态词统一。

**幂等**：target prompt 已存在且其 hash 与 source 正文 hash 一致 → 跳过；不一致 → 停并报 `prompt_hash_mismatch`，不静默覆盖。

- **记录根口径覆盖（强制）**：`project/traceability/mounts/references/evidence-templates.md` 里出现的历史审计目录 `<TARGET_SKILL_DIR 所属仓根>/.agents/migration-records/<target>/` **一律按本命令 `record_root` 落位**——即 `project/inputs/migration-records/<target>/`（运行态三分区，§10.4）；`prompt-manifest.json` 就写在那里，参考件里那个路径只作溯源。

**完成条件**：每个 target prompt 都通过「source 正文去 frontmatter 后的规范化 hash 与全文相等」检查；没有任何 prompt 靠新增规则获得假阳性；`prompt-manifest.json` 登记齐全（含 body_adaptation 理由）。

**post（后置门控）** —— 本步完成后确认**产出物**落盘；缺任 → 停步重做，不得自报完成：

```bash
for p in project/inputs/migration-records; do
  [ -e "$p" ] || { echo "post: 产物缺失 $p"; exit 1; }
done
echo "post: 产物就绪（1 项）"
```

**step 快照（全局回溯点）** —— post 通过后把**本步产物**单独提交并打快照 tag（幂等/非仓不停步；回溯用法见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/snapshot-git-checkpoint.py --trace-root project/traceability --stage flow-migration \
  --node prompt-migrate --outputs "project/inputs/migration-records" --repo "" \
  --tag True --tag-prefix "yxspec"
```

**失败埋点（on-failure 协议）** —— 本步**任何失败先记 fault 再停步**（不记就停 = 丢现场；severity/字段纪律与可选参数见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/fault-capture.py record --trace-root project/traceability --stage flow-migration \
  --node prompt-migrate --phase <gate|execute|post|dispatch|other> \
  --category <gate_missing_input|exec_error|post_missing_output|contract_mismatch|env_dep|prose_ambiguity|other> \
  --rc <失败命令退出码，机械抄> --repro "<可重放的失败命令行，机械抄>" \
  --evidence "<错误输出头几行/缺失路径，机械抄>"
```

> 本步收尾（台账/快照/埋点）按总纲「## 步协议」执行，收尾命令在同一轮响应中一并提交；未按协议收尾 = 本步未完成。
