
> **本步原则**：Briefing Pack 是 Worker 的唯一事实源——§1~§5 的每一条（接口/信号流/故障注入点）必须能溯源到 it-grouping-proposal.md 与 SW-ARCH/SW-IF 的具体锚点，禁止凭模块名臆造接口或信号流；§6 Mock-Fake 边界按 config 边界表执行：AL 全 Mock（ia_*.h → Mock{header}.h），模块间 _if.h 按边界表白/灰名单处置（fake_dsc.c 保留 pub/sub 可见、fake_core_msg.c 保留消息路由——Fake 是保留信号流的 fake 实现不是摆设，逐 fake 声明保留的信号语义）；§7 框架规则（命名/CMake 注册模板/trace.yml 格式）按模板逐字带上，Worker 不得自行发明规范。分组缺关键证据（接口映射断链）→ 该分组标注 ⚠ 进简包并记 warn，禁止静默丢分组。

## 会话台账（Step级）

**step 指标台账** —— post 通过后**必须**追加一行（append-only；停步也照记；字段纪律与可选参数见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/ledger-step.py --trace-root project/traceability --stage swe-integration-verify --node brief-pack \
  --action "<策略标识，<capability>/<impl>>" \
  --in <输入规模> --out <产出规模> --skipped <跳过数> --retry <重试数> --error <失败数> \
  --summary "<一句话 + 关键计数>"
```

**gate（前置门控）** —— 本步开始前确认**所需输入**就绪；缺任 → 停步，不得自报完成：

```bash
for p in project/inputs/extracted/swe-it project/tasks/.it-sandbox-meta.json project/specs/sw-arch/sw-if; do
  [ -e "$p" ] || { echo "gate: 输入缺失 $p"; exit 1; }
done
echo "gate: 输入就绪（3 项）"
```

**策略：pack-gen（逐分组 Integration Briefing Pack）** —— ① 解析提案 → ② 逐分组填包（§1~§7）→ ③ 幂等检查。Briefing Pack 是 Worker 的**唯一事实源**——每个字段都必须溯源，禁止臆造。

**① 解析提案**（零派发回合；rc≠0 停步——提案缺失/零分组行 = 回 grouping 步确认）：

```bash
python3 project/traceability/mounts/scripts/brief_io.py list --proposal project/inputs/extracted/swe-it/it-grouping-proposal.md \
  --out project/inputs/extracted/swe-it/brief-groups.json --json
