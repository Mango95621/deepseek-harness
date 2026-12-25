
> **本步原则**：判定从严即默认：existing 必须语义覆盖 SWR 全部要点 + 非空证据（file/line/symbol/why），任一要点存疑即降 partial，绝不给 benefit of doubt；worker 只判 impl_status，不改 module_action、不直改 mod-swr-mapping.json（回写由策略脚本统一执行）。有限状态回报（判定 JSON + self_check），遇需架构决策/上下文不足时停下以 failed/BLOCKED 上报不猜测（超裁升级）；输出非合法 JSON 重 spawn ≤1 轮；硬校验 rc=5 重跑 1 轮后降级 unknown + UF。impl_status 仅供负载表与下游消费，不作为 module_action 判定依据。

## 会话台账（Step级）

**step 指标台账** —— post 通过后**必须**追加一行（append-only；停步也照记；字段纪律与可选参数见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/ledger-step.py --trace-root project/traceability --stage swe-arch --node impl-judge \
  --action "<策略标识，<capability>/<impl>>" \
  --in <输入规模> --out <产出规模> --skipped <跳过数> --retry <重试数> --error <失败数> \
  --summary "<一句话 + 关键计数>"
```

**gate（前置门控）** —— 本步开始前确认**所需输入**就绪；缺任 → 停步，不得自报完成：

```bash
TRACK="$(cat project/runtime/swe-arch/track_current 2>/dev/null || true)"
EX="project/inputs/extracted/swe-arch${TRACK:+/$TRACK}"
ARCH="project/specs/sw-arch${TRACK:+/$TRACK}/sw-arch-<spec_id>${TRACK:+-$TRACK}.md"
for p in $EX/mod-swr-mapping.json $EX/code-module-inventory.json $EX/baseline-modules.json; do
  [ -e "$p" ] || { echo "gate: 输入缺失 $p"; exit 1; }
done
echo "gate: 输入就绪（3 项）"
```

**策略：needs-review（实现度精判，needs_ai_review 模块并发派发）** —— 前置门禁 → 候选符号确定性召回 →
brief 预写（SRS 条目窗口切片）→ sliding-window 并发派发 impl worker → 安全加载回写 → 硬校验。
判定 rubric（existing/partial/new 标准、从严即默认、时效性 stale 比对、输出 schema、降级点 ARCH-B7/B8/B11）见
`project/traceability/mounts/rules/impl-judge-rubric.md`。

**① 前置门禁 + 待精判清单**（确定性脚本，rc≠0 停步——含旧 gate_arch --gate impl-judge 判定）：

```bash
TRACK="$(cat project/runtime/swe-arch/track_current 2>/dev/null || true)"
EX="project/inputs/extracted/swe-arch${TRACK:+/$TRACK}"
ARCH="project/specs/sw-arch${TRACK:+/$TRACK}/sw-arch-<spec_id>${TRACK:+-$TRACK}.md"
python3 .agents/skills/yxspec-swe-arch/scripts/judge-needs-review.py --mode entry --mapping $EX/mod-swr-mapping.json --json
```

rc=2（mapping 缺失）→ 停步回 mapping 步。输出 `pending_modules`（primary 非空且含未判定 SWR 的模块）
即本步派发对象；已判定 SWR 幂等跳过。impl_status 仅供负载表与下游 plan/do 复用切片消费，
**不作为 module_action 判定依据**。

**② 候选符号确定性召回**（`project/inputs/extracted/swe-arch/swr-impl-candidates.json` / `project/inputs/extracted/swe-arch/swr-impl-symbols.json` 已存在则幂等跳过）：

```bash
TRACK="$(cat project/runtime/swe-arch/track_current 2>/dev/null || true)"
EX="project/inputs/extracted/swe-arch${TRACK:+/$TRACK}"
ARCH="project/specs/sw-arch${TRACK:+/$TRACK}/sw-arch-<spec_id>${TRACK:+-$TRACK}.md"
python3 .agents/skills/yxspec-swe-arch/scripts/judge_needs_review_scan_arch.py impl-recall \
  --mapping $EX/mod-swr-mapping.json --code-inventory $EX/code-module-inventory.json \
  --out $EX/swr-impl-candidates.json --symbols-out $EX/swr-impl-symbols.json --pretty
