
> **本步原则**：validation 是三态非布尔：pass / pass_with_override / partial——partial 不是失败，是带条件通过（缺项标 partial + UF + continue，拦截下沉到下游 swe-coding-plan Gate Check），本步不硬停不回滚。Writer 白名单：只允许写 project/specs/sw-arch/sw-if/ + project/specs/sw-arch/sw-shared-types.md（registry 产物落 specs/sw-arch/ 根），禁止 project/specs/sw-if-* 旧布局。UI 业务契约（sw-ui-business-contract-*.json）只登记引用与摘要，registry 不复制端点/绑定语义；UI 校验独立于既有三项全局门，缺口模块写 ui_consumption_eligibility=blocked，不得把整个 registry 的 partial 改成 pass。CR 链尾收尾是本步设计内分支：pending stub 存在 → 回填 SWE.3 维度行（带证据）+ status 转 done + 刷新索引；不存在 → 自跳。registry 落盘且 validation.status 三态可读才算完成。

## 会话台账（Step级）

**step 指标台账** —— post 通过后**必须**追加一行（append-only；停步也照记；字段纪律与可选参数见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/ledger-step.py --trace-root project/traceability --stage swe-arch-if --node registry \
  --action "<策略标识，<capability>/<impl>>" \
  --in <输入规模> --out <产出规模> --skipped <跳过数> --retry <重试数> --error <失败数> \
  --summary "<一句话 + 关键计数>"
```

**gate（前置门控）** —— 本步开始前确认**所需输入**就绪；缺任 → 停步，不得自报完成：

```bash
TRACK="$(cat project/runtime/swe-arch/track_current 2>/dev/null || true)"
EX="project/inputs/extracted/swe-arch${TRACK:+/$TRACK}"
SDIR="project/specs/sw-arch${TRACK:+/$TRACK}"
ARCHDOC="project/specs/sw-arch${TRACK:+/$TRACK}/sw-arch-<SPEC_ID>${TRACK:+-$TRACK}.md"
for p in $SDIR $EX/mod-swr-mapping.json $EX/sw-arch-if-contract.json $SDIR/sw-if $SDIR/sw-shared-types.md $EX/sw-arch-modules.json $EX/.spawn $SDIR; do
  [ -e "$p" ] || { echo "gate: 输入缺失 $p"; exit 1; }
done
echo "gate: 输入就绪（8 项）"
```

**策略：five-source（契约注册表 + 三态 validation + CR 链尾收尾）** —— 5 源门禁 → registry 生成 →
validation 三项 → 收尾（session/CR 索引）→ UF 汇总。registry 聚合内容、validation 三项定义与收尾
UF 桶见 `.agents/skills/yxspec-swe-arch-if/rules/registry-build.md`。

**① 5 源存在性门禁（rc≠0 停步；任一 5 源缺失拒绝生成）**——含旧 gate_arch_if --gate registry 判定与
旧 test -s 链（任一缺失 `FAIL:missing <src>`）：

```bash
TRACK="$(cat project/runtime/swe-arch/track_current 2>/dev/null || true)"
EX="project/inputs/extracted/swe-arch${TRACK:+/$TRACK}"
SDIR="project/specs/sw-arch${TRACK:+/$TRACK}"
ARCHDOC="project/specs/sw-arch${TRACK:+/$TRACK}/sw-arch-<SPEC_ID>${TRACK:+-$TRACK}.md"
python3 .agents/skills/yxspec-swe-arch-if/scripts/registry-five-source.py --mode entry \
  --if-index-glob $SDIR/sw-if/sw-if-*-index.md \
  --shared-types $SDIR/sw-shared-types.md \
  --sw-arch $ARCHDOC \
  --mapping $EX/mod-swr-mapping.json \
  --if-contract $EX/sw-arch-if-contract.json --json
