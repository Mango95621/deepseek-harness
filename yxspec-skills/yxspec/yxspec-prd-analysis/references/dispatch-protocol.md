# 派发协议与反例黑名单（prd-analysis AI 窄口子唯一源）

> 各 spawn 步（extract-spawn / anchor-judge 补提取+domain-judge / merge-judge / generate-spawn / review-spawn）派发前先读本文件。
> 变量口径：`$CFG` = `project/inputs/clarify/prd/prd-pipeline-config.yaml`（gen-config 派生产物）；`$OUT` = `project/inputs/extracted/prd`。
> worker 角色文件唯一源：`project/traceability/mounts/prompts/<role>.md`（包内同名位；worker-doc-base 纪律切片溯源副本见 `project/traceability/mounts/references/worker-doc-base.md`）。

## 派发协议（AI 窄口子统一走此协议）

- **盲派发 + 瘦回报**：worker prompt 由 `yxspec_product_pipeline { command: 'gen-worker-prompts' }` 渲染（实例参数 + 包资源表内联；包内角色/规则/模板绝对路径由 host 工具运行期解析）；渲染→落盘→hash→派发全 shell 机械，**渲染产物全文不进主 agent 上下文**；worker 终局回报仅状态词 + 计数 + 产物路径，产物落盘不回传。
- **spawn-file 默认**：`project/traceability/spawn/dispatch/<role>-<per-worker-id>.md` + `prompt_sha256`（per-worker 唯一文件名，同 role 并发严禁共用路径）；worker 首个动作 Read + 核对 hash，不符先重渲染比对，仍不符才 failed/prompt_hash_mismatch。渲染产物 ≲4KB 且并发=1 才可 inline。
- **滑窗三集合调度**（extract / 补提取 / domain-judge / merge-judge / generate 同协议）：pending（batch_id 升序）/ in_flight（≤ `$CFG` 对应 concurrency，编排器禁临场另定）/ done（**文件权威判据**：产物文件落盘 + 对应确定性自检通过；仅 TaskOutput 返回值不作数）。事件驱动补位（完成一个补位一个，**禁分轮批处理退化**——轮内最慢者拖整轮，利用率 ~50%）；单批 wall-clock > 15 min 未收 notification → 探测无果记 failed 释放槽位零阻塞；retry 波次隔离（主循环零 retry，全批收口后统一重试 ≤2 次/批，仍败报人工 batch_id+原因）；中断恢复按产物文件存在性 + 单文件自检，已 done 批不重跑。
- **并发单一事实源**：`$CFG` `extract.concurrency`（默认 7；0/省略=全批并行）/ `generate.concurrency`（4）；GLM 类后端 429 降 2–3 或渐进 4→7。
- **汇总表**：每批完成打单行（worker/batch/状态/耗时/tokens——tokens 取 usage.subagent_tokens），retry 波后终表。

- **payload 契约**（spawn-file 名单必含字段）：`worker_role` / `prompt_path` / `prompt_file` / `prompt_sha256` / `workspace_root` / `attempt` / `run_parameters` / `output_contract` / `retry_fix_context` / `rules_inline`。
- **阶段相位**（与 flow-contract phases 对应）：phase-1 配置与门禁（session-init/gen-config/gate）→ phase-2 索引与分批（build-anchor-index/gen-batch-plan/gen-briefs）→ phase-3 提取（extract-spawn）→ phase-4 归类补提（anchor-judge）→ phase-5 合并裁决（merge/merge-judge/pre-gate）→ phase-6 生成（generate-spawn）→ phase-7 审查（review-spawn）→ phase-8 校验定稿（verify/finalize）。
- **规则内联登记**：worker 通用纪律切片 `worker-doc-base` 已内联于派发 prompt（INLINE_RULES 同源），rules_inline 登记 slice_id=worker-doc-base。

- **worker 角色唯一源**：`project/traceability/mounts/prompts/<role>.md`（extract-worker / generate-worker / merge-judge-worker / review-worker；domain-judge 角色契约内联于生成 prompt——源 agent 文件缺失，D-5 重构）；worker Read 后该文件即唯一 role 依据，禁读其它角色文件/审计目录。

## 反例黑名单（编排器禁止操作）

| # | 禁止 | 正确 |
| - | --- | --- |
| 1 | 跳过 verify 直接 git commit | merge 后必须 verify，全部 PASS 才定稿 |
| 2 | 直接编辑 merge 后的 PRD | 修正 partial-extract → 重跑 merge + verify |
| 3 | 手动修改 id_map | merge 确定性产出，只读 |
| 4 | 在 config 中硬编码 spec_id | 由 yxspec.json 自动派生 |
| 5 | 以"token 不足"为由跳过 Worker 或批处理 | 拆 batch 或增加 concurrency |
| 6 | 用 Edit/Write 直接改 `$CFG` 自动生成物段 | 改来源（`yxspec.json` / `config.base.yaml`）后重跑 `yxspec_product_pipeline { command: 'gen-config', write: true }` |
| 7 | 在框架代码/基线里写死产品形态或项目标识 | 全流程身份读 `yxspec.json`；PRD 专有 `product_type`/`form_factor` 读 `$CFG`；框架默认只在 `config.base.yaml` |
| 8 | 给 `product_type` 设框架缺省 | 不设缺省——空值由 `resolve_product_type()` 抛错 + `validate_config` 阻断（空值静默加载 tbox 模板致功能域全错） |