python3 .agents/skills/yxspec-swe-arch/scripts/judge_needs_review_scan_arch.py analyze-impl-status \
  --mapping $EX/mod-swr-mapping.json --code-inventory $EX/code-module-inventory.json \
  --symbols-json $EX/swr-impl-symbols.json --pretty
```

`--symbols-out`/`--symbols-json` 让 analyze 复用符号索引（同批源码树只 os.walk 一次）。
`analyze-impl-status` 标 `needs_ai_review`（C2 分流）。候选符号消费面 = `--candidates-file
project/inputs/extracted/swe-arch/swr-impl-candidates.json`（③ 的 `arch_brief_build.py` 消费该单参，brief 内 `candidates_file` 交给
worker Read）。

**③ brief 预写（每模块，当前窗口全部待派模块一次做完；零派发回合）**——对窗口内每个待精判模块：

```bash
TRACK="$(cat project/runtime/swe-arch/track_current 2>/dev/null || true)"
EX="project/inputs/extracted/swe-arch${TRACK:+/$TRACK}"
ARCH="project/specs/sw-arch${TRACK:+/$TRACK}/sw-arch-<spec_id>${TRACK:+-$TRACK}.md"
python3 .agents/skills/yxspec-swe-arch/scripts/arch_brief_build.py \
  --module-id MOD-NNN --module-name <名> --module-type <protocol|mixed|plain_logic|> \
  --swr-ids SWR-FUN-0001,SWR-FUN-0002 \
  --candidates-file $EX/swr-impl-candidates.json \
  --srs-file project/specs/sw-srs/{spec_id}.md \
  --stored-impl-json $EX/mod-swr-mapping.json \
  --spawn-dir $EX/.spawn
```

rc=3（SRS 窗口切片空）→ 该模块 impl_status=unknown + UF(`srs_window_empty`) + 跳过 spawn（ARCH-B7）；
rc=2 → 停步修参数。brief 内含 `srs_window_file`（真实切片落盘）与 `output_file`（判定 JSON 落点）。
本步 brief 恒用 `project/traceability/spawn/brief-<MOD-ID>.json` 命名（ISSUE-14）——swe-arch-if 阶段的 IF brief 已改名
`project/traceability/spawn/if-brief-*.json`，二者 schema 不同，编排时勿混拼前缀。

**④ 派发（sliding-window，槽位 = 5，并发单元 = 模块）**——只派 needs_review
模块，已判定模块直接标 skipped。**同一批次发出全部窗口内派发（一条 assistant 消息 N 个 invoke），
禁止逐模块阻塞等待 / 备料派发交替 / 一消息一 invoke**。每个 invoke 的 prompt = Read
`project/traceability/mounts/prompts/impl-worker.md` 全文（注入制：worker 以注入内容为唯一 role 依据，不读定义文件、
不派 subagent、只判 impl_status 不改 mapping）+ 绑参（`brief_file = project/inputs/extracted/swe-arch/.spawn/brief-MOD-NNN.json`
单参；spec_id 由派发 prompt 注入）。派发后一条 bash 批量写
`project/traceability/invocations/swe-arch-impl/brief-MOD-NNN.json` 留痕。

**⑤ 回收 + 安全加载回写（每模块）**：

```bash
TRACK="$(cat project/runtime/swe-arch/track_current 2>/dev/null || true)"
EX="project/inputs/extracted/swe-arch${TRACK:+/$TRACK}"
ARCH="project/specs/sw-arch${TRACK:+/$TRACK}/sw-arch-<spec_id>${TRACK:+-$TRACK}.md"
python3 .agents/skills/yxspec-swe-arch/scripts/arch_impl_writeback.py \
  --output-file $EX/.spawn/impl-judge-MOD-NNN.json \
  --mapping $EX/mod-swr-mapping.json
