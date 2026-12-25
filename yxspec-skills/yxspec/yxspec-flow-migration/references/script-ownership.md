# Script ownership and delivery closure

当 source script closure 含 helper、已有其他 flow 的消费者，或有人提议建立 shared layer 时读取本参考。模板、rules、sidecar 和 workspace resolver 的统一规则见 [`resource-ownership.md`](resource-ownership.md)。

## Classification unit

按**独立 consumer flow**分类，而不是按直接 caller 文件分类。同一 flow 内多个脚本互相调用仍只算一个 consumer。只有能从入口到脚本的真实调用链、配置引用或测试证明的 flow 才算 verified consumer。

每个 source script 恰好有一个归属：

| Ownership | Mechanical condition | Canonical location |
|---|---|---|
| `flow-local` | exactly one verified consumer flow | `<target-skill>/scripts/` |
| `shared` | at least two verified consumer flows with one compatible behavior contract | target repository's existing/approved canonical shared root |
| `deferred` | call chain or compatibility cannot be proven | keep source in place |

未来可能复用不算 consumer。若两个 flow 的 CLI、schema、退出行为或 side effects 不兼容，保持两个 flow-local script；不要靠 mode switch 或浅层 helper 把差异藏起来。

## Flow-local scripts

从冻结 source revision 物理复制到目标 package。首份 copy 保存 source SHA；只有必要的 package-relative path binding、CLI dispatch、envelope wiring 或 harness metadata 去绑定可以改变字节，并且必须在 manifest 记录 reason 和 canonical SHA。

脚本运行时应从自身 realpath 定位同 package 的 helper/template/rule，并从 host 或 package resolver 获得绝对 workspace。不要依赖当前 cwd、固定父目录层级、安装路径字符串或 migration records。

## Shared scripts

复用目标仓库已有的 canonical shared root，或只在用户明确批准且第二个 live consumer 已证明时建立 shared root。shared script 不是 discovery surface，也不存放 controller-private prompt 或 worker role。

一旦抽 shared，必须在同一变更中：

1. 更新所有已记录的 live consumers；
2. 验证相同 CLI、input/output schema、exit behavior 和 side effects；
3. 更新每个 consumer 的 focused tests；
4. 把 shared canonical path 和 target skill 一起列入 delivery closure。

否则保持 `deferred`，不要留两份可写 canonical copy。

## Runtime contract

每个 canonical script 都应有可复核的：

- deterministic CLI 和 exit behavior；
- 真实输入路径与输入 hash（若 source 有此约束）；
- 稳定 output schema 和落盘位置；
- 显式错误/degraded envelope；
- 仅在 source 明确授权时才发生 business content mutation。

脚本是 deterministic seam 的事实源。worker 的语义候选、prompt 说明和 audit manifest 都不能替代 script gate、schema、hash 或 exit code。

## Manifest and closure

在 `<TARGET_SKILL_DIR 所属 git 仓库根>/.agents/migration-records/<target-skill-name>/scripts-manifest.json` 登记每个 source script 一次：source/canonical path、ownership、consumer flows、source/canonical SHA、transformation、reason 和 delivery closure。这个 manifest 只供审计/validator 读取；target 不从中动态解析 script。record root 完整规则见 [locked-decisions.md](locked-decisions.md) LD-006。

`standalone` 表示所有 scripts 都 flow-local，delivery closure 只有 target package。`workspace-integrated` 表示至少一个真实 shared dependency，closure 为 target package 加 manifest 声明的 shared canonical paths。shared path 缺失、hash 不符或未记录 consumer 时迁移保持 pending。

## Completion criterion

脚本归属完成仅当每个 source script 都有唯一、有调用证据的 owner；每个 target 引用的 canonical script 都物理存在或在声明的 shared closure 内；所有消费者通过 focused tests；删除整个 audit directory 不改变 target script resolution。
