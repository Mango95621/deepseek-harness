
> **本步原则**：diff 驱动——受影响阶段由 input↔raw 差异推导，不由用户口述；缺 input/raw 基线时臆造差异是红线，匹配回退穷尽才可判新增源；input/source/ 仅作组织用，统一递归读取不区分层级。多 cr 目录 input 非空时停步要用户裁决，不得猜；模糊比对失败项修正后重跑本步对应子集。

## 会话台账（Step级）

**step 指标台账** —— post 通过后**必须**追加一行（append-only；停步也照记；字段纪律与可选参数见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/ledger-step.py --trace-root project/traceability --stage change --node diff-scan \
  --action "<策略标识，<capability>/<impl>>" \
  --in <输入规模> --out <产出规模> --skipped <跳过数> --retry <重试数> --error <失败数> \
  --summary "<一句话 + 关键计数>"
```

**gate（前置门控）** —— 本步开始前确认**所需输入**就绪；缺任 → 停步，不得自报完成：

```bash
for p in project/changes project/inputs/raw; do
  [ -e "$p" ] || { echo "gate: 输入缺失 $p"; exit 1; }
done
echo "gate: 输入就绪（2 项）"
```

**策略：rule-based（差异比对，diff 驱动核心步）** —— ① cr-id 解析与 Gate Check → ② input 清点 → ③ §A 匹配回退找基线 → ④ §B 类型分流取差异 → ⑤ AI 归类入档。

**① cr-id 解析 + Gate Check**（确定性脚本，rc≠0 按 issues 停步——不得带病比对；本步全部命令块用 `python3` 直调，无旧 $PY 探测）：

```bash
python3 project/traceability/mounts/scripts/diff-rule-based.py --changes-dir project/changes --raw-root project/inputs/raw \
  --extracted project/inputs/extracted/change --match-rules project/traceability/mounts/rules/match-rules.json \
  --knowledge-index project/knowledge/index.md \
  --cr-id-re "^cr-[0-9]{8}-[0-9]{3}$" --json
