# 分 Agent 并发编排协议（滑窗盲派发 / mailbox / watchdog）

> **项目无关的通用协议**，从 yxspec swe-coding-plan spawn 体系移植、经 通用 4.0 code-to-srs 实战验证。
> 任何"并行派发多个子 agent 做独立工作单元、主会话回收结果"的场景均可套用（逆向文档生成、批量代码改造、批量评审均适用）。
> 配套脚本：`scripts/render_prompt.py`（机械渲染）、`scripts/collect_check.py`（收口校验）——两脚本项目无关，禁止改动，sha256 与源一致。

## 1. 适用判定

满足即用本协议：工作可切成 ≥3 个**互不写同一文件**的独立单元（进程组/模块/目录均可），单单元需读大量源码（超出主会话预算）。

## 2. 核心机制一览

| 机制 | 一句话定义 | 解决的问题 |
|------|-----------|-----------|
| 盲派发 | 渲染→落盘→sha256→派发全 shell 机械，产物全文不进主会话上下文 | 主会话上下文被 worker prompt 灌爆；凭记忆手写 prompt 失真 |
| mailbox | worker 完成信号 = decision.json 落盘，轮询文件而非依赖 agent 返回消息 | agent 返回不可靠（超时/丢摘要）；完成判定可持久化 |
| 滑窗 ≤5 | 三集合 pending/in_flight/done，完成一个补一个 | 一次性并发过多打爆 API/tool_calls 上限 |
| watchdog | spawn 前打点 start_ts，超时强制 failed 释放 in_flight | 卡死 worker 占住窗口 |
| 断点续传 | 以产物存在性定位重入点，done 不重跑 | 中断后整批重来浪费 |
| 瘦回报 | worker 只回报状态词+计数+路径，产物全文落盘不回传 | 回传正文又灌爆主会话 |

## 3. 邮箱目录布局

```
SPAWN=<批次目录>/.spawn/          # 仓库内，禁止 /tmp；草稿不入库
├── <UNIT>.params.json            # 每工作单元权威参数（主会话写）
├── dispatch/worker-<UNIT>.md     # 渲染落盘的派发文件
├── <UNIT>.fragment.md            # worker 产出片段（带分节标记）
├── <UNIT>.decision.json          # 完成信号：{unit,status,counts,tbd[],outputs[],failure_reason}
├── worker_runtime.jsonl          # spawn/end 打点流水
└── worker_timeouts.jsonl         # watchdog 打点（每 attempt 追加新行）
```

## 4. 派发链路（四步全 shell）

**① 机械渲染**（锚点 = 含花括号完整占位符串；`--require` 缺失 rc=3 拒绝派发）：

```bash
DISPATCH="$SPAWN/dispatch/worker-<UNIT>.md"; mkdir -p "$SPAWN/dispatch"
python3 <skill>/scripts/render_prompt.py --prompt <skill>/prompts/worker-prompt.md \
  --map '{group_id}=<UNIT>' --map '{group_name}=…' --map "{spawn_dir}=$SPAWN" \
  --map '{template_file}=<绝对路径>' --map '{mining_guide}=<绝对路径>' \
  --map '{epoch}=<int(time.time())>' \
  --require '{group_id}' --require '{group_name}' --require '{spawn_dir}' \
  --require '{template_file}' --require '{mining_guide}' --require '{epoch}' \
  > "$DISPATCH"        # stderr 一行 JSON 诊断是主会话唯一要看的
PROMPT_SHA256=$(sha256sum "$DISPATCH" | cut -d" " -f1)
```

渲染锚点集合可按 worker 模板增删，但 **派发命令的 `--map`/`--require` 必须与模板实际锚点严格一致**（多了 rc=3 不报、少了 rc=3 拦）。

**② spawn 前打点**：

```bash
EPOCH=$(python3 -c "import time; print(int(time.time()))")
echo "{\"group_id\":\"<UNIT>\",\"worker_kind\":\"…\",\"start_ts\":$EPOCH,\"status\":\"spawning\"}" >> "$SPAWN/worker_runtime.jsonl"
echo "{\"group_id\":\"<UNIT>\",\"start_ts\":$EPOCH}" >> "$SPAWN/worker_timeouts.jsonl"
```

重派规则：渲染锚点 `{epoch}` **复用首次值**（同 sha256）；timeouts **追加新行**（watchdog 重置计时）。

**③ 派发**（spawn-file 通道，payload ~1KB）：