```

回写每条 SWR：impl_status / impl_confidence / impl_evidence / impl_analyzed_at / impl_srs_version。
existing 必须非空 impl_evidence，否则降 partial；impl_confidence 低或 impl_stale=true → 转 partial 进
freeze 步人工审。rc=5（输出非合法 JSON）→ 重 spawn 该模块（预算
1 轮，仍败 → 未补全 SWR = unknown + UF(`impl_judge_unknown`)）；
rc=6（回写 0 条：输出非空但无一命中 mapping——SWR-ID 形态/键名不一致）→ **停步对账**（键形不一致
重 spawn 无意义），先核对该模块 brief 的 SWR-ID 与 mapping modules 键形再重入。

**⑥ 硬校验（本步完成前置，rc≠0 停步）**：

```bash
TRACK="$(cat project/runtime/swe-arch/track_current 2>/dev/null || true)"
EX="project/inputs/extracted/swe-arch${TRACK:+/$TRACK}"
ARCH="project/specs/sw-arch${TRACK:+/$TRACK}/sw-arch-<spec_id>${TRACK:+-$TRACK}.md"
python3 .agents/skills/yxspec-swe-arch/scripts/judge-needs-review.py --mode validate --mapping $EX/mod-swr-mapping.json --json
```

rc=5 → 重跑 ②候选核对→③brief→④spawn→⑥重校验（1 轮后降级 unknown +
UF(`impl_judge_unknown`)）。全部非 skipped SWR 均有 impl_status 判定（rc=0）→ 本步完成。

> 幂等：已含合法 impl_status 的 SWR 不重判；强制重判需删对应
> `project/inputs/extracted/swe-arch/.spawn/impl-judge-MOD-NNN.json` 后重跑。重入门禁 = ①（mapping 缺失 rc=2）。

**post（后置门控）** —— 本步完成后确认**产出物**落盘；缺任 → 停步重做，不得自报完成：

```bash
TRACK="$(cat project/runtime/swe-arch/track_current 2>/dev/null || true)"
EX="project/inputs/extracted/swe-arch${TRACK:+/$TRACK}"
ARCH="project/specs/sw-arch${TRACK:+/$TRACK}/sw-arch-<spec_id>${TRACK:+-$TRACK}.md"
for p in $EX/swr-impl-candidates.json $EX/swr-impl-symbols.json; do
  [ -e "$p" ] || { echo "post: 产物缺失 $p"; exit 1; }
done
echo "post: 产物就绪（2 项）"
```

**step 快照（全局回溯点）** —— post 通过后把**本步产物**单独提交并打快照 tag（幂等/非仓不停步；回溯用法见总纲 §步协议）：

```bash
TRACK="$(cat project/runtime/swe-arch/track_current 2>/dev/null || true)"
EX="project/inputs/extracted/swe-arch${TRACK:+/$TRACK}"
ARCH="project/specs/sw-arch${TRACK:+/$TRACK}/sw-arch-<spec_id>${TRACK:+-$TRACK}.md"
python3 project/traceability/mounts/scripts/snapshot-git-checkpoint.py --trace-root project/traceability --stage swe-arch \
  --node impl-judge --outputs "$EX/swr-impl-candidates.json $EX/swr-impl-symbols.json" --repo "" \
  --tag true --tag-prefix "yxspec"
```

**失败埋点（on-failure 协议）** —— 本步**任何失败先记 fault 再停步**（不记就停 = 丢现场；severity/字段纪律与可选参数见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/fault-capture.py record --trace-root project/traceability --stage swe-arch \
  --node impl-judge --phase <gate|execute|post|dispatch|other> \
  --category <gate_missing_input|exec_error|post_missing_output|contract_mismatch|env_dep|prose_ambiguity|other> \
  --rc <失败命令退出码，机械抄> --repro "<可重放的失败命令行，机械抄>" \
  --evidence "<错误输出头几行/缺失路径，机械抄>"
```

> 本步收尾（台账/快照/埋点）按总纲「## 步协议」执行，收尾命令在同一轮响应中一并提交；未按协议收尾 = 本步未完成。