```

5 源按序：SW-ARCH.md / mod-swr-mapping.json / sw-arch-if-contract.json / sw-if-{spec}-index.md /
sw-shared-types.md。rc=2 → 前置缺失回 index-types 步；rc=7 → 拒绝生成（stderr 列缺谁）。
UI 业务契约（`$SDIR/sw-if/sw-ui-business-contract-*.json`）是可选第 6 源：存在才登记并校验；
不存在表示无 UI 项目，保持既有行为，不得因缺 UI 契约拒绝 registry 生成。

**② 生成注册表**（`--app-src-dir`：对 interface_contract 每个 function 实测声明头回填 header_path，
verified；MPU 工程源码根为 `project/source/mpu/app`，其他工程按实际根覆盖）：

```bash
TRACK="$(cat project/runtime/swe-arch/track_current 2>/dev/null || true)"
EX="project/inputs/extracted/swe-arch${TRACK:+/$TRACK}"
SDIR="project/specs/sw-arch${TRACK:+/$TRACK}"
ARCHDOC="project/specs/sw-arch${TRACK:+/$TRACK}/sw-arch-<SPEC_ID>${TRACK:+-$TRACK}.md"
if [ -d project/source/mpu/app ]; then APP_SRC_DIR=project/source/mpu/app; else APP_SRC_DIR=project/source/app_src; fi
UI_BC="$(ls $SDIR/sw-if/sw-ui-business-contract-*.json 2>/dev/null | head -1)"
set --
[ -n "$UI_BC" ] && set -- --ui-business-contract "$UI_BC"
python3 .agents/skills/yxspec-swe-arch-if/scripts/scan_arch.py contract-registry-build \
  --sw-arch $ARCHDOC \
  --mapping $EX/mod-swr-mapping.json \
  --arch-if-contract $EX/sw-arch-if-contract.json \
  --arch-modules-json $EX/sw-arch-modules.json \
  --if-index $SDIR/sw-if/sw-if-<SPEC_ID>-index.md \
  --if-dir $SDIR/sw-if \
  --app-src-dir $APP_SRC_DIR \
  --shared-types $SDIR/sw-shared-types.md \
  --shared-types-classify $EX/sw-shared-types-classify.json \
  "$@" --workspace-root . \
  --out $SDIR/sw-contract-registry-<SPEC_ID>.json \
  --spec-id <SPEC_ID> --pretty
```

输出必须落在当前真实顶层 `$SDIR/sw-contract-registry-<SPEC_ID>.json`；TRACK 为空时即
`project/specs/sw-arch/`，禁止因技能默认 track 路径另生成第二份权威 registry。UI 契约存在时，
registry 新增 `ui_business_contract_ref`（path/schema/sha256/spec_id/status/frozen）和每个契约模块的
`ui_consumption_eligibility`；契约端点/绑定语义只保存在契约文件，registry 不复制、不手写。
`public_api` 计数仍只来自 IF-INDEX 动作行，内部 HMI 消息/IPC 回调不得进入白名单。

**③ validation 三项 + UI 业务契约校验（零阻塞·IF-B11；三态非布尔——partial 不是失败，是带条件通过）**：

```bash
TRACK="$(cat project/runtime/swe-arch/track_current 2>/dev/null || true)"
EX="project/inputs/extracted/swe-arch${TRACK:+/$TRACK}"
SDIR="project/specs/sw-arch${TRACK:+/$TRACK}"
UI_BC="$(ls $SDIR/sw-if/sw-ui-business-contract-*.json 2>/dev/null | head -1)"
set --
[ -n "$UI_BC" ] && set -- --ui-business-contract "$UI_BC"
python3 .agents/skills/yxspec-swe-arch-if/scripts/registry-five-source.py --mode validate \
  --registry $SDIR/sw-contract-registry-<SPEC_ID>.json \
  --mapping $EX/mod-swr-mapping.json \
  --if-contract $EX/sw-arch-if-contract.json \
  --if-index-glob $SDIR/sw-if/sw-if-*-index.md \
  "$@" --workspace-root . --json