```
Agent(
  subagent_type="general-purpose",
  description="<工作单元简述>",
  run_in_background=true,
  prompt=YAML payload:
    worker_role: <角色>
    prompt_path: <skill>/prompts/worker-prompt.md      # 溯源登记（未渲染原件，worker 禁读）
    prompt_file: <$SPAWN/dispatch/worker-<UNIT>.md 绝对路径>
    prompt_sha256: <PROMPT_SHA256>                     # worker 首个动作 Read+核对，不符即 failed/prompt_hash_mismatch
    workspace_root / spawn_dir / group_id / attempt
    run_parameters: 见 params.json（worker 自行 Read，payload 不复述）
    output_contract: fragment + decision + 瘦回报
)
```

通道规则：spawn-file 是唯一默认；inline（`prompt_text` 全文）仅当渲染产物 ≲4KB **且并发=1**。并发>1 禁降级串行。单消息 tool_calls ≤100 物理总控。

**④ 轮询收口四关**（每单元，按序）：

```bash
# 关1 watchdog：rc=1 → 强制 failed 释放 in_flight
python3 <skill>/scripts/collect_check.py --check watchdog --group-id <UNIT> --spawn-dir "$SPAWN" --timeout 1800
# 关2 decision：rc=1 未落盘 / rc=2 schema 不合
python3 <skill>/scripts/collect_check.py --check decision --group-id <UNIT> --spawn-dir "$SPAWN"
# 关3 fragment：rc=1 缺失 / rc=3 分节标记不全或空片段
python3 <skill>/scripts/collect_check.py --check fragment --group-id <UNIT> --spawn-dir "$SPAWN"
# 关4 终态：decision.status==done 且计数>0 → done；failed/blocked → 按失败表处理
```

> `collect_check.py` 的 decision/fragment 校验绑定了 fragment 分节标记（`<!-- FRAGMENT:FUN/IF:<UNIT> -->`）与 decision 字段（group_id/status/fun_count/if_count/fragment_file）。若新场景产物形态不同（如批量代码改造输出 patch），复制脚本到目标 skill 后仅改 `check_fragment`/`DECISION_FIELDS`，其余不动。

## 5. 滑窗循环

```
取 pending 前 ≤5 成批 → 逐单元【渲染→打点→后台 spawn】
→ 轮询：bash 检查 $SPAWN/*.decision.json 新落盘 或 TaskOutput(block=false) 发现 agent 终止
→ 逐收口：四关 → done/failed → 追加 end 打点 → 输出进度行 [n/total]
→ 补下一 pending 直至双集合空
```

顺序硬约束示例（文档生成场景）：平台/基础组必须先于业务组完成（业务条目的前置条件字段引用平台语义）。

## 6. Worker 协议要点（写进 worker prompt 模板的固定条款）

1. 首个动作：Read 派发文件并核对 sha256，不符立即 `failed/prompt_hash_mismatch`，不猜测继续
2. 数据源以 `params.json` 为权威，先读
3. 产物只落盘自己的 fragment + decision 两份文件，禁止改主文档/他人文件
4. 瘦回报：状态词 + 计数 + 路径；产物全文禁止回传
5. 禁止再派发子 agent（单层编排）
6. 上下文不足/需上层决策 → `status=blocked` 停下上报，不猜测

## 7. 失败与续跑

| 触发 | 动作 |
|------|------|
| render rc=3 | 补锚点重渲染，不得带残留派发 |
| prompt_hash_mismatch | 核对 --map 与模板锚点，重派 |
| watchdog 超时 | 强制 failed；重派可上调 --timeout 或拆小单元 |
| decision 未落盘 / schema 不合 / fragment 空或标记不全 | failed + attempt+1 重派（最多 1 次） |
| 二次失败 | 保留 failed 零阻塞推进，完成报告列明 |
| 全部 failed | 停止，首查单元粒度过大/预算超限 |
| 中断重跑 | 按 decision+fragment 存在且四关过 = done 不重跑 |

## 8. 移植清单（切到新工作场景时改什么）

| 保留不动 | 按场景改 |
|---------|---------|
| render_prompt.py（整个） | worker prompt 模板正文（角色/步骤/产物契约） |
| collect_check.py 的 watchdog/decision 框架 | fragment 校验与 DECISION_FIELDS（若产物形态不同） |
| 盲派发/打点/滑窗/瘦回报/续跑流程 | params.json 内容结构、分组策略 |
| 锚点体系与 --require 纪律 | 邮箱目录位置、输出主文档的 merge 方式 |

> `--check boundary`（需求边界分类，可选功能）依赖同 skill `references/boundary_rules.json`——该 JSON 是**项目数据**（类别/模块清单/标题模式均按源项目定制，通用 版随包仅作范本），新项目须按机制画像重写；规则缺失时该检查返回 rc=5 与 JSON 错误，不影响其余四关。
