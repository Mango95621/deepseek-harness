# 首轮允许的 carrier adaptation（承载方式改编白名单）

> 单一权威：本文件由源 SKILL.md〈首轮允许的 carrier adaptation〉节逐字物化（决策登记表 LD-010 / APPROVED_CARRIER_ADAPTATIONS 同源口径）。
> 消费方：design-checkpoint（设计摘要逐项对号）、controller-gen、prompt-migrate、resource-migrate（相对引用同一份，**不复制**）。

只允许改变承载方式，不改变业务语义：

- command 入口 → user-only controller skill；
- named/custom agent → host-native generic fresh subagent；
- agent body → faithful controller-private prompt；
- `name`、`description`、`tools`、`model` frontmatter → 删除并登记审计；
- 单消费者 script/template/rule → target package 物理复制；
- 同一常量/路径字面的多副本收敛为单一常量源（无语义变化的承载类修正，LD-019 禁 N 副本漂移）；
- 已证明的多消费者资源 → 已存在或明确批准的 shared canonical root；
- 固定安装路径 → package-relative resource resolution + 独立 workspace binding；
- source 执行宪法 → 切片库内联（`contracts/slices/` 生成期 Read + 内容三分 + `rules_inline` 登记），target 运行时对切片库零感知；
- harness 专属 dispatch 原语 → generic dispatch payload 和 controller-owned 状态；
- worker role prompt 的锚点/参数槽位 → 宿主 `yxspec_render_prompt` 工具机械渲染（`script-rendered-prompt-dispatch`，LD-018/LD-027）；`prompts/` 正文保持 byte-faithful；交付走盲派发 spawn-file 通道（`prompt_file`+`prompt_sha256`，worker 首个动作 Read+核对 hash，产物全文不进 controller 上下文）+ 瘦回报（状态词/计数/产物路径，产物落盘禁止回传）；通道与派发细节由切片库 dispatch-protocol（LD-027/LD-028）承载，禁止 ruflo 系（LD-028）。

首轮不自动新增 capability preflight、workflow confirmation、running-session 用户选择、retry/phase/artifact/commit 语义、prompt 限制或业务抽象。它们必须来自 source 事实或单独的用户批准。

## 新架构一律删除的三个旧载体（本仓口径补充，不属于白名单）

- 旧 workspace resolver（marker 探测）→ **删**：单仓基线，宿主 cwd 即仓根；package root 永不参与 workspace 推导（上表「独立 workspace binding」在本仓的落法 = 无需 binding）。
- `agents/openai.yaml`（宿主显式调用策略）→ **删**：宿主调用策略由引擎 frontmatter `disable-model-invocation: true` + 宿主技能发现承载。
- `gate --step N / --mark-done` / `task row-add|row-update|session-open|session-close` → **删**：io 门控 + core ledger 三层遥测 + master 的 ledger:command / close 槽承载。
