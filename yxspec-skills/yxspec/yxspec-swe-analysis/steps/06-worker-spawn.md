
> **本步原则**：同一批次发出全部窗口内派发（一条 assistant 消息 N 个 invoke），禁止逐域阻塞等待/备料派发交替/一消息一 invoke；注入制——worker 以注入 prompt 为唯一 role 依据，不读定义文件、不派 subagent、不 commit；有限状态回报 completed/failed_self_check/failed_doc_missing（台账信号 done/failed/blocked），超裁即 failed/BLOCKED 上报不猜测；失败重派该域 ≤1 轮再停步上报；覆盖不足须拆域改 config 后从 shard-plan 重跑，不得就地改 partial；部分重跑只覆盖不合格域的 partial，其余原地保留

## 会话台账（Step级）

**step 指标台账** —— post 通过后**必须**追加一行（append-only；停步也照记；字段纪律与可选参数见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/ledger-step.py --trace-root project/traceability --stage swe-analysis --node worker-spawn \
  --action "<策略标识，<capability>/<impl>>" \
  --in <输入规模> --out <产出规模> --skipped <跳过数> --retry <重试数> --error <失败数> \
  --summary "<一句话 + 关键计数>"
```

**gate（前置门控）** —— 本步开始前确认**所需输入**就绪；缺任 → 停步，不得自报完成：

```bash
TRACK="$(cat project/runtime/swe-analysis/track_current 2>/dev/null || true)"
SWR="project/inputs/extracted/swe-swr${TRACK:+/$TRACK}"
SRS="project/specs/sw-srs${TRACK:+/$TRACK}"
for p in ${SWR}/swe-swr-config.yaml ${SWR}/prd_index.json ${SWR}; do
  [ -e "$p" ] || { echo "gate: 输入缺失 $p"; exit 1; }
done
echo "gate: 输入就绪（3 项）"
```

**策略：domain-parallel（域 worker 全窗口并发派发，通用 subagent）** —— 遍历 `${SWR}/swe-swr-config.yaml` `domains[]`（幂等：对应 `swe-swr-partial-<domain>.md` **且** `-summary.md` 已存在且非空的域跳过）。派发方式：宿主通用 subagent 原语（注入制，见本步原则）；worker 完整 role 定义 = `prompts/swe-analysis-worker.md` 全文（27 条第一原则 + C1~C27 自检 + 产出格式），随派发注入，worker 不读任何定义文件、不派 subagent。

**阶段 A · 备料（当前窗口全部待派域一次做完；零派发回合）**：

1. 确定性生成各域 role prompt（逐域实例参数 + 本域 constraint_focus + pre-clarify 注入段）：

```bash
TRACK="$(cat project/runtime/swe-analysis/track_current 2>/dev/null || true)"
SWR="project/inputs/extracted/swe-swr${TRACK:+/$TRACK}"
SRS="project/specs/sw-srs${TRACK:+/$TRACK}"
python3 project/traceability/mounts/scripts/dispatch-domain-parallel.py --config ${SWR}/swe-swr-config.yaml \
  --prd-index ${SWR}/prd_index.json --out ${SWR}/worker_prompts.json
```

2. 幂等过滤：`${SWR}/swe-swr-partial-<domain>.md` 已存在的域剔除（部分重跑 = 只覆盖不合格域的 partial，其余原地保留，然后重跑 merge/verify 即可，无需全量重派）。
3. role prompt 按**需逐条 Read** `${SWR}/worker_prompts.json` 内当前待派域的 `prompt` 字段——单次派发只取一条，**禁止把全部 prompt 预读进上下文**。字段名参考模板 `project/traceability/mounts/templates/sw-srs.md.tpl` 已在 prompt 内以路径给出，由 worker 自行 Read（禁止参考其字段顺序）。

**阶段 B · 派发（按窗口成批：每条 assistant 消息 ≤ 5 个 invoke，窗口内一次性发出；禁止逐域阻塞等待 / 备料派发交替 / 一消息一 invoke）**——每域一个 invoke，prompt = 该域 prompt 全文 + 绑参：

```yaml
worker_role: yxspec-swe-analysis
workspace_root: <repo 根绝对路径>
attempt: 1（retry 时递增，上限见 1）
prompt_source: ${SWR}/worker_prompts.json 内该域条目（role prompt 溯源登记，由 run.py 确定性生成）
retry_fix_context: <仅 retry 时携带上轮失败项；首轮省略>
run_parameters:
  shard_id: domain-1
  domain_name: <功能域名称>
  spec_id: <SW-SRS-<project_id>[-<track>]（双轨时 spec_id 自动带 -mcu/-mpu 后缀，取自 dispatch json / 本轨 config）>
  brief_path: ${SWR}/swe-swr-brief-domain-1.md
  output_path: ${SWR}/swe-swr-partial-domain-1.md
  summary_path: ${SWR}/swe-swr-partial-domain-1-summary.md
  temp_id_prefix: d1-SWR
  prd_id_list: [ ... ]（该域 prd_ids，1:1 覆盖）
