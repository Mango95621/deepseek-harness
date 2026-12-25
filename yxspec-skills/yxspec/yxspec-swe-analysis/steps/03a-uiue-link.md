
> **本步原则**：UI/UE 不再整份硬挂载，而是**逐个交互单元（UXU）挂到 PRD 真实需求并写出实际通道链路**（①触发 ②本侧处理 ③通道 token ④对端效果 ⑤界面反馈 ⚠异常）——这是 brief §2.4、worker 规则 12g、verify V43~V45 的唯一上游；只对 `swe-track-map.json` 的 `uiue_tracks` 轨执行（MCU 轨无界面职责，本步自跳）；UI/UE 双树缺失 → 整步降级跳过零阻塞；事实抽取与派工确定性（同输入同字节），挂接由 worker 语义完成、merge 机检裁决，**机检不过不得进入 shard-plan**；矩阵须经人工过目门确认（Y/调整）后才放行——与 shard-plan 确认同口径。

## 会话台账（Step级）

**step 指标台账** —— post 通过后**必须**追加一行（append-only；停步也照记；字段纪律与可选参数见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/ledger-step.py --trace-root project/traceability --stage swe-analysis --node uiue-link \
  --action "<策略标识，<capability>/<impl>>" \
  --in <输入规模> --out <产出规模> --skipped <跳过数> --retry <重试数> --error <失败数> \
  --summary "<一句话 + 关键计数>"
```

**gate（前置门控）** —— 本步开始前确认**所需输入**就绪；缺任 → 停步，不得自报完成。本轨不在 `uiue_tracks` 或双树缺失 → 输出 `skip` 并直接进入下一步（不跑后续策略，post 同样按 skip 放行）：

```bash
TRACK="$(cat project/runtime/swe-analysis/track_current 2>/dev/null || true)"
SWR="project/inputs/extracted/swe-swr${TRACK:+/$TRACK}"
SRS="project/specs/sw-srs${TRACK:+/$TRACK}"
UIUE_TRACKS="$(python3 -c "import json;print(' '.join(json.load(open('project/config/swe-track-map.json')).get('uiue_tracks') or []))")"
if [ -n "$TRACK" ] && ! echo " $UIUE_TRACKS " | grep -q " $TRACK "; then echo "gate: skip（轨 $TRACK 不在 uiue_tracks）"; exit 0; fi
[ -d project/inputs/parsed_ui_ue/ue ] || [ -d project/specs/parsed_ui_ue/ue ] || { echo "gate: skip（无 UI/UE 双树）"; exit 0; }
for p in ${SWR}/swe-swr-config.yaml ${SWR}/prd_index.json project/config/uiue-screen-map.json project/specs/protocols; do
  [ -e "$p" ] || { echo "gate: 输入缺失 $p"; exit 1; }
done
echo "gate: 输入就绪（4 项）"
```

**策略 ①：fact-extract（交互事实抽取 + UXU 聚类 + 归域，确定性脚本）** —— UE 树的用户操作 / 事件 / 可交互元素 / 显示条件 / 界面跳转 / 设计稿未覆盖逻辑逐行成事实（UXF），跨屏同一交互聚为 UXU；as-built 界面树（`project/inputs/raw/06_ui_ue界面树/uiue-tree.json`，可缺）按帧号挂证据：

```bash
TRACK="$(cat project/runtime/swe-analysis/track_current 2>/dev/null || true)"
SWR="project/inputs/extracted/swe-swr${TRACK:+/$TRACK}"
python3 project/traceability/mounts/scripts/uiue-fact-extract.py --config ${SWR}/swe-swr-config.yaml --out ${SWR}/uiue_facts.json
```

- rc=0 → `units` / `facts_by_kind` / `units_by_domain` 抄进台账
- rc=1（`unassigned_units>0`）→ 有单屏未被屏域映射命中：按 `unassigned_sample` 补 `project/config/uiue-screen-map.json`（键 = PRD §3.2.x 功能域名，值可写 `<目录glob>/<单屏glob>`）后重跑本策略；**禁止带未归域单元继续**

**策略 ②：link-brief（挂接派工，确定性脚本）** —— UXU 按主归属域分组、每任务 ≤40 个，产出任务 brief + 共享通道目录 / PRD 目录 / as-built 目录：

```bash
TRACK="$(cat project/runtime/swe-analysis/track_current 2>/dev/null || true)"
SWR="project/inputs/extracted/swe-swr${TRACK:+/$TRACK}"
python3 project/traceability/mounts/scripts/uiue-link-brief.py --facts ${SWR}/uiue_facts.json \
  --prd-index ${SWR}/prd_index.json --out-dir ${SWR}/uiue-link
```

**策略 ③：link-dispatch（挂接 worker sliding-window 派发，通用 subagent）** —— 遍历 `${SWR}/uiue-link/tasks.json` 的 `tasks[]`（幂等：`output` 文件已存在且非空的任务跳过；重派轮只派 merge 列出的 `redispatch`）。worker 完整 role 定义 = `project/traceability/mounts/prompts/uiue-link-worker.md` 全文；每任务一个 invoke，prompt = role 全文 + 绑参：

```yaml
worker_role: yxspec-swe-analysis-uiue-link
workspace_root: <repo 根绝对路径>
attempt: 1（重派时递增，上限 3）
run_parameters:
  task: <tasks[].task>
  brief_path: <tasks[].brief>
  output_path: <tasks[].output>
