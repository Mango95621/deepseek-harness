# Lessons from the 2026-09 yxspec-init rerun batch

> 本文是 2026-09-02 试点项目 run-e 工作区 yxspec-init 重跑实战经验的回灌。
> 目标：补充 dispatch 派发、脚本渲染、manifest 同步与守门逻辑的实战检查。本文不覆盖 faithful prompt 和仓库级审计边界。§1~6 来自 yxspec-init 重跑批次，§7 来自 clarify 终审轮，§8 来自 2026-09-03 守门改进轮。

## 1. 派发前禁止把全部 worker 提示词预读进 controller 上下文

> **取代声明（2026-09-09）**：本节描述的承载方式——「每个 worker 的 role prompt 只在派发前渲染并 Read 一次」「跳过预读直接派发注入约 98KB」「controller 上下文里同一时刻只存在当前 dispatch 需要的那一份 prompt」——**已被 [`locked-decisions.md`](locked-decisions.md) LD-027（三次裁决，盲派发 + 瘦回报）与 LD-032①（明示 LD-018④⑤ 承载方式被 LD-027 取代）取代**。现行契约：渲染产物**全文不进 controller 上下文**（一份都不经过；渲染/落盘/hash/派发全 shell 机械，controller 只消费 stderr 诊断行，且禁止为排查而 Read 全文），默认 spawn-file 通道、仅 ≲4KB 且并发=1 才可 inline。本节以下文字保留为 2026-09 批次的历史记录，**不得据以实现**；实现一律以 LD-027/LD-032 为准。

- **每个 worker 的 role prompt 只在派发前渲染并 Read 一次**，prompt_path 仅作溯源登记。旧四趟模式（Read 模板→写 7 份物化文件→Read 7 份→注入）合计约 154KB 上下文；跳过预读直接派发注入约 98KB（口径：controller 侧会话上下文增量，按注入文本与物化文件字节数估算）。验收口径：controller 上下文里同一时刻只存在当前 dispatch 需要的那一份 prompt，出现第二份即违规。

## 2. 占位符替换只走脚本单通道，AI 不参与字面替换

- **机械替换与 AI 改写不得双轨并存**：同一槽位两处替换源互踩曾产出 `init-brief-init-w02-w02` 双重残留。裁决：字面替换只走 `scripts/render_prompt.py` 单通道（两段式哨兵：最长锚点优先摘出、值填入后不再扫描），AI 不做任何字面替换；渲染后由脚本对必含锚点做存在性把关。

## 3. 裸值锚点先摘出、run_parameters 完整路径直接填入

- **顺序敏感**：`INIT-W01-001` 与 `INIT-W01` 是前缀关系，必须最长锚点优先；`bucket_ambiguity_init-w01` 的真值路径内含桶号 slug，属合法值内容，结构性不得被再替换。每文件输出各锚点替换计数，残留口径以脚本 stdout 字节产物为准，残留非零即失败、不带残留派发。

## 4. 产物文件名小写 slug / 字段值大写 的边界先在渲染层钉死

- `scan_init.py` 以 `.lower()` 产出产物文件名（`bucket_ambiguity_init-w01.json`），字段值 `bucket_id`/`local_id` 保留大写（`INIT-W01-001`）。Windows 大小写不敏感但 Linux 敏感：写盘与校验一律用小写 slug；先 grep 证伪再落笔命名断言。

## 5. Git Bash 下 jq/管道取值先剥 CR 再比较

- `jq -r` 输出 CRLF，`$(...)` 只剥 \n 不剥 \r：凡用 jq 取值赋变量或喂循环一律 `| tr -d '\r'`，防桶 ID/数值带 CR 污染判断、任务行与 commit message。漏网实例：resume MODE 行曾是全文件唯一未剥点（run-e commit d360943 实证）。验收口径：grep 全文件 jq 消费点数与 `tr -d` 覆盖数相等，残余=0 才算通过。

## 6. 重派渲染必须逐字节一致（attempt 无关）

- 渲染函数不接收 attempt、时间戳或环境状态输入；retry 语义差异只由 retry_fix_context 承载。同桶同 plan 下 FULL 首派、retry、INCREMENTAL 重派（受影响桶删旧 JSON 后重跑）的重渲染输出逐字节一致——这把 source「retry 1 次同 prompt 同入参」从约定变成机械可断言性质。



## 7. target 修改后三 manifest hash 必须同步重算（同轮内完成）

- 任何 target 文件（scripts/prompts/templates/rules/SKILL.md）在终审后被再次修改，
  prompt/scripts/resources 三 manifest 对应条目的 hash 当轮同步重算并复跑 validator——
  跨轮补同步会被遗忘（实证：clarify 2fde7ef7 target 改动后 manifest 漏更，靠 7a3fe75d 补救）。
  验收口径：validator 终审 rc=0 的提交里，manifest hash 与工作树零偏差。

## 8. token 守门对 64-hex 摘要字面预剥离

- project_binding 的 token 匹配是 NFKC 子串匹配，sha256 登记串里必然出现短 token 的十六进制
  子串（实证：SKILL.md 切片 hash `fc254a3e` 命中 token `c25`）。validator 已在扫描前剥离
  64-hex 字面（2026-09-03）；后续改守门逻辑时不得丢掉这一步，否则填了 tokens 的包会被自家
  溯源 hash 阻断。

---

renderer 脚本与锚点映射表同属承载层，不构成 target 新增控制面。
