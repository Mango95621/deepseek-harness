
> **本步原则**：Worker 是最小执行单元：role 正文注入制（五步法/穿透六步法/禁止项 22 条/自检 A~Z 是策略能力料，整体随 role 正文携带，禁止拆碎、禁止 worker 反读定义文件）、不派 subagent、只写自己 output contract 的 output_path。**盲派发（LD-027）**：本 agent 不得让 role 正文经过自身上下文——正文由备料 run.py 逐字机械落盘 project/traceability/dispatch/ 并计 prompt_sha256，派发信封只给 prompt_file + prompt_sha256 + run_parameters；worker 首个动作 Read 该文件核对 sha256（不符即 failed/prompt_hash_mismatch），核对通过后该文件即唯一 role 依据；禁为派发而 Read 渲染产物全文。并发话术落到工具调用粒度：同一批次发出全部窗口内派发（一条 assistant 消息 N 个 invoke），禁止逐个阻塞等待（发一个等它返回再发下一个）/备料派发交替/一消息一 invoke——单 worker token 消耗高（约 0.3M 量级）且易触发限频，分批/滑窗（≤4~7）按完成补位，中断后按 dispatch-plan + 留痕 resume 未 done 单元（不整轮重来）。派发 payload 显式注入 spec_id（worker 不二次读配置）；fresh 模式强制注入 fresh: true（worker 禁 20：禁读既有 sqt-tc 产物/.bak/归档区、禁捞 git 历史）。协议合法性门：MCP/REST 工装传输层（如调度层 HTTP 8009~8020）不是 DUT 协议接口，严禁据此立 TC-IF 协议子包。

## 会话台账（Step级）

**step 指标台账** —— post 通过后**必须**追加一行（append-only；停步也照记；字段纪律与可选参数见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/ledger-step.py --trace-root project/traceability --stage sqt-case-design --node dispatch-worker \
  --action "<策略标识，<capability>/<impl>>" \
  --in <输入规模> --out <产出规模> --skipped <跳过数> --retry <重试数> --error <失败数> \
  --summary "<一句话 + 关键计数>"
```

**gate（前置门控）** —— 本步开始前确认**所需输入**就绪；缺任 → 停步，不得自报完成：

```bash
for p in project/inputs/extracted/sqt-case-design/context-inventory.json project/inputs/extracted/sqt-tc; do
  [ -e "$p" ] || { echo "gate: 输入缺失 $p"; exit 1; }
done
echo "gate: 输入就绪（2 项）"
```

**策略：batch-dispatch（盲派发 case-worker）** —— ① 拆包清单 → ② 备料（faithful role 正文落盘 + `prompt_sha256` + 留痕 + 计划，**零派发回合**）→ ③ 成批派发（一条消息 N 个 invoke）→ ④ 瘦回报与回收 → ⑤ 收尾自检。worker role 正文 = `project/traceability/mounts/prompts/case-worker.md` **全文**（faithful：五步法/穿透六步法/禁止项 22 条/自检 A~Z 整体内联，禁止拆碎）。

**① 拆包清单**（scope：`--all` 默认 / `--top=FUNC|NFR|IF` / `--subtype=<SUB>` / `--domain=<fd>` / `--top=IF` 单协议 精确子集）：每个有条目的 cat_key 一个派发单元 = `project/inputs/extracted/sqt-tc/sqt-tc-brief-{cat_key}.md` + 对应分类模板；NFR-OTHER 空 brief 不派发（master-index 保留空章节锚点）；IF 类 blocked（上游警告）不派发并显式登记。**协议合法性门**：MCP/REST 工装传输层（如调度层 HTTP 8009~8020）不是 DUT 协议接口，严禁据此立 TC-IF 协议子包。

**② 备料（当前窗口全部待派单元一次做完；本阶段零派发，不调任何 subagent）**——一条 run.py 完成机械段（rc=1 硬缺停步 / rc=2 无待派单元自跳）：

```bash
python3 project/traceability/mounts/scripts/dispatch-batch-dispatch.py --inventory project/inputs/extracted/sqt-case-design/context-inventory.json --brief-dir project/inputs/extracted/sqt-tc \
  --tc-dir project/specs/sqt-tc --templates project/traceability/mounts/templates \
  --spec-config project/config/yxspec.json --role-prompt project/traceability/mounts/prompts/case-worker.md \
  --dispatch-root project/traceability/dispatch --invocations-root project/traceability/invocations/sqt-case-worker \
  --fd-short-fallback SYS --scope "<all|func|nfr|if>" [--domain <fd>] [--subtype <SUB>] [--protocol <proto>] \
  --split "<cat_key=n>" --inline-threshold-kb 4 \
  --window-max 7 --rules-inline "worker-doc-base,ref-bigfile-io" \
  --out project/traceability/dispatch-plan.json --json