retry_fix_context: <仅重派时携带：merge 输出 issues 中该任务的原文条目>
```

- 并发窗口 4（每条 assistant 消息 ≤4 个 invoke，窗口内一次性发出，回收一个补派一个）；worker 回报一行 `task=… units=… link=… …` 即视为完成，以落盘 JSON 为准
- 单任务 worker 失败 / 超时 → 记 fault 后重派 1 次；仍败 → 该任务留空，交 ④ 机检统一列入 redispatch

**策略 ④：link-merge（挂接机检 M1~M5 + 矩阵渲染，确定性脚本）**：

```bash
TRACK="$(cat project/runtime/swe-analysis/track_current 2>/dev/null || true)"
SWR="project/inputs/extracted/swe-swr${TRACK:+/$TRACK}"
SRS="project/specs/sw-srs${TRACK:+/$TRACK}"
SPEC_BARE="$(python3 -c "import json;print(json.load(open('project/config/yxspec.json'))['spec_id'])")"
python3 project/traceability/mounts/scripts/uiue-link-merge.py --facts ${SWR}/uiue_facts.json \
  --tasks ${SWR}/uiue-link/tasks.json --prd-index ${SWR}/prd_index.json --config ${SWR}/swe-swr-config.yaml \
  --out-json ${SWR}/uiue_link_matrix.json \
  --out-md ${SRS}/uiue-link-matrix-${SPEC_BARE}${TRACK:+-$TRACK}.md --title "${SPEC_BARE} ${TRACK}"
```

- rc=0（`redispatch` 空）→ 进入 ⑤
- rc=1 → 只把 `redispatch` 任务连同 `issues_sample` 中该任务原文回 ③ 重派（`attempt+1`），再跑本策略；**最多 3 轮**，仍有 redispatch → 停步上报（列任务与 issues），不得放行
- token 单项预检：`uiue-link-merge.py --resolve "<token>"`（worker 自检同此命令）

**策略 ⑤：人工过目门（确认后才放行 shard-plan）** —— 向用户展示：矩阵 MD 全路径、`stats.by_disposition`、`by_owner_domain`、PRD 缺口数、TBD 数、纯视觉数、重复合并数，并提示过目重点（PRD 挂得对不对 / 通道字段取值是否真实 / 缺口与 TBD 是否需上游澄清 / 纯视觉是否误杀）。

- 用户确认 Y → 把确认结论写 `${SWR}/uiue-link/gate-approval.md`（确认人、时间 `YYYY-MM-DD HH:mm:ss`、抽查范围与结论、放行依据），进入下一步
- 用户给出调整（如「UXU-xxxx 挂错 REQ」「纯视觉误杀」）→ 把意见作为 retry_fix_context 重派对应任务（③→④），再回本门
- 用户书面授权编排者代确认时，由编排者按同一口径抽查后写 `gate-approval.md`（注明「代确认」与授权来源），禁止无记录放行

**post（后置门控）** —— 本步完成后确认**产出物**落盘；缺任 → 停步重做，不得自报完成（gate 已 skip 的轨直接放行）：

```bash
TRACK="$(cat project/runtime/swe-analysis/track_current 2>/dev/null || true)"
SWR="project/inputs/extracted/swe-swr${TRACK:+/$TRACK}"
UIUE_TRACKS="$(python3 -c "import json;print(' '.join(json.load(open('project/config/swe-track-map.json')).get('uiue_tracks') or []))")"
if [ -n "$TRACK" ] && ! echo " $UIUE_TRACKS " | grep -q " $TRACK "; then echo "post: skip"; exit 0; fi
for p in ${SWR}/uiue_facts.json ${SWR}/uiue_link_matrix.json ${SWR}/uiue-link/gate-approval.md; do
  [ -e "$p" ] || { echo "post: 产物缺失 $p"; exit 1; }
done
python3 -c "import json,sys;s=json.load(open('${SWR}/uiue_link_matrix.json'))['stats'];sys.exit(1 if s.get('redispatch') else 0)" \
  || { echo "post: 挂接矩阵仍有 redispatch"; exit 1; }
echo "post: 产物就绪（3 项）"
```

**step 快照（全局回溯点）** —— post 通过后把**本步产物**单独提交并打快照 tag（幂等/非仓不停步；回溯用法见总纲 §步协议）：

```bash
TRACK="$(cat project/runtime/swe-analysis/track_current 2>/dev/null || true)"
SWR="project/inputs/extracted/swe-swr${TRACK:+/$TRACK}"
SRS="project/specs/sw-srs${TRACK:+/$TRACK}"
python3 project/traceability/mounts/scripts/snapshot-git-checkpoint.py --trace-root project/traceability --stage swe-analysis \
  --node uiue-link --outputs "${SWR}/uiue_facts.json ${SWR}/uiue_link_matrix.json ${SWR}/uiue-link ${SRS}" --repo "" \
  --tag true --tag-prefix "yxspec"
```

**失败埋点（on-failure 协议）** —— 本步**任何失败先记 fault 再停步**（severity/字段纪律与可选参数见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/fault-capture.py record --trace-root project/traceability --stage swe-analysis \
  --node uiue-link --phase <gate|execute|post|dispatch|other> \
  --category <gate_missing_input|exec_error|post_missing_output|contract_mismatch|env_dep|prose_ambiguity|other> \
  --rc <失败命令退出码，机械抄> --repro "<可重放的失败命令行，机械抄>" \
  --evidence "<错误输出头几行/缺失路径，机械抄>"
```

> 本步收尾（台账/快照/埋点）按总纲「## 步协议」执行，收尾命令在同一轮响应中一并提交；未按协议收尾 = 本步未完成。
