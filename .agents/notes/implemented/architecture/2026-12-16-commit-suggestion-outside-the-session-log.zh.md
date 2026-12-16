# Agent Note: 提交信息建议是一笔被显式声明的、落在会话日志之外的请求

Status: implemented

[English](2026-12-16-commit-suggestion-outside-the-session-log.md) | 中文

## Problem

[模型可见即已记录](../../../../docs/architecture.zh.md)：每一次模型请求都必须能从会话日志里重建，新增模型可见输入必须有对应的 session event。Git 面板的提交信息建议就是一笔没有任何 session event 承载的模型请求。`runSuggest` 用宿主自己的 git 命令读工作树、把 diff 排成帧、经面板的结构化 `LlmFace` 调 `ctx.llm.stream(...)`，再把文本交回浏览器。本包没有声明任何 `SessionEventMap` 成员，它的宿主服务只读一个会话的实时 cwd、持久化元数据与模型选择，别的什么都不读——于是日志里既没有 prompt、也没有路由、边界与答复。

这件事不写明就是漏洞而不是决定：重放一个会话的读者会看到一个提交，其信息由面板生成，却看不到模型被问了什么；而下一个收紧「模型可见即已记录」的改动，也没有记录可供查明这笔请求当时被允许跳过什么、为什么。

## Decision

**这条建议是操作者的动作，不是会话工作的一步，并且不落在任何日志里。** 按下一次就是一次有界请求（`suggestMaxBytes`、`suggestMaxOutputTokens`、`suggestTimeoutMs`）；操作者在场，并在任何提交发生前读到草稿；答复是消息框里的文本，永远不是会话或工具会据以行动的事实。这就是本例外，写在这里，而不是留给读者从「没有 append」中去推断。

**这笔请求在两个方向上都不进入会话。** 没有 session event，没有会话消息，没有 prompt 分节，没有工具 schema，没有消息投影：面板既不读转写也不写转写。包 README 里「对会话缓存前缀没有影响」这句话之所以成立，正是靠这一点——一笔被记录或消息形态的请求必然要进前缀，而缓存会为一次界面动作买单。

**路由按每次请求解析，绝不冻结。** `suggestProvider`/`suggestModel`/`suggestReasoningEffort` 优先，否则用会话持久的模型选择（只读，从不写），再否则用 agent 默认。`GenerateOptions.sessionId` 只为那些适配器确实要求的路线而设：OpenCode 会拒绝缺少其路由头的请求，而在别处该字段只是可选归属信息，于是一次性建议宁可不填，也不去用会话元数据装饰每一家 provider 的请求。这一取舍针对的是传输，不是日志。

**一个服务 seam 需要做什么。** 把这条请求变成已记录的，并不是在 `suggest.ts` 里多一次 `append`：一个拥有「辅助模型请求」的 seam 必须（a）持有 Session 而不是一个 `sessionId` 字符串，因为日志的写入者是 Session；（b）在派发前 append 一条「仅记录」的 pre-dispatch 事件，带上路由、system prompt、消息与 token 边界——即 `session/title-llm-request` 与 `web/deepseek-search-llm-request` 已经在用的形状；（c）让该事件类型被会话词汇表接纳（`KNOWN_SESSION_EVENT_TYPES` 由 `SessionEventMap` 生成），并写明较旧的读者如何跨过它——因为无法跳过一条未知且必需事件的读者会拒读整份日志；（d）让该事件不进入模型自己的上下文，这正是本例外存在的理由。只有到那一步，面板的端点才能成为该 seam 的消费方，而不是请求方。

## Alternatives considered

**把建议走 agent loop。** 这会让请求免费变成已记录，却在其余每个维度上落败：prompt 与答复会进入转写与缓存前缀，一次动作要付一轮的代价，一份界面草稿会被记成 agent 做过的工作。

**从面板的 host 半边直接调 provider 的 HTTP API。** 不采用：它会重复 `ctx.llm` 所拥有的路由解析、凭据、重试与错误映射、模型目录，并把某个适配器面写死，而该部署未必组合了它。

**让浏览器直接问模型。** 不采用：浏览器不持有凭据，而双半边界（ADR-0001）只允许 client 到达 host。

**干脆由面板 append 一条仅记录的事件。** 这是框架自己给辅助请求定的形状——标题 seam 在派发前 append `session/title-llm-request`，搜索 seam 同理——也正是本注记指名的后继 seam。但它不是一处局部改动：事件必须由一个持有 Session 的写入者拥有、被词汇表接纳、并给出读者兼容行为，而面板的 host 面如今是子进程与会话查询的适配器，并不是一次会话操作。没有那个拥有者就写下这条事件，等于把一笔没有会话操作发起的请求塞进会话的持久记录。

## Consequences

会话日志里没有「建议问了模型什么」，于是重放、导出与压缩看到的是一句没有请求在其背后的提交信息。面板的答复是唯一证据，而它并不持久：草稿活在输入框里。

整笔请求由面板拥有——排帧、边界、路由、失败映射，以及部署未组合 `llm` 服务时的 `llm-unavailable` 降级——并且必须继续由它拥有；那些配置字段正是为此存在，而不是等着将来某个 loop 接管的旋钮。

这个例外在构造上就是窄的。一旦建议离开了操作者的手——由 agent 或工具触发的建议、定时或后台的建议、自动提交的信息，或任何会话/工具会据其结果行动的通路——这笔请求就已经变成一次会话操作，属于上面的那个已记录 seam。

## Testing

请求侧在没有 Session 的情况下已被钉住：`tests/suggest.host.spec.ts` 覆盖排帧、未跟踪文件折入、路径过滤、路由解析（配置覆盖、会话选择、agent 默认）、finish-reason 映射、超时与 `llm-unavailable`；`tests/suggest-edges.host.spec.ts` 补上部分读与有损读；`tests/suggest-prompt.host.spec.ts` 与 `tests/suggest-prompt-config.host.spec.ts` 钉住 prompt 构造器及其配置。没有任何断言在证明「没有会话写入」，因为本包没有可断言的会话写入：没有 `SessionEventMap` 成员、没有 `session.append`、也没有 `@deepseek-ai/dsh-session` 依赖。
