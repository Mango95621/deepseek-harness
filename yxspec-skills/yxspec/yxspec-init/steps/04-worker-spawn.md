
> **本步原则**：零臆造：每条歧义必须可追溯到副本具体行/章节（line_hint 无法定位留空，不得虚构行号）。ok/failed 有限状态回报（终局只回状态词+计数+产物路径，产物全文落盘不回传）；失败重试 1 次，再失败停步上报；上下文不足/需架构决策即停并上报，不猜测。派发并发落到工具调用粒度：同一批次一次性发出窗口内全部派发，禁止逐桶阻塞等待；单消息 tool_calls ≤100 为物理总控。全桶 bucket_ambiguity_<id>.json 落盘且合法才算完成；convert 桶另需其 .md frontmatter 的 table_fidelity.mismatched == 0（缺失/非空即本桶校验不通过）。

## 会话台账（Step级）

**step 指标台账** —— post 通过后**必须**追加一行（append-only；停步也照记；字段纪律与可选参数见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/ledger-step.py --trace-root project/traceability --stage init --node worker-spawn \
  --action "<策略标识，<capability>/<impl>>" \
  --in <输入规模> --out <产出规模> --skipped <跳过数> --retry <重试数> --error <失败数> \
  --summary "<一句话 + 关键计数>"
```

**gate（前置门控）** —— 本步开始前确认**所需输入**就绪；缺任 → 停步，不得自报完成：

```bash
for p in project/inputs/bucket_plan.json project/inputs/manifest.json project/inputs/parsed; do
  [ -e "$p" ] || { echo "gate: 输入缺失 $p"; exit 1; }