```

三项：① module_catalog 对账（registry ⊆ mapping ⊆ contract，集合相等）；② DSC 完整性
（dsc_contract[] 非空，与 SW-ARCH `yxspec:table:dsc` 行数一致）；③ API 白名单（allowed 类接口总数
== IF-INDEX interface_action ∈ {retain,evolve,new} 行数，白名单不漏放）。

- rc=0（全过）→ `validation.status=pass`
- rc=1（有缺项）→ `validation.status=partial` + UF(`registry_validation_partial`) + **continue**
  —— 拦截下沉到下游 swe-coding-plan Gate Check（PLAN-B2 要求 status ∈ {pass, pass_with_override}，
  partial 会被拦），本步不硬停、不回滚已产出的 registry
- 占位式 API（`*_api` / `const void *request`）必须标 `provider_only` / `needs_review`，
  不得进 allowed 白名单（needs_review 升级矩阵见 index-types 步 references/rules/needs-review-matrix.md）

UI 业务契约存在（或 registry 含 `ui_business_contract_ref`）时，同一命令追加第四组检查，**独立于
三项全局门**：复算 sha256（防源漂移/旧摘要）、schema/spec_id、契约冻结状态、端点 provide/consume
模块存在、消息名/字段/accessor 与 IPC 头文件符号可解析、binding 端点引用闭合、command_feedback 必须
有 `is_confirmation_source=true` 的反馈端、public API 计数未混入内部消息、registry 的
`ui_consumption_eligibility` 与复算一致。UI 失败 **rc=1** 且 `ui_validation_status=fail`，列出
`ui_blocked_modules`；未受影响的模块仍可 `eligible`，但缺口模块不得被下游当作完整。无 UI 契约时
`ui_validation_status=not_configured`，rc 仍按三项判定。不得把 UI 失败并入/改写成全局三项的
partial 或 pass。

**③b UIUE 旁路契约核验（零阻塞；仅存在 UIUE 事实包时执行）**——registry 定版后复核 UIUE 侧两件事：① 源漂移：源工程相对事实包已变化 → 重跑 if-plan 步的 UIUE 提取（幂等覆盖）后重新核验；仍漂移 → UF(`uiue_api_facts_drift`) 并停止 UIUE 模块下游引用；② 决议对账：复跑 `--check-plan`，结果落 `uiue-plan-check.json`（registry 不改写，UIUE 契约以旁路文件为准）。

```bash
TRACK="$(cat project/runtime/swe-arch/track_current 2>/dev/null || true)"
EX="project/inputs/extracted/swe-arch${TRACK:+/$TRACK}"
SDIR="project/specs/sw-arch${TRACK:+/$TRACK}"
if [ -f $EX/uiue-api-facts.json ]; then
  python3 .agents/skills/yxspec-swe-arch-if/scripts/uiue_api_extract.py --config project/config/uiue-api-source.json --check $EX/uiue-api-facts.json
  echo "uiue drift rc=$?"   # 0 无漂移；3 漂移（先重跑 if-plan 步提取，再回到本步）
  python3 .agents/skills/yxspec-swe-arch-if/scripts/uiue_api_extract.py --config project/config/uiue-api-source.json \
    --check-plan $EX/sw-if-plan.json --facts $EX/uiue-api-facts.json > $EX/uiue-plan-check.json
  echo "uiue plan check rc=$?"
fi
```

**④ CR 链尾收尾（本命令是 swe 链 stub 终点；常规非 CR 重跑自跳）**——探测：

```bash
TRACK="$(cat project/runtime/swe-arch/track_current 2>/dev/null || true)"
EX="project/inputs/extracted/swe-arch${TRACK:+/$TRACK}"
SDIR="project/specs/sw-arch${TRACK:+/$TRACK}"
ARCHDOC="project/specs/sw-arch${TRACK:+/$TRACK}/sw-arch-<SPEC_ID>${TRACK:+-$TRACK}.md"
python3 .agents/skills/yxspec-swe-arch-if/scripts/registry-five-source.py --mode cr-probe \
  --specs-dir $SDIR \
  --out $EX/registry-cr-probe.json --json
```

`pending_count=0` → 自跳完成（判定留痕已落 `project/inputs/extracted/swe-arch/registry-cr-probe.json`）。
`pending_count>0`（本次为某 CR 的 SWE.3 增量重跑；架构链尾 SWE.2+SWE.3 均完成）→ 逐 stub 执行：

1. **回填 impact（SWE.3 部分）**：定位该 stub（`project/specs/sw-arch/cr-{id}/cr-{id}-impact.md`），
   - §2 delta 表追加 swe-arch-if 维度行（维度列填：IF-MOD 增量 / IF-INDEX 重渲染 / shared-types 变更，
     **每行带证据列**——源码行号/commit/review 编号，无证据不通过 self-check）
   - §3 受影响文件索引补 SWE.3 产物行（`sw-if-*-if-mod-*.md` / `sw-if-*-index.md` /
     `sw-shared-types.md` / `sw-contract-registry-*.json`）
   - §4 审查指针：`review-swe_arch-{yyyy}-{nnn} {verdict}（{偏离数} 偏离）；
     commit {hash}`（未审查填 `待审查` 占位）
   - **frontmatter `status: pending → done`** + 填 `filled_at`（当前时间戳，`python3 -c "from datetime
     import datetime; print(datetime.now().strftime('%Y-%m-%d %H:%M:%S'))"`）
2. **刷新 CR 索引**（stub 转 done 后该 CR 的 `pending_stubs` 清空；原型副本
   `.agents/skills/yxspec-swe-arch-if/scripts/scan_changes.py`，主会话统一归位 core/scripts/ops 后改指规范本）：

```bash
TRACK="$(cat project/runtime/swe-arch/track_current 2>/dev/null || true)"
EX="project/inputs/extracted/swe-arch${TRACK:+/$TRACK}"
SDIR="project/specs/sw-arch${TRACK:+/$TRACK}"
ARCHDOC="project/specs/sw-arch${TRACK:+/$TRACK}/sw-arch-<SPEC_ID>${TRACK:+-$TRACK}.md"
python3 .agents/skills/yxspec-swe-arch-if/scripts/scan_changes.py index \
  --changes-dir project/changes --specs-dir $SDIR
```

