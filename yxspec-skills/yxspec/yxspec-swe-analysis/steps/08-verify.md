
> **本步原则**：不信任 worker 摘要与 merge 自评——fail==0 才允许收口提交，禁止跳过 verify 直接 commit；失败分诊：结构/链接/跳转类回 merge、覆盖/证据/臆造类回 worker-spawn（删对应域 partial 触发重派）；修复重跑合计 ≤3 轮超限停步；warn 级缺口复核不阻断

## 会话台账（Step级）

**step 指标台账** —— post 通过后**必须**追加一行（append-only；停步也照记；字段纪律与可选参数见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/ledger-step.py --trace-root project/traceability --stage swe-analysis --node verify \
  --action "<策略标识，<capability>/<impl>>" \
  --in <输入规模> --out <产出规模> --skipped <跳过数> --retry <重试数> --error <失败数> \
  --summary "<一句话 + 关键计数>"
```

**gate（前置门控）** —— 本步开始前确认**所需输入**就绪；缺任 → 停步，不得自报完成：

```bash
TRACK="$(cat project/runtime/swe-analysis/track_current 2>/dev/null || true)"
SWR="project/inputs/extracted/swe-swr${TRACK:+/$TRACK}"
SRS="project/specs/sw-srs${TRACK:+/$TRACK}"
for p in ${SWR}/swe-swr-config.yaml ${SWR}/prd_index.json ${SRS}; do
  [ -e "$p" ] || { echo "gate: 输入缺失 $p"; exit 1; }