done
echo "gate: 输入就绪（3 项）"
```

**策略：sliding-window（worker 并发派发，通用 subagent）** —— 遍历 `project/inputs/bucket_plan.json` 的 `skip_worker==false` 桶（幂等：`bucket_ambiguity_<bucket_id>.json` 已存在则跳过）。
每桶的 worker **role prompt** 与入参/输出契约见 `project/traceability/mounts/prompts/worker-<kind>.md`（`<kind>` = 该桶 `kind`，native|convert）。派发方式（跨平台）：**用宿主通用 subagent 原语**调起一个 worker —— prompt = 对应 role prompt 全文 + 绑入本桶参数（派发契约——注入制/不派 subagent/状态回报/只读约束——见本步原则，对任何调度实现成立）。宿主不注册具名 worker agent，role 随本策略自包含。
追踪：派发后为每桶写 `project/traceability/invocations/ambiguity-worker/<bucket_id>.json`（记录 agent / version / status / 输入输出；一条 bash 批量写全桶即可，不必逐桶开回合）。

**派发契约（对任何调度实现成立）**：
- **role 依据唯一**：worker 的 role prompt 必须是 `project/traceability/mounts/prompts/worker-<kind>.md` 的**全文**（`<kind>` = 该桶 `kind`，native|convert）——**禁止凭记忆编写 prompt**，也不得让 worker 反向读取未绑参的定义件充当 role 依据。
- **瘦回报**：worker 终局回报仅限状态词 + 统计计数 + 产物路径 + 失败原因；**产物全文落盘、禁止回传**（需核对时按路径定点读片段）。
- **worker 不派 subagent**：本任务所有工作自己做；自审 = 读自己的产出，不另派 reviewer。
- **超裁升级**：需要架构决策 / 上下文不足 / 连续无进展读取 → worker 停步以 failed 上报，不猜测。
- **单消息 tool_calls ≤100**：spawn 数 + 同消息其它工具调用合计不得越界（API 物理上限）。
- **命名约定**：产物文件名一律小写 slug（`bucket_ambiguity_<id 小写>.json`、`init-brief-<slug>.md`）；字段值 `bucket_id`/`local_id` 保留大写（`INIT-W01-001`）。Windows 大小写不敏感、Linux 敏感——写盘与校验一律用小写 slug。
- **外部依赖（宿主能力，不随本仓交付）**：convert worker 按扩展名触发宿主的 `xlsx`/`docx`/`pdf`/`pptx` 转换能力（already-authoritative）；宿主不提供该能力时 convert 桶以 `failed / convert_skill_failed` 上报，**不静默强转**。

```bash
# 全量幂等：WORKER_LIST = 所有 worker 桶；已产出（bucket_ambiguity_{id}.json 存在）的桶跳过派发，
# 保留原 AMB 号；若要强制重解析某桶，删除其 json 后重跑即可。
# 宿主方言兜底：取数统一 python3（并非所有宿主装 jq）；Windows 管道输出可能带 \r，
# 污染桶名会让 brief 生成报 bucket_not_found: INIT-W01\r —— 末尾一律 tr -d '\r'。
WORKER_LIST=$(python3 -c "import json;print('\n'.join(b['bucket_id'] for b in json.load(open('project/inputs/bucket_plan.json',encoding='utf-8'))['buckets'] if not b.get('skip_worker')))" | tr -d '\r')
```

（以下 sliding-window 调度仅在 `WORKER_LIST` 非空时执行）

**调度算法（sliding-window，槽位数 = 16）——备料/派发两阶段：阶段 A 把窗口内备料一次做完，阶段 B 同一条消息成批派发**：

1. 从 bucket_plan.json 读取 worker 桶列表（按 `bucket_id` 升序）
2. 维护一个 in-flight 集合，最多 16 个并发 worker
3. **阶段 A · 备料（当前窗口全部待派桶一次做完；本阶段零派发，不调任何 subagent）**：
   1. 幂等过滤：剔除 `project/inputs/extracted/init/bucket_ambiguity_<id 小写>.json` 已存在的桶
   2. **批量生成 brief —— 一条 bash 循环跑完全窗口，禁止逐桶开回合**（worker 的输出 JSON 与 brief 同目录：bucket_ambiguity_{id}.json）：
      ```bash
      for B in $WORKER_LIST; do
        L=${B,,}
        [ -f "project/inputs/extracted/init/bucket_ambiguity_${L}.json" ] && continue
        python3 project/traceability/mounts/scripts/dispatch-sliding-window.py --bucket-id "$B" --out project/inputs/extracted/init/init-brief-${L}.md \
          --brief-tpl project/traceability/mounts/templates/init-brief.md.tpl --exclusions project/traceability/mounts/rules/ambiguity-exclusions.yaml
      done
      ```
   3. **role prompt 按 kind 去重读取，全窗口最多两份**（native|convert 各一）：读 `project/traceability/mounts/prompts/worker-<kind>.md` 全文，确认入参与输出契约。**无独立「组装」回合**——每桶派发 prompt 直接在阶段 B 的派发消息里现写
4. **阶段 B · 派发（全部桶一条 assistant 消息、一次性发出）**：阶段 A 完成后的**下一条 assistant 消息**必须**同时包含窗口内每个待派桶各一个 Agent 调用**——一条消息 N 个 invoke，不是 N 条消息各 1 个 invoke。每个 invoke 的 prompt = 该桶 role prompt 全文 + 绑参（`bucket_id / bucket_brief / output_json / parsed_root / raw_root`；convert 桶追加 `source_file / output_md / output_json / convert_skill`）；prompt 是长文本、**全部在同一条消息里写完**，单条消息数千 token 属正常。形状示例（窗口 4 桶 → 同一条消息 4 个 invoke）：
   ```
   Agent(description="歧义识别 worker INIT-W01", prompt=<worker-native.md 全文 + W01 绑参>)
   Agent(description="歧义识别 worker INIT-W02", prompt=<worker-native.md 全文 + W02 绑参>)
   Agent(description="歧义识别 worker INIT-W03", prompt=<worker-native.md 全文 + W03 绑参>)
   Agent(description="歧义识别 worker INIT-W04", prompt=<worker-native.md 全文 + W04 绑参>)
   ```
   发出前自检：本批**全部**桶的 invoke 都已出现在当前消息内，才发送。**三类退化均禁止**：
   - **禁止逐桶阻塞等待**（发一个 → 等它返回 → 再发下一个）：N 桶耗时退化为各桶之和而非最大值
   - **禁止备料/派发交替**（备一桶、发一桶）：主 agent 每个回合自身推理约 10–20s，交替执行会把 N 桶启动时刻逐回合摊开
   - **禁止一条消息只放一个 invoke**（每桶一条消息）：同样每桶摊开一个回合——正确形状是**一条消息 N 个 invoke**，窗口内全部 worker 启动差应在数秒内
   （宿主 subagent 原语支持后台模式时，各 invoke 用 `run_in_background` 后统一等待/轮询等价；invocations 留痕在派发消息发出后用一条 bash 批量写全桶）
5. 每完成一个槽位释放，立刻补一个新桶进窗口（补桶同样先走阶段 A 备料、再阶段 B 成批发起）
6. 每桶回收（worker 返回后）：
   - 校验 `bucket_ambiguity_{id}.json` 存在 + `python3 -c "import json; json.load(open('project/inputs/extracted/init/bucket_ambiguity_' + '$bucket_id'.lower() + '.json', encoding='utf-8'))"` 合法
   - 失败 → retry 1 次（同 worker 同入参）；再失败 → `project/traceability/invocations/ambiguity-worker/<bucket_id>.json` 置 `status: failed`，异常记入本步 traceability（见 step 指标台账）
   - 成功 → 置 `status: done`

每完成一个槽位可同时跑：
- broadcast 进度（剩余桶数 / 已完成 / 槽位利用率）

> **全桶到位自检（worker 派发收尾）** —— 全部桶派发结束后，自判**每个非 skip_worker 桶的 `bucket_ambiguity_<id>.json` 均已落盘**；**convert 桶另判其 `parsed/` 产物的 `table_fidelity.mismatched == 0`**（UF-20260911-001 机械前置条件：`.md` 是本阶段交付物、下游只消费 `.md`，表格错位会静默传导成错误需求；`mismatched` 是机读告警，存在即可拒绝消费。源文件确无表格时 `checked: 0` 且 `mismatched: []` 视为通过）。任一不满足 → 步未完成，停步补跑该桶（`echo` 列出缺桶/坏表桶），不得 `--next`。

```bash
python3 - <<'PY'
import json, re, sys
from pathlib import Path
bp = json.loads(Path("project/inputs/bucket_plan.json").read_text(encoding="utf-8"))
extracted = Path("project/inputs/extracted/init")
parsed = Path("project/inputs/parsed")