**⑤ 收尾与 UF 汇总**——registry-build.md「收尾 UF 桶」四桶（auto_passed / skipped_with_diag /
failed_items / uf_candidates）逐桶核对本期执行记录：skipped_with_diag 落
`project/inputs/extracted/swe-arch/.spawn/uf-if-<bn>.json`；根因在上游的项生成 UF 候选清单
（`worker_spawn_failed` / `worker_self_check_fail` / `retain_evolve_baseline_missing` /
`brief_path_invalid` / `header_path_source_root_prefix` / `traceability_broken` /
`shared_types_zone_mismatch` / `sw_if_plan_validate_persistent_fail` / `ig_persistent_fail` /
`registry_validation_partial` / `ui_business_contract_invalid` / `ui_business_contract_drift` /
`ui_public_api_count_mismatch` / `unexpected_scan_rc`）。

> 幂等：registry 产物已存在且 ③ rc∈{0,1} → 本步自跳（重入即续）；上游 5 源或 UI 业务契约任一内容
> 变更（sha 与 registry.sources / ui_business_contract_ref.sha256 不一致）→ 重跑 ②（确定性重建）。
> 契约/registry 摘要变化后，引用旧摘要的 handoff、params、coding-plan 必须标 stale（保留旧版证据），
> 不得通过简单重算摘要绕过接口复核。

**post（后置门控）** —— 本步完成后确认**产出物**落盘；缺任 → 停步重做，不得自报完成：

```bash
TRACK="$(cat project/runtime/swe-arch/track_current 2>/dev/null || true)"
EX="project/inputs/extracted/swe-arch${TRACK:+/$TRACK}"
SDIR="project/specs/sw-arch${TRACK:+/$TRACK}"
ARCHDOC="project/specs/sw-arch${TRACK:+/$TRACK}/sw-arch-<SPEC_ID>${TRACK:+-$TRACK}.md"
for p in $SDIR $EX/registry-cr-probe.json; do
  [ -e "$p" ] || { echo "post: 产物缺失 $p"; exit 1; }
done
UI_BC="$(ls $SDIR/sw-if/sw-ui-business-contract-*.json 2>/dev/null | head -1)"
if [ -n "$UI_BC" ]; then
  python3 - "$SDIR/sw-contract-registry-<SPEC_ID>.json" "$UI_BC" <<'PY'
import hashlib, json, sys
reg = json.load(open(sys.argv[1], encoding='utf-8'))
ref = reg.get('ui_business_contract_ref') or {}
actual = hashlib.sha256(open(sys.argv[2], 'rb').read()).hexdigest()
assert ref.get('sha256') == actual, 'ui_business_contract_ref.sha256 与契约文件不一致'
assert ref.get('validation_status') == 'pass', 'ui_business_contract_ref.validation_status 非 pass'
assert reg.get('validation', {}).get('ui_business_contract', {}).get('status') == 'pass', \
    'validation.ui_business_contract 非 pass'
print('post: UI business contract ref ok')
PY
fi
echo "post: 产物就绪（2 项）"
```

**step 快照（全局回溯点）** —— post 通过后把**本步产物**单独提交并打快照 tag（幂等/非仓不停步；回溯用法见总纲 §步协议）：

```bash
TRACK="$(cat project/runtime/swe-arch/track_current 2>/dev/null || true)"
EX="project/inputs/extracted/swe-arch${TRACK:+/$TRACK}"
SDIR="project/specs/sw-arch${TRACK:+/$TRACK}"
ARCHDOC="project/specs/sw-arch${TRACK:+/$TRACK}/sw-arch-<SPEC_ID>${TRACK:+-$TRACK}.md"
python3 project/traceability/mounts/scripts/snapshot-git-checkpoint.py --trace-root project/traceability --stage swe-arch-if \
  --node registry --outputs "$SDIR $EX/registry-cr-probe.json" --repo "" \
  --tag True --tag-prefix "yxspec"
```

**失败埋点（on-failure 协议）** —— 本步**任何失败先记 fault 再停步**（不记就停 = 丢现场；severity/字段纪律与可选参数见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/fault-capture.py record --trace-root project/traceability --stage swe-arch-if \
  --node registry --phase <gate|execute|post|dispatch|other> \
  --category <gate_missing_input|exec_error|post_missing_output|contract_mismatch|env_dep|prose_ambiguity|other> \
  --rc <失败命令退出码，机械抄> --repro "<可重放的失败命令行，机械抄>" \
  --evidence "<错误输出头几行/缺失路径，机械抄>"
```

> 本步收尾（台账/快照/埋点）按总纲「## 步协议」执行，收尾命令在同一轮响应中一并提交；未按协议收尾 = 本步未完成。
