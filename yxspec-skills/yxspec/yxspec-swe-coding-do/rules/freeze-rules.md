> [yxspec 资产化] 复制自旧仓 `.claude/skills/swe-coding-do-freeze/references/freeze-rules.md`——逐字保留（仅加本溯源行），
> 随所属策略 cell 资产化；归位/退役随主会话统一裁决。
# freeze 阶段下沉规则（swe-coding-do-freeze·下沉知识）

> 规则，非执行步骤。对应原 swe-coding-do 命令 Step 1/4/5 的细则段落。

## Gate Check 字段处置（步骤 1）

`do_gate.json` 由共享 `yxspec_swe_gate_check { command: 'do' }` 产出。零阻塞模式（默认）不传 `--enforce-resolution` / `--enforce-review`，故 gate 的 blocking/审查分支不触发 block；门槛仅留输入物存在性 + planned>0 + submodule。

| 字段 | 处置 |
|------|------|
| `status=block`（门槛：INDEX 缺失 / planned==0 / submodule 未就绪） | 门槛失败 → 报告 + 停止，提示先跑上游（输入物不齐强行继续=臆造） |
| `status=pass` | 提取 `project_path` / `modules_by_status`；`unresolved_blocking` 即使非空也不阻断，收集进执行期问题记录（落 UF 候选），继续步骤 2 |
| `error_type` 含 `script_error` | 展示 `script_errors[]`，落 UF 候选，降级继续；确实无法降级才门槛停止 |

`reconcile_drift` 字段简要展示（如有）。`modules_by_status` 用于 spawn 阶段候选筛选。
`unresolved_blocking`（plan 阶段 accept_default / 无 default 保留项）不阻断 do：由 `task_blockers` 单 TASK 隔离或 UF 闭环，统一在 build 阶段最终报告的执行期问题记录汇总。

> do 不做审查门控（do 不传 --enforce-review，gate 输出 review_gate=null）；硬审查门控在编码后 verify 阶段。

## 门槛后零阻塞（默认，套用 swe-coding-plan 零阻塞模式）

门槛通过后，blocking 未决议 / registry 漂移 / freeze 失败 / toolchain 错误 / review-gate 拦截（spawn 阶段 transition 扫 TBD/死代码）等一律不中断执行——按「单模块降级隔离（输入物问题→blocked / 编码失败→failed）+ UF 候选事后闭环」继续。门槛（输入物存在性 + planned>0 + submodule）是唯一阻塞点；不设 --auto 之类开关，默认即零阻塞。

## registry 漂移零阻塞处置（步骤 4）

`registry-consistency-check` 三项检查 + 返回码语义：
- rc=0 → module_set / baseline_action / ifmod_coverage 全过，进步骤 5
- rc=2（registry 文件缺失）→ 门槛失败停止，提示先运行 swe-arch-if 接口规范节点
- rc≠0（module_set 不一致 或 ifmod_coverage 缺失，`yxspec_swe_scan_arch { command: 'registry-consistency-check' }` 返回 ExitCode.INVALID_ARGS=1）→ **零阻塞**

零阻塞处置（rc≠0）：按 conflict type 解析冲突模块列表，逐个隔离：
```
yxspec_swe_transition { module: '{module_id}', to: 'blocked', extraField: ['notes=registry 漂移 / IF-MOD 缺失，待 UF 闭环'] }
```
冲突模块从本轮剔除，**evolve/AL/未冲突模块继续步骤 5**。仅当全部模块冲突（无可用输入）才门槛停止。

两种 conflict type：
- `module_set_mismatch`（missing_in_registry）：plan 范围内模块未在 registry，SW-ARCH vs registry 漂移。
- `ifmod_missing_for_new_api`（modules）：registry `interface_contract` 含非 retain 接口增量的模块缺 IF-MOD——**真上游缺口**（区别于 delta=none 合法缺失）。此时「重跑 swe-arch-if」建议**真正有效**：该模块确有 API 增量，重跑会生成其 IF-MOD。判定键为 interface_action 非 retain 且函数名/api_id 非空，天然排除空函数名幽灵条目。检查默认启用（未传 `--swif-dir` 时用约定路径 `project/specs/sw-arch/sw-if`，不存在才 skipped），使 plan/do 全入口（含旧命令）的 C1 宽容分流与 C2 门禁绑定生效。