```

run.py 做四件事，主 agent 只读 `--json` 诊断行与 `project/traceability/dispatch-plan.json`：

1. **机械渲染（faithful 落盘）**：把 role 正文**逐字复制**到 `project/traceability/dispatch/sqt-case-worker-<unit>.md`（无锚点原样落盘，渲染产物与 `run_parameters` envelope 解耦）；同内容任何重派（retry / 增量重派 / 门控重入）逐字节一致。
2. **`prompt_sha256` 与通道判定**：算渲染产物 64 hex；`inline_allowed = 正文 ≤ 4KB 且待派 ≤1`（本命令 role 正文 ≫ 阈值 → 常态 **spawn-file**，禁降级串行）。
3. **留痕**：每单元写 `project/traceability/invocations/sqt-case-worker/<unit>.json`（`prompt_path` 溯源登记 / `prompt_file` / `prompt_sha256` / `run_parameters` 摘要 / `rules_inline` / 状态 pending）。
4. **计划**：写 dispatch-plan（含每单元 `briefing_pack_path` / `template_path` / `output_path` / `prompt_file` / `prompt_sha256`），并给出 output_path 决策：FUNC → `func/sqt-tc-func-{fd}-{spec_id}.md`；NFR → `nfr/sqt-tc-nfr-{subtype}-{spec_id}.md`；IF → `if/sqt-tc-if-{protocol}-{spec_id}.md`（单协议 cmd_id 总数超单 worker 上下文上限时按 **cmd_id 编号段**均分拆多 worker——各 worker 共享该协议同一个 brief、各负责一段连续编号、分片产物 `sqt-tc-if-{protocol}-{spec_id}-p{n}.md` 字节级合并，`--split` 传入；FUNC 单域过大同理按 TR 编号段拆）。`--{spec_id}` 尾段 = SQT-TP §0.25 分文件名规范，master-index 前缀 glob 亦按此匹配；编排器统一决定并注入，worker 不另立命名。fd_mapping：FUNC 域 fd 取盘点摘要 func_domains；NFR 跨域通用兜底 `SYS`（§0.3 逐字）；IF fd = 协议短码（§0.3 全集）。

**③ 派发（工具调用粒度硬纪律）**——**同一批次发出全部窗口内派发：当前窗口全部待派单元的 invoke 必须出现在同一条 assistant 消息里（一条消息 N 个 invoke），禁止逐个阻塞等待（发一个等它返回再发下一个）/备料派发交替（备一桶发一桶）/一消息一 invoke**。滑窗并发 ≤ `7`（单 worker 约 0.3M token 量级，防账户日限 429；分批/滑窗按完成补位，每释放一个槽位补派一个新单元，同样先备料再成批发起）。每个 invoke：`description = "case-worker {cat_key}"`，prompt 只写**派发信封**（禁把 role 正文读进本 agent 上下文——盲派发：controller 不读渲染产物全文）：

```yaml
worker_role: sqt-case-worker
prompt_file:   <dispatch-plan 的 units[].prompt_file 绝对路径>     # 默认通道；worker 首个动作 Read 它
prompt_sha256: <dispatch-plan 的 units[].prompt_sha256>           # 核对不符 → failed/prompt_hash_mismatch，不猜继续
prompt_text:   <仅 inline_allowed=true 时给 role 正文全文>         # 例外通道（正文 ≲4KB 且待派 ≤1）；本命令常态 false
run_parameters:
  top_category:       FUNC | NFR | IF
  nfr_subtype:        PERF|ENV|COMPAT|SAFE|REL|USAB|REG|OTHER   # 仅 NFR 必填（§0.2）
  protocol_type:      <按当轮 references 实际协议推导，不写死枚举>   # 仅 IF 必填
  layers:             [single]
  func_domains:       [{name, tr_anchor, tr_id_range, tc_section_anchor, fd_code}]   # 仅 FUNC 必填（照抄盘点摘要）
  fd_mapping:         [{name, fd_code}]                          # 全部必填（§0.3；NFR 跨域兜底 SYS）
  briefing_pack_path: <dispatch-plan 同字段值>
  template_path:      <dispatch-plan 同字段值>
  output_path:        <dispatch-plan 同字段值>                    # worker 直写最终位置（§0.25 名规范）
  spec_id:            <取自 project/config/yxspec.json，显式注入——worker 不二次读配置>
  fresh:              true|false   # 仅 fresh 模式注入 true（worker 禁 20：禁读既有 sqt-tc 产物/.bak/归档区、禁捞 git 历史）
  zero_commit:        true         # 产物仅落盘；提交由 master 收口统一执行