missing = [b["bucket_id"] for b in bp.get("buckets", [])
           if not b.get("skip_worker")
           and not (extracted / f"bucket_ambiguity_{b['bucket_id'].lower()}.json").exists()]
if missing:
    print(f"全桶自检失败，缺: {missing[:5]}")
    sys.exit(1)

def _frontmatter(p: Path) -> dict:
    if not p.exists():
        return {}
    t = p.read_text(encoding="utf-8")
    if not t.startswith("---"):
        return {}
    end = t.find("\n---", 3)
    if end <= 0:
        return {}
    try:
        import yaml
        return yaml.safe_load(t[3:end]) or {}
    except Exception:
        return {}

bad = []
for b in bp.get("buckets", []):
    if b.get("skip_worker") or b.get("kind") != "convert":
        continue
    for rel in b.get("files", []):
        md = parsed / re.sub(r"\.(xlsx|xls|docx|doc|pdf|pptx|ppt)$", ".md", rel, flags=re.I)
        tf = _frontmatter(md).get("table_fidelity")
        if not isinstance(tf, dict):
            bad.append(f"{b['bucket_id']}: {md.as_posix()} 缺 table_fidelity")
        elif tf.get("mismatched"):
            bad.append(f"{b['bucket_id']}: {md.as_posix()} table_fidelity.mismatched={tf['mismatched']}")
if bad:
    print("convert 表格保真自检失败: " + "; ".join(bad[:5]))
    sys.exit(1)
print("全桶自检通过：所有 worker 桶的 ambiguity JSON 已落盘，convert 桶表格保真全部通过")
PY
```

**post（后置门控）** —— 本步完成后确认**产出物**落盘；缺任 → 停步重做，不得自报完成：

```bash
for p in project/inputs/extracted/init; do
  [ -e "$p" ] || { echo "post: 产物缺失 $p"; exit 1; }
done
echo "post: 产物就绪（1 项）"
```

**step 快照（全局回溯点）** —— post 通过后把**本步产物**单独提交并打快照 tag（幂等/非仓不停步；回溯用法见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/snapshot-git-checkpoint.py --trace-root project/traceability --stage init \
  --node worker-spawn --outputs "project/inputs/extracted/init" --repo "" \
  --tag True --tag-prefix "yxspec"
```

**失败埋点（on-failure 协议）** —— 本步**任何失败先记 fault 再停步**（不记就停 = 丢现场；severity/字段纪律与可选参数见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/fault-capture.py record --trace-root project/traceability --stage init \
  --node worker-spawn --phase <gate|execute|post|dispatch|other> \
  --category <gate_missing_input|exec_error|post_missing_output|contract_mismatch|env_dep|prose_ambiguity|other> \
  --rc <失败命令退出码，机械抄> --repro "<可重放的失败命令行，机械抄>" \
  --evidence "<错误输出头几行/缺失路径，机械抄>"
```

> 本步收尾（台账/快照/埋点）按总纲「## 步协议」执行，收尾命令在同一轮响应中一并提交；未按协议收尾 = 本步未完成。
