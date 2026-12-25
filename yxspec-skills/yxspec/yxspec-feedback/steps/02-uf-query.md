
> **本步原则**：查询是纯投影：不创建、不改 UF/索引/任务台账，无产物落盘；feedback 目录不存在即如实报 rc=2 not found（不空造空表）；查询也可不经本步在任意时刻直跑收编件子命令（见策略正文）——本步只为步进主 agent 提供看板。

## 会话台账（Step级）

**step 指标台账** —— post 通过后**必须**追加一行（append-only；停步也照记；字段纪律与可选参数见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/ledger-step.py --trace-root project/traceability --stage feedback --node uf-query \
  --action "<策略标识，<capability>/<impl>>" \
  --in <输入规模> --out <产出规模> --skipped <跳过数> --retry <重试数> --error <失败数> \
  --summary "<一句话 + 关键计数>"
```

**策略：uf-ledger（UF 台账查询投影）** —— 只读两口径，输出即本步产物（终端看板），**零落盘**（不建/不改 UF、索引、任何文件）。

**口径 1 · list（全量/过滤列表）**：

```bash
python3 project/traceability/mounts/scripts/feedback_ops.py list --feedback-dir project/feedback --repo-root <workspace 根> [--open | --blocking | --stage <stage> | --json]
```

- 缺省列出**全部** UF；`--open` 仅列非 `closed`（open/fixed/verify_failed）；`--blocking` 仅列非 closed 且 severity ∈ {blocking, major}（阻塞项）；`--stage` 按 origin/upstream/blocked 三处 stage 任一命中过滤。
- 输出列：`UF-ID | status | severity | origin | upstream | next`；`--json` 吐全字段数组。

**口径 2 · status（单条摘要）**：

```bash
python3 project/traceability/mounts/scripts/feedback_ops.py status <UF-ID> --feedback-dir project/feedback --repo-root <workspace 根> [--json]
```

输出 frontmatter 摘要（非 `--json` 时附 `next_action` 与 `recommended_command` 两行）。

**rc 语义**：0=查询成功；2=`not found`（feedback 目录或目标 UF 不存在——如实上报，**不空造空表**）。

**直跑豁免**：查询无副作用，可不经本步在任意时刻直跑上述子命令（与旧单体 list/status 等价）。本步存在的意义 = 步进主 agent 的固定看板位：进 fix/verify 记账前先在此确认目标 UF 的当前 status 与 next_action，避免盲目派发被状态机 rc 拒绝。

> 状态机 + `feedback-index.json` 即续跑指针：每条 UF 的真实进度以 status 与索引 `next_action` 字段为准（open→fix / fixed→verify / verify_failed→fix / closed→none），不依赖步进游标。

**失败埋点（on-failure 协议）** —— 本步**任何失败先记 fault 再停步**（不记就停 = 丢现场；severity/字段纪律与可选参数见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/fault-capture.py record --trace-root project/traceability --stage feedback \
  --node uf-query --phase <gate|execute|post|dispatch|other> \
  --category <gate_missing_input|exec_error|post_missing_output|contract_mismatch|env_dep|prose_ambiguity|other> \
  --rc <失败命令退出码，机械抄> --repro "<可重放的失败命令行，机械抄>" \
  --evidence "<错误输出头几行/缺失路径，机械抄>"
```

> 本步收尾（台账/快照/埋点）按总纲「## 步协议」执行，收尾命令在同一轮响应中一并提交；未按协议收尾 = 本步未完成。