output_contract:      <分类分文件直写 output_path + 自检 A~Z 全项返回摘要 + capability_gap/known_failures/manual_excluded/issues 清单>
retry_fix_context:    <仅回退重派时给差异上下文（失败自检码 + 违规 TC-ID + 修正要求）>
attempt:              <本单元派发轮次；回退重派 +1，明细记 invocations 留痕>
rules_inline:         <[{slice_id, sha256}]，取自 dispatcher 留痕；切片库本架构退役，登记仅作溯源>
```

**禁令边界**：worker 禁读的是未渲染定义件（`prompts/` 原件、切片库、迁移审计目录），不是合法落盘的渲染产物副本；worker 终局**只**按 `prompt_file` 的 sha256 核对结果决定是否继续，禁反向找定义文件充当 role 依据。`workspace_root` / `script_dir` / `resource_dir` 三个旧运行期注入项在本架构**退役**——渲染产物内路径全为仓库相对（单仓基线，宿主 cwd 即仓根），路径权威 = 产出方 io/config。模型、工具和推理强度由当前 harness 与用户配置决定，不在本 payload 中规定。

**④ 瘦回报与回收（LD-027）**：worker 终局回报仅限状态词 + 统计计数 + 产物路径清单 + 失败原因（按其「返回摘要格式」瘦结构：`self_check` 判定词 / `output_tc_count` / `capability_gap[]`·`issues[]`）；**产物正文一律落盘、禁止回传**——主 agent 按路径**定点 Read 片段**（禁整文件回灌上下文）。回收判定（抽查/回退/三清单汇总）归 collect-selfcheck 步，本步 worker 返回后只把 invocations 留痕置 done/failed。

**⑤ 收尾自检**：拆包清单中全部待派单元留痕均已写出且无 pending——任一缺失 → 本步未完成，停步补派，不得 `--next`。**断点续跑（旧 dry-run 注记 P4/P9）**：全量 23 子包规模大、单 worker token 消耗高（约 0.3M/worker 量级）易触发账户日限 429——中断后在限流重置时按 dispatch-plan + invocations 留痕 resume（未 done 单元重派；已 done 单元幂等跳过），不必整轮重来；worker 大文件分段落盘防截断（对 worker 的输出契约要求）。

**post（后置门控）** —— 本步完成后确认**产出物**落盘；缺任 → 停步重做，不得自报完成：

```bash
for p in project/specs/sqt-tc; do
  [ -e "$p" ] || { echo "post: 产物缺失 $p"; exit 1; }
done
echo "post: 产物就绪（1 项）"
```

**step 快照（全局回溯点）** —— post 通过后把**本步产物**单独提交并打快照 tag（幂等/非仓不停步；回溯用法见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/snapshot-git-checkpoint.py --trace-root project/traceability --stage sqt-case-design \
  --node dispatch-worker --outputs "project/specs/sqt-tc" --repo "" \
  --tag True --tag-prefix "yxspec"
```

**失败埋点（on-failure 协议）** —— 本步**任何失败先记 fault 再停步**（不记就停 = 丢现场；severity/字段纪律与可选参数见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/fault-capture.py record --trace-root project/traceability --stage sqt-case-design \
  --node dispatch-worker --phase <gate|execute|post|dispatch|other> \
  --category <gate_missing_input|exec_error|post_missing_output|contract_mismatch|env_dep|prose_ambiguity|other> \
  --rc <失败命令退出码，机械抄> --repro "<可重放的失败命令行，机械抄>" \
  --evidence "<错误输出头几行/缺失路径，机械抄>"
```

> 本步收尾（台账/快照/埋点）按总纲「## 步协议」执行，收尾命令在同一轮响应中一并提交；未按协议收尾 = 本步未完成。