```

rc 语义：`0` = cr-id 已定（用户预建唯一 `cr-{id}`/input 非空，或当日无同前缀目录自动分配 `cr-{YYYYMMDD}-001`）；`3` = input 目录缺失/为空（Gate Check 不过，停步要用户投料）；`4` = 多个 `cr-*` 目录 input 非空（cr-id 歧义，停步列候选要用户裁决）；`1` = raw 基线缺失（比对无基线，停步）。脚本顺带落 `diff-report.json` 骨架（cr_id/folder/date/本 CR 当日编号）并创建 `cr-{id}/` 目录。

**② input 清点**——递归 glob `project/changes/<本次 cr-id>/input/**`（CR 目录由 ① 解析/自动编号得到，命令回显在 `cr_dir`）列全部文件（含 `input/source/` 子目录与二进制；`source/` 仅作组织用，不区分层级）。文件数 ≥ 5 时按「派发纪律」并行逐文件比对（每个分片的 input 子集 + 候选 raw 路径 + 匹配回退规则进 brief，产物只回差异结论），主 agent 复核后合入。

**③ §A 匹配回退**（四级按序，规则在 `project/traceability/mounts/rules/match-rules.json`，穷尽才判新增）：

1. **精确 basename**：`find project/inputs/raw -name <basename>`（命中即基线）。
2. **去版本号模糊**：按规则文件的版本后缀模式（`V1.0.63`/`v1.0.63`/`A1.4.01` 等）剥离后比较词干——解决协议升版命名漂移；多命中取与 input 同版本族最近一版，仍多 → 记 `ambiguous` 停步裁决。
3. **语义回退**：前两级未中 → 读 `project/knowledge/index.md` 定位候选源行，按出处跳源文件（索引不存在或条目为空 → 回退直接检索 raw）。
4. 仍无 → **新增源**（抽取产品级语义要点作内容摘要）。

**④ §B 类型分流**（产出 diff 草稿）：

| 类型 | 方法 |
|------|------|
| `.md` / 文本 | `git diff --no-index <raw基线> <input文件>`（或 `diff -u`）取 line-level delta |
| `.xlsx` / 二进制 | 调宿主技能（`xlsx,docx,pdf` 内对应者）转文本到 `project/inputs/extracted/change/` 后逐 sheet/行比对；无 raw 同名则只记内容摘要 |
| `.docx` / `.pdf` | 同上：宿主技能转文本后按 md 流程 |

宿主技能不可用或转档失败 → 降级为内容摘要并如实标注 `degraded`，不静默跳过、不臆造差异。

**⑤ AI 归类**——逐文件把 delta 归类为**新增点/修改点/删除点**，回写 `project/inputs/extracted/change/diff-report.json`（`files[]`：input 路径/比对结果 classification/raw 基线路径/差异摘要/新增点·修改点·删除点清单）。每个 input 文件必须有「新增源/修改源」结论之一，缺失或含 `ambiguous`/`degraded` 未消解项 → 回 ③ 重跑对应子集，不得自报完成。

> 幂等：`project/inputs/extracted/change/diff-report.json` 已存在且含本 cr_id 全文件结论时本步自跳（重入即续）；换基线/重比对删报告后重跑。

**派发纪律**（LD-027 盲派发；仅当 ② 的并行条件成立才派发，派发是多分片时的唯一形态，**禁止降级串行**）：

- **brief 机械拼装，主 agent 不读全文**：每个分片按固定骨架拼 brief（分片 input 子集 + 候选 raw 绝对路径 + §A 匹配回退与 §B 类型分流规则 + 产物落盘路径 + 完成判据 + 只读约束：不得修改 input/raw/specs/changes 任何产物），落盘 `project/traceability/invocations/change-diff/diff-<unit-id>.md` 并计 sha256，全程 shell 机械完成；主 agent 不为派发 Read brief。
- **payload 交付**：`prompt_file`（该 brief 绝对路径）+ `prompt_sha256`（64 hex）。subagent 首个动作 Read `prompt_file` 并核对 sha256——不符立即以 `failed/prompt_hash_mismatch` 上报，**不猜测继续**；核对通过后该文件即唯一 role 依据。同分片同参数重派必须逐字节同 hash；retry 的语义差异只由 `retry_fix_context` 承载。通道选择（spawn-file vs 单分片 ≲4KB inline `prompt_text`）是主 agent 自主技术决策，不是用户决策点，禁止为此提问。
- **并发落到工具调用粒度**：**同一批次发出窗口内全部分片的派发调用（或全部 `run_in_background: true` 后统一等待），禁止逐个阻塞等待**——逐个发调用逐次等返回会退化成串行，总耗时 = 各分片之和。
- **瘦回报 + 独占权**：subagent 把比对/归类明细落盘到 `project/traceability/invocations/change-diff/` 同前缀结果文件，终局只回报 `状态词 + 计数（新增源/修改源条数）+ 产物路径`，禁止回传判定全文；subagent **不写** `project/inputs/extracted/change/diff-report.json`、不写任务文件、不改流程/阶段状态——差异归类与最终入档由主 agent 复核后收口（防越界臆造）。
- **上下文降级**：主 agent 上下文 ≥ 80% 时压缩 line-level diff 为「差异摘要 + 阶段集 + stub 路径」后再继续，不把全文 diff 留在上下文里。

**⑦ 复核收口**：各分片回报与 §A/§B 规则不符 → 主 agent 拦截并**重派一次**；仍不符则自行按规则修正（不采信 subagent 判定）。

**post（后置门控）** —— 本步完成后确认**产出物**落盘；缺任 → 停步重做，不得自报完成：

```bash
for p in project/inputs/extracted/change/diff-report.json; do
  [ -e "$p" ] || { echo "post: 产物缺失 $p"; exit 1; }
done
echo "post: 产物就绪（1 项）"
```

**step 快照（全局回溯点）** —— post 通过后把**本步产物**单独提交并打快照 tag（幂等/非仓不停步；回溯用法见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/snapshot-git-checkpoint.py --trace-root project/traceability --stage change \
  --node diff-scan --outputs "project/inputs/extracted/change/diff-report.json" --repo "" \
  --tag True --tag-prefix "yxspec"
```

**失败埋点（on-failure 协议）** —— 本步**任何失败先记 fault 再停步**（不记就停 = 丢现场；severity/字段纪律与可选参数见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/fault-capture.py record --trace-root project/traceability --stage change \
  --node diff-scan --phase <gate|execute|post|dispatch|other> \
  --category <gate_missing_input|exec_error|post_missing_output|contract_mismatch|env_dep|prose_ambiguity|other> \
  --rc <失败命令退出码，机械抄> --repro "<可重放的失败命令行，机械抄>" \
  --evidence "<错误输出头几行/缺失路径，机械抄>"
```

> 本步收尾（台账/快照/埋点）按总纲「## 步协议」执行，收尾命令在同一轮响应中一并提交；未按协议收尾 = 本步未完成。