```

**② 逐分组填包**（幂等过滤：`check` 子命令判 brief 在位且提案行指纹一致 → 跳过重写；结构 = 模板 `project/traceability/mounts/templates/sw-it-brief.md.tpl` 逐节填充，7 节齐全）：

| 节 | 填充来源 | 零臆造要求 |
|----|---------|-----------|
| §1 分组元信息 | 提案行 + `project/tasks/.it-sandbox-meta.json`（source_branch / sandbox_commit） | 逐字照抄，不改写 |
| §2 参与模块源文件/头文件 | SW-ARCH §6 模块行 + SW-IF 定义文件定位 | src/if 路径必须**落盘前实测存在**——在 `project/source/app_src` 下 Glob/Read 探针逐行验证；未命中或与接口文档引用不一致时**以 app_src 实际文件为准修正**（模块实现 .c 可多个 → 指向 `MODULE_CREATE` 所在主实现文件），并在 §2 备注实际定位；**禁止把接口文档里「推断」的源码文件名直接抄进 §2**。ddd 链接按 `project/specs/sw-ddd/sw-ddd-*-mod-*.md` 命中才写，缺席省略该行 |
| §3 待测接口清单 | 提案 covered_interfaces → SW-IF 逐接口回表 | 每个接口 ID 必须在 SW-IF 命中定义（定义文件/调用方/被调方三列齐全），未命中 → 记 warn 进「⚠ 待澄清」节，禁止补值 |
| §4 信号流/数据流 | 提案理由列 + SW-ARCH §7 依赖关系 | 起点模块（触发事件）→ 接口/消息 → 终点模块（响应）三要素齐全 |
| §5 故障注入点 | 按接口逐个推导（AL 返回错误/定时器安装失败/消息队列满/资源耗尽） | 注入方式必须是真实 CMock 技法（`_IgnoreAndReturn(error_code)`）+ 期望行为可判（如 init 返回 RTN_ERR）；每个关键接口 ≥1 条 |
| §6 Mock / Fake 边界 | **边界表 = config（不自由发挥）** | 见下 |
| §7 测试框架规则 | 模板逐字（命名规范 `test_it_{group_id_lower}_{type}_{scenario}`，type ∈ iface,sigflow,fault,e2e；CMake 注册模板与 trace.yml 格式见 role prompt it-worker.md Phase 4/5） | Worker 不得自行发明规范 |

**§6 Mock-Fake 边界（旧文 §6 逐字，本仓表驱动）**：

- **AL 全 Mock**：`ia_*.h → Mock{header}.h`（ia_*.h 对应的 Mock{header}.h）——AL 是平台硬件抽象，集成测试里没有真件，全 Mock 隔离。
- **Fake（保留信号流）**：`dsc_if.h → fake_dsc.c（保留 pub/sub 可见）,msg_bus_if.h → fake_core_msg.c（保留消息路由）`——`dsc_if.h → fake_dsc.c`（保留 pub/sub 可见）、`msg_bus_if.h → fake_core_msg.c`（保留消息路由）。**Fake 是保留信号流的 fake 实现不是摆设**：参与分组用到对应接口时，Worker 必须用 fake 转发验证信号到达，fake 支撑文件探 `project/tests/integration/support`（缺席 → warn 提示先补 integration/support/，不阻塞 brief 生成）。模块间其余 `_if.h` 默认 Mock（纯隔离），只有边界表点名的走 Fake。

**③ 收尾自检**：提案内每个分组的 `project/inputs/extracted/swe-it/sw-it-brief-{group_id}.md` 全部落盘且 7 节齐全（`grep -c '^## §'` = 7）；缺任何一组 → 停步补写，不得 `--next`。

**④ 产物与来源登记**（本步只产 brief，其余列归属登记；旧文「输出文件」表 + 「追溯链」图逐字）：

| 产物 | 来源步 |
|------|--------|
| `project/inputs/extracted/swe-it/sw-it-brief-{group_id}.md` | **本步**（Worker Briefing Pack） |
| `project/tasks/task_sw_it.json` | spawn-it-workers（含分组状态索引 + cherry-pick 日志） |
| `project/inputs/extracted/swe-it/it-grouping-proposal.md` | grouping（用户确认） |
| `project/tests/integration/test_it_{group_id_lower}.c` / `_cmake_snippet_{group_id}.txt` / `CMakeLists.txt` | spawn-it-workers（Worker 产出 + 本命令合并片段） |
| `project/tests/reports/traceability/it-{group_id_lower}_trace.yml` | spawn-it-workers（Worker 产出） |
| `project/tests/reports/sw-it-{group_id}.md` / `project/specs/ts-it-{spec_id}.md` | report |

追溯链（旧文逐字；brief 是 SW-ARCH/SW-IF → 用例之间的承接件）：

```text
SW-ARCH-{YYYY}-{NNN}                     SW-IF-{YYYY}-{NNN}
  ├── {SPEC_ID}-MOD-001 ──┐                ├── {SPEC_ID}-IF-xxx ───┐
  └── ...                  ├──→ TS-IT-{SPEC_ID} ──→ {GROUP_ID} ──→ brief → test_it_*.c → sw-it-*.md
                           ┘
```

> 幂等：行指纹一致跳过；提案变更（分组行漂移）→ 对应 brief 自动重写。证据不足的分组照写 brief（⚠ 待澄清节承载），**不静默丢分组**——裁决留给 Worker self_check 与 build-run。

**post（后置门控）** —— 本步完成后确认**产出物**落盘；缺任 → 停步重做，不得自报完成：

```bash
for p in project/inputs/extracted/swe-it; do
  [ -e "$p" ] || { echo "post: 产物缺失 $p"; exit 1; }
done
echo "post: 产物就绪（1 项）"
```

**step 快照（全局回溯点）** —— post 通过后把**本步产物**单独提交并打快照 tag（幂等/非仓不停步；回溯用法见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/snapshot-git-checkpoint.py --trace-root project/traceability --stage swe-integration-verify \
  --node brief-pack --outputs "project/inputs/extracted/swe-it" --repo "" \
  --tag True --tag-prefix "yxspec"
```

**失败埋点（on-failure 协议）** —— 本步**任何失败先记 fault 再停步**（不记就停 = 丢现场；severity/字段纪律与可选参数见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/fault-capture.py record --trace-root project/traceability --stage swe-integration-verify \
  --node brief-pack --phase <gate|execute|post|dispatch|other> \
  --category <gate_missing_input|exec_error|post_missing_output|contract_mismatch|env_dep|prose_ambiguity|other> \
  --rc <失败命令退出码，机械抄> --repro "<可重放的失败命令行，机械抄>" \
  --evidence "<错误输出头几行/缺失路径，机械抄>"
```

> 本步收尾（台账/快照/埋点）按总纲「## 步协议」执行，收尾命令在同一轮响应中一并提交；未按协议收尾 = 本步未完成。