done
echo "gate: 输入就绪（3 项）"
```

**策略：swr-audit（V1~V39 终验 + 失败分诊路由，脚本）** —— 对 `${SRS}` 跑约 50 项确定性校验（结构与完整性 / 追溯与覆盖 / 反臆造与证据 / 章节与归类 / 输出健康 / 章节真实性 / 跳转治理 / 文档全名 / UI+UE+协议 三源挂钩 V36 / 触发源闭环 V38·V39），报告落盘 `${SRS}/verify-<spec_id 小写>.md`。本命令不信任 worker 摘要与 merge 自评——**fail == 0 才允许收口**（禁止跳过 verify 直接 git commit，旧反例黑名单 #1/#5）。

可选前置（V39 分母载体；`project/specs/protocols/*.json` 存在时执行，产出含人工决策字段的绑定表落 `project/config/signal-binding.json`，重跑幂等保留 `unused_reason`）：

```bash
python3 scripts/gen-signal-binding.py   # 无 protocols JSON 时 rc=1，跳过即可（V38/V39 降级 warn skip）
```

```bash
TRACK="$(cat project/runtime/swe-analysis/track_current 2>/dev/null || true)"
SWR="project/inputs/extracted/swe-swr${TRACK:+/$TRACK}"
SRS="project/specs/sw-srs${TRACK:+/$TRACK}"
python3 project/traceability/mounts/scripts/verify-swr-audit.py --config ${SWR}/swe-swr-config.yaml --prd-index ${SWR}/prd_index.json \
  --output ${SRS}
```

（可选 `--signal-binding <path>`；缺省 `project/config/signal-binding.json`，缺失则 V38/V39 降级 warn skip 不阻断。）

**结果判定**（读 JSON stats/route）：

- `stats.fail == 0` → 本步完成；warn 项按 issues 提示复核（V5 触发源整体缺失 / V22 声明文档未引用 / V27 附录缺口 / V28 数值不一致 / V29 降级 / V31 N/A 率 / V38·V39 无分母降级——warn 不阻断）；抄 fail/warn/swr_total/PRD 覆盖率/ui_local_count/trigger_tokens/signal_uncovered/uxu_total/uxu_carried/uxu_not_carried/chain_tbd 进步指标台账（V43~V45 在挂接矩阵缺失时降级 warn skip；矩阵存在时硬 fail，承接全表见 `${SRS}/uiue-carry-*.md`）
- `stats.fail > 0` → **按 `route` 分诊回退（设计内跳转 `<目标步>`，机制见执行流程段）**：

| route | 目标步 | 处置 |
|---|---|---|
| `merge`（V1~V5 结构 / V13 / V14 / V16 / V17 / V23 / V24 / V25 / V30 / V32 / V33）| `--goto merge` | 修对应 partial（或 config.protocol_anchors 命名一致性——V34 另见下行）后重跑 merge + verify |
| `worker_spawn`（V7 / V15 反臆造 / V18 证据链接 / V19 覆盖率 / V20 orphan / V21 数字无引用 / V26 / V27 核心文档 <90% / V29 章节不存在 / V34 漏引 / V35 缩略文档名）| `--goto worker-spawn` | 删对应域 partial 触发重派（V34 先查 config.protocol_anchors[*].doc 与 domains[*].docs[*].name 字面一致，不一致修 config 回 merge）|
| `worker_spawn`（V36 三源挂钩 / V38 触发源 token）| `--goto worker-spawn` | V36：需求来源补 UI+UE+协议 三链、处理规则写明 `协议信号(§)→UE行为(§)→UI呈现`，确无协议触发的标 `[UI-LOCAL]` 并登记 §SUMMARY `ui_local`（verify 报告尾部清单供 review 人工终审）；V38：Read 协议原文取 `messages[].name`/`signals[].name` 原文改 token 后重跑 |
| `worker_spawn`（V39 信号反向覆盖）| `--goto worker-spawn` 或配置侧 | 信号确需实现 → 补消费 SWR（重派对应域）；软件确不使用 → 在 `project/config/signal-binding.json` 填 `unused_reason`（人工决策，配置侧）后重跑 verify |
| `worker_spawn`（V43 UXU 覆盖 / V44 交互链 / V45 PRD 挂接一致，V2.20）| `--goto worker-spawn` | V43：§2.4 的 UXU 补承接或在 summary 登记 `uxu_not_carried`；V44：承接 SWR 处理规则补 `【交互链 UXU-xxxx】①~⑤`、③ token 按矩阵/协议原文改写；V45：上层追溯补矩阵主 REQ；矩阵本身挂错 → `--goto uiue-link` 重派对应挂接任务后重跑 brief-gen 起的下游 |

- 同一失败项既不能归 merge 也不能归 worker（配置类）→ 修 config 后从 `--goto shard-plan` 起重跑（分片变更会传导到 brief/worker）

**策略：cross-track（双轨归属终验 V2.19，脚本，只读）** —— 两轨 swr-audit 均 fail==0 后执行：越侧标记须有可解析的对侧裁决指向（X1–X3，fail 阻断）；商业指标 / PRD 不符标记计数（X4，info）；同一 PRD-ID 被两轨未标记 SWR 同时认领（W1，warn 汇总，人工确认双轨分工）。

```bash
python3 .agents/skills/yxspec-swe-analysis/scripts/cross_track_gate.py \
  --srs-mcu project/specs/sw-srs/mcu/sw-srs-<spec_id>-mcu.md \
  --srs-mpu project/specs/sw-srs/mpu/sw-srs-<spec_id>-mpu.md \
  --out project/traceability/swe-analysis/cross-track-gate.json
```

- `rc=0` → 本策略完成（warn 按 `dup_req_count` 复核：写明「双轨分工」或补越侧标记后再进 SWE.2）。
- `rc=1` → 按 `fail` 项回 `--goto worker-spawn`（补裁决指向 / 修正标记格式 / 对侧补派生）。

**策略：display-api-closure（显示层接口闭环 V40/V41，swr-audit fail==0 后执行）** —— 显示层（`project/uiue-display`）是已实现代码 + 冻结对外接口（清单单源 `project/config/uiue-display.json` 的 `display_layer.api_public`，解析模块随包 `scripts/uiue_display.py`）。SW-SRS 写错接口名要到 SWE.4 编译或台架才炸——本策略把它提前到 SWE.1 机械发现：

```bash
TRACK="$(cat project/runtime/swe-analysis/track_current 2>/dev/null || true)"
SWR="project/inputs/extracted/swe-swr${TRACK:+/$TRACK}"
SRS="project/specs/sw-srs${TRACK:+/$TRACK}"
python3 scripts/display-api-closure.py --root . --srs "${SRS}/sw-srs-<spec_id 裸值小写，含 -<track> 后缀>.md" --report "${SRS}/display-api-closure-<spec_id 小写>.md"
```

| 检查 | 判据 | 失败处置 |
|---|---|---|
| **V40** 正向封闭 | SW-SRS 中出现的每个 `*` 必须 ∈ `api_public ∪ api_internal`（脚本内 `NOT_DISPLAY_API` 白名单除外：消息总线宏与真机框架侧调用方） | 改引 `api_public` 中的真实接口；确需新接口 → 先在显示层补齐并同步清单（属上游变更，走上游反馈或 CR），**不在 SW-SRS 里臆造** |
| **V41** 反向覆盖 | `api_public` 每条必须被 ≥1 条 SWR 引用，或在清单 `display_layer.api_unused_reason` 显式登记原因 | 补一条消费该接口的 SWR（`--goto worker-spawn` → 重跑 merge + verify）；确不使用 → 在清单登记 `unused_reason` |
| WARN | SW-SRS 引用了 `api_internal`（导航/控件查找/字体/叠层按键拦截等） | 提示不阻断：确认是需求写成了实现细节，或该接口应升格为 `api_public` |

- 清单不存在 → `status=skipped`、rc=0（未接入显示层的项目兼容路径，不阻断）；清单存在但非法 → rc=2 停步（上游漂移须可见）
- rc=1 → 按上表处置后重跑 merge + verify + 本策略；**禁止跳过本策略直接收口**（swr-audit fail==0 且本策略 rc∈{0} 才算本步完成）

**回退预算**：修复重跑（merge + verify，或重派 + merge + verify）合计 ≤ 3 轮，超限停步人工裁决（fault 台账已记）。

> verify FAIL 时直接编辑 `${SRS}` 或 id-map 均**禁止**——一切修正走 partial/config 重跑再生（确定性可复现是本命令的根基）。

**post（后置门控）** —— 本步完成后确认**产出物**落盘；缺任 → 停步重做，不得自报完成：

```bash
TRACK="$(cat project/runtime/swe-analysis/track_current 2>/dev/null || true)"
SWR="project/inputs/extracted/swe-swr${TRACK:+/$TRACK}"
SRS="project/specs/sw-srs${TRACK:+/$TRACK}"
for p in ${SRS}; do
  [ -e "$p" ] || { echo "post: 产物缺失 $p"; exit 1; }
done
echo "post: 产物就绪（1 项）"
```

**step 快照（全局回溯点）** —— post 通过后把**本步产物**单独提交并打快照 tag（幂等/非仓不停步；回溯用法见总纲 §步协议）：

```bash
TRACK="$(cat project/runtime/swe-analysis/track_current 2>/dev/null || true)"
SWR="project/inputs/extracted/swe-swr${TRACK:+/$TRACK}"
SRS="project/specs/sw-srs${TRACK:+/$TRACK}"
python3 project/traceability/mounts/scripts/snapshot-git-checkpoint.py --trace-root project/traceability --stage swe-analysis \
  --node verify --outputs "${SRS}" --repo "" \
  --tag true --tag-prefix "yxspec"
```

**失败埋点（on-failure 协议）** —— 本步**任何失败先记 fault 再停步**（不记就停 = 丢现场；severity/字段纪律与可选参数见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/fault-capture.py record --trace-root project/traceability --stage swe-analysis \
  --node verify --phase <gate|execute|post|dispatch|other> \
  --category <gate_missing_input|exec_error|post_missing_output|contract_mismatch|env_dep|prose_ambiguity|other> \
  --rc <失败命令退出码，机械抄> --repro "<可重放的失败命令行，机械抄>" \
  --evidence "<错误输出头几行/缺失路径，机械抄>"
```

> 本步收尾（台账/快照/埋点）按总纲「## 步协议」执行，收尾命令在同一轮响应中一并提交；未按协议收尾 = 本步未完成。
