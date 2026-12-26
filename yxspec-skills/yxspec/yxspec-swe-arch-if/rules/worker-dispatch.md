# worker-dispatch — IF Worker 派发与降级

## 派发规则（§1.4.D）
- 派发前 controller 必须 Read `prompts/yxspec-swe-arch-if-worker.md` 并以全文作注入 prompt_text（注入制）。
- `module_action=evolve` 但 baseline_if_file / source_headers / existing_public_apis 均缺失 → 编排器在 brief 生成时标 `evolve_baseline_missing=true`（Worker 按 public_api_delta=unknown 处理、不强 fail）+ 记 UF（`retain_evolve_baseline_missing`）；IF-MOD 标 `generated_status=partial`（IF-B6，零阻塞）。
- 收到 retain → Worker self_check=fail（编排错误）→ 走 IF-B5 retry + 降级，不硬停。
- 任一 Worker 启动失败 → retry 1 次（重 spawn，传同一 brief_file）；仍失败 → 该模块 `if_mod_status=failed` + IF-INDEX 该模块行标 `mod_status=failed` + UF(`worker_spawn_failed`) + 跳过 + continue（IF-B4，零阻塞）。

## 收集结果（§6.1）
```json
{"module_id":"MOD-NNN","interface_count":12,
 "api_list":[{"name":"<module>_init","interface_action":"evolve","description":"初始化"}],
 "delta":{"retain":8,"evolve":1,"new":3},"self_check":"pass"}
```
- self_check=pass → done。
- fail → 自动 retry 1 次（重 spawn Worker，传同一 brief_file，零阻塞·IF-B5）；仍 fail → if_mod_status=failed + delta 兜底 none（IF-MOD 留空或 unresolved 标记）+ UF(`worker_self_check_fail`) + continue（IG2 对 failed 模块标 ig_fail_mod_failed，不整体 exit）。

## 门槛 vs 执行期边界
- **门槛（硬停）**：Step 1 Gate Check 全部（上游产物存在性 + contract-assert + layout-check pre + 上游 integrity-check）、IF-B1（contract.freeze.confirmed=true）。
- **软化形态**：IF-B7 needs_review（不 exit，IF-INDEX 标 pending + review_owner/review_reason，下游消费见 swe-coding-plan）。
- **执行期（零阻塞）**：其余 host 工具 rc≠0 / Worker 异常 / 断言失败 / brief 路径无效 / retry 上限耗尽 → 降级（捕获 rc + 诊断 + 单模块/单接口隔离 + 标 partial·草稿·unresolved + 落 UF 留痕 project/traceability/spawn/uf-if-<bn>.json + continue）。