> module_set 漂移 / ifmod 缺失根因均在 registry 上游，唯一修复路径是重跑 swe-arch-if（记 UF 候选提示）。门槛后零阻塞期间，受影响模块隔离为 blocked，不拖垮全局。

## freeze-interfaces 分流与防护（步骤 5）

`yxspec_swe_scan_arch { command: 'freeze-interfaces' }` 统一承接全局共享文件的 new 模块写入协调（app_module_id_def.h / common/module_id_def.h 的 module_id 宏 append、app_main.c / fw_main.c 的装配序注册）。

### IF-MOD 合法缺失分流（delta=none）

上游 swe-arch-if 按 `public_api_delta` 决定是否生成 IF-MOD——「无接口增量即不生成」是正确设计（避免 AI 填空文档幻觉签名）。本消费端据此分流，不再把「无 IF-MOD」一律判 error：

| 场景 | status | 行为 |
|------|---------|------|
| 有 IF-MOD 的 new 模块 | `generated_full` | 全量生成 _if.h + .c stub + 全局集成（原路径） |
| 有 IF-MOD 的 evolve 模块 | `evolve_noop`/`evolve_append` | 对照 baseline 头检查声明齐缺（原路径） |
| 无 IF-MOD 的 evolve 模块（delta=none） | `evolve_noop`(reason=no_ifmod_delta_none) | 签名权威=baseline 头，freeze 无事可做，零写盘 |
| 无 IF-MOD 的 new 模块（纯消息/无 public API） | `generated_skeleton` | 从 plan source_files 解析路径，自举最小骨架（guard+MODULE_DECLARE / 生命周期 stub+MODULE_CREATE）+ 全局集成 |
| `.c` 已存在（worker 已编码） | `skipped_coded` | 防覆盖（A-23 幂等） |

> 骨架路径权威 = 编码计划 frontmatter `source_files`（`--plan-dir`），不按命名约定机械推导——模块名前缀不统一（如 `led_indicator_if.h` 带  前缀），猜名字会生成孤儿文件。plan 缺失或无 `_if.h` 条目 → 回退约定 + warning。
> 真上游缺口（有接口增量但 IF-MOD 真丢）由步骤 4 `ifmod_coverage` 门禁拦截，不会到此分支——执行器只管优雅降级，门禁管真错误。

**new 模块**：全量生成 `<module>_if.h`（include guard + 共享类型 + 函数声明 + MODULE_DECLARE，跨模块引用类型按 Registry `defined_in` 自动 #include）+ `<module>.c`（每 API 一个 stub + 生命周期 stub init/start/uninit + MODULE_CREATE 定义）；并 append module_id 宏（按 assembly_hint.layer 选 app/app_module_id_def.h 或 common/module_id_def.h，offset 取已用最大+1）+ 注册装配序（按 reg_macro 在 app_main.c/fw_main.c 装配函数末尾 append REG_*_MODULE(name)）。幂等：宏/装配已存在则跳过。

**evolve 模块**：信息性——baseline 头已有对外接口则 no-op；缺失声明只记 warning 交对应 MOD coding-worker 补。freeze 不改 baseline 头、不碰 module_id 宏 / 装配序。

**stub 三重防护**：stub 带 `INTERFACE-FREEZE STUB` 标记 + 日志 + 错误返回，确保「能编译、绝不被误当已实现」。

**MOD worker 覆盖 stub**：spawn 阶段 coding-worker 落地实现时，检测目标 .c 中带 INTERFACE-FREEZE STUB 标记的函数体，整体替换为真实实现（worker prompt 已透传此约定）。

**uf_candidates 处置**：来自 `freeze_result.json` 的 `uf_candidates[]`（type_materialize.warnings 解析），每条含 type / reason / defined_in / severity，列上游契约缺口，提示走上游反馈流程上报。装配前置未就位 warning（predecessors_required）仅信息性提示，不阻断。

> evolve/AL 模块的 module_id 宏与对外接口复用 baseline，freeze 对其是 no-op，故 new 模块冻结失败不阻塞 evolve/AL 编码。