output_contract: [swe-swr-partial-domain-1.md, swe-swr-partial-domain-1-summary.md]
```

派发协议（源 Dispatch 节约束，逐条落地）：

- **run_parameters 为权威值**：与 role prompt 正文示例冲突时一律以 run_parameters 为准；worker 的运行时上下文（workspace_root / run_parameters / output_contract / attempt / retry_fix_context）全部在 payload 里，**不写进 role prompt**。
- **worker 的中间产物只落仓内**：`${SWR}`（流程产物）与 `project/traceability/invocations/swe-analysis-worker`（调用留痕）；**禁止 `/tmp/*` 与 project/ 外路径**（Windows / Linux 同规则）；**worker 不 commit**（提交是命令收口的事，由执行流程段声明的机制承载）。
- **单消息工具调用上限**：本批 spawn 数 + 同消息其它工具调用合计 ≤ 100。
- **超裁升级**：worker 遇到需架构决策或上下文不足时停下，以 `failed`/`BLOCKED` 上报，不猜测、不自行扩范围。

形状自检（与 init/prd-analysis 派发先例同口径）：发送前确认本批（当前窗口 ≤ 5 域）的 invoke 都已在当前消息内——正确形状是**一条消息 ≤ dispatch_batch 个 invoke、窗口内无串行**；role prompt 全文随派发注入，域多时单消息物理放不下（约 53k 字符/域），按窗口分批是设计内行为不是串行化变形。窗口内槽位释放即补派下一域（补派同样先走阶段 A 备料、再成批发起）；全部域成完即进入回收判定。派发消息发出后一条 bash 批量写留痕 `project/traceability/invocations/swe-analysis-worker/<domain>.json`（agent/version/status/输入输出）。

**回收判定**（每域 worker 返回后）：读摘要 JSON 的 `status` 与 `self_check`——

- `completed` 且 hard-fail 项（C1~C4/C7/C8/C12/C15/C16/C20/C21/C23/C24/C25/C26）全 PASS → 该域完成（台账信号记 done）
- `failed_self_check` / partial 缺失 → 重派该域（同 prompt 同入参，attempt ≤ 1；retry_fix_context 携带上轮失败项）
- `failed_doc_missing` / 重派超限 → 停步上报（该域 partial 不落盘，merge 步会按缺 partial 拦截；fault 台账已记，不得 --next）
- **worker 返回 PRD 覆盖不足**（completed 但本域 prd_ids 未 1:1 覆盖）→ 停步：按需把该域拆为子域、编辑 `${SWR}/swe-swr-config.yaml` 的 `domains[]`，再从 `--goto shard-plan` 起重跑（分片变更会传导到 brief/worker，不得就地改 partial 掩盖）

状态词的台账映射：`completed` → done；`failed_self_check`/`failed_doc_missing` → failed/blocked（台账信号取其一，与停步裁决一致）。

**收尾自检（全部域完成后，rc≠0 停步）**——每个 config 域的 partial 与 summary 均落盘且 `### {temp_id}` 头部行数 > 0：

```bash
python3 - <<'PY'
import json, sys
from pathlib import Path
_tp = Path("project/runtime/swe-analysis/track_current")
track = ("/" + _tp.read_text(encoding="utf-8").strip()) if _tp.exists() else ""
cfg_dir = Path(f"project/inputs/extracted/swe-swr{track}")
prompts = json.loads((cfg_dir / "worker_prompts.json").read_text(encoding="utf-8"))
missing = []
for p in prompts:
    sid = p["shard_id"]
    part = cfg_dir / f"swe-swr-partial-{sid}.md"
    if not part.exists() or "### " not in part.read_text(encoding="utf-8"):
        missing.append(sid)
if missing:
    print(f"worker 产物自检失败，缺: {missing[:5]}")
    sys.exit(1)
print("worker 产物自检通过：全部域 partial 已落盘")
PY
```

> **窗口批量派发**——并发单元 = 窗口（≤ 5 域/消息，域数少即为域数本身）；任何时刻禁止「派一个 → 等返回 → 再派下一个」的串行化变形，也禁止把全部域塞进一条消息（role prompt 注入制下单消息有物理上限）。

**post（后置门控）** —— 本步完成后确认**产出物**落盘；缺任 → 停步重做，不得自报完成：

```bash
TRACK="$(cat project/runtime/swe-analysis/track_current 2>/dev/null || true)"
SWR="project/inputs/extracted/swe-swr${TRACK:+/$TRACK}"
SRS="project/specs/sw-srs${TRACK:+/$TRACK}"
for p in ${SWR}/worker_prompts.json ${SWR}; do
  [ -e "$p" ] || { echo "post: 产物缺失 $p"; exit 1; }
done
echo "post: 产物就绪（2 项）"
```

**step 快照（全局回溯点）** —— post 通过后把**本步产物**单独提交并打快照 tag（幂等/非仓不停步；回溯用法见总纲 §步协议）：

```bash
TRACK="$(cat project/runtime/swe-analysis/track_current 2>/dev/null || true)"
SWR="project/inputs/extracted/swe-swr${TRACK:+/$TRACK}"
SRS="project/specs/sw-srs${TRACK:+/$TRACK}"
python3 project/traceability/mounts/scripts/snapshot-git-checkpoint.py --trace-root project/traceability --stage swe-analysis \
  --node worker-spawn --outputs "${SWR}/worker_prompts.json ${SWR}" --repo "" \
  --tag true --tag-prefix "yxspec"
```

**失败埋点（on-failure 协议）** —— 本步**任何失败先记 fault 再停步**（不记就停 = 丢现场；severity/字段纪律与可选参数见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/fault-capture.py record --trace-root project/traceability --stage swe-analysis \
  --node worker-spawn --phase <gate|execute|post|dispatch|other> \
  --category <gate_missing_input|exec_error|post_missing_output|contract_mismatch|env_dep|prose_ambiguity|other> \
  --rc <失败命令退出码，机械抄> --repro "<可重放的失败命令行，机械抄>" \
  --evidence "<错误输出头几行/缺失路径，机械抄>"
```

> 本步收尾（台账/快照/埋点）按总纲「## 步协议」执行，收尾命令在同一轮响应中一并提交；未按协议收尾 = 本步未完成。
