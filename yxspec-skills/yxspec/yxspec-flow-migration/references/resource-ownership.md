# Resource ownership and package closure

在 source call graph 冻结后读取本参考，用同一套规则判断 scripts、templates、rules、embedded sidecars 和 workspace 绑定的归属。`flow-contract.json`、manifest 和 ledger 只记录判断；target controller 不读取它们。

## 归属单位

按独立 consumer flow 计数，不按直接 caller 文件计数。一个 flow 内多个脚本互相调用仍只有一个 consumer。只有能从入口到资源的真实调用链、配置引用或测试证明的 consumer 才算真实消费者。

| 归属 | 机械条件 | target 位置 |
|---|---|---|
| `flow-local` | 恰好一个已证明的独立 flow 消费 | target `scripts/`、`templates/` 或 `rules/` |
| `shared` | 至少两个独立 flow 消费，且行为契约兼容 | 仓库已有或用户明确批准的 canonical shared root |
| `reference-only-unwired` | 被文档引用、尚未接线或调用链无法证明 | 不进入运行闭包，记录为 audit-only/blocker |

“未来可能复用”不是 shared 证据。两个看起来相似的模板/脚本若契约不同，应保持两个 flow-local 副本，而不是加入 mode switch 或浅层 core。

## Flow-local 复制

单消费者资源从冻结 source revision 物理复制到 target package：

```text
<target-skill>/
├── scripts/       # executable scripts and their package-local helpers
├── templates/     # only templates used by this flow
└── rules/         # only runtime rules used by this flow
```

复制后脚本/模板从 package 自身位置解析资源，并通过参数或宿主提供的 workspace 获得 workspace。不要把当前仓库的安装路径、固定父目录层级或 audit path 写入 target。首份复制保留 source hash；必要的 carrier adaptation 必须记录新 hash 和原因。已转换为宿主工具的载体件（`yxspec_product_prd_*`、`yxspec_product_ut_report`、`yxspec_render_prompt`）不物理复制，target flow 直接使用宿主工具。

## Shared 资源

只有在第二个独立 flow 已经真实消费同一行为契约时，才复用仓库已有的 shared root。不要为了“以后可能复用”创建新的 core、family 或全局角色目录。shared 资源的 canonical path、全部 consumer、CLI/schema/退出行为和交付闭包必须同时更新并测试；否则保持 `deferred`。

shared root 的具体目录名由目标仓库现状决定。迁移器不得把某个示例目录名硬编码到 target controller；记录 canonical absolute path 仅用于 audit 和 dispatch binding。

## Templates and rules

模板和规则与脚本使用相同的 ownership 规则：

- 真实只被一个 flow 读取 → 物理打包进该 flow 的 `templates/` 或 `rules/`；
- 两个以上 flow 读取同一字节/契约且已验证兼容 → 共享 canonical root，并在 closure 中列出；
- 只在说明文档出现或尚未被脚本读取 → `reference-only-unwired`，不为满足“完整”而复制；
- 复制后必须验证调用者实际读取的是 target package 内的那份资源。

不要仅因为 source repository 有一个大 `templates/` 文件夹就把整个文件夹复制进每个 skill。按实际运行时传递闭包取最小集合。

## Workspace binding

需要业务数据路径的 target 按单仓基线处理：宿主 cwd 即仓根（或接受宿主传入的绝对 `workspace_root`），不再复制 workspace resolver 脚本。约定：

- 优先接受宿主传入的绝对 `workspace_root`；
- 未传入时以宿主 cwd 为仓根，并按 flow-specific markers 校验唯一性，不从 package root 或 audit path 推导；
- 无法确定唯一的 realpath `workspace_root` 时，零候选返回 `WORKSPACE_ROOT_NOT_FOUND`，多候选返回 `WORKSPACE_ROOT_AMBIGUOUS`；
- 只读，不创建目录、不写 state、不读 migration records。

宿主能力不占 `resources-manifest.json` 的 target 资源条目；若某 flow 仍有自研 resolver，记录它的真实 consumer，不要复制两份可写的 shared resolver。

## Worker prompt renderer（LD-018）

source 有 worker dispatch 且 prompt 正文含机械可替换锚点的 target，派发前直接使用宿主工具 `yxspec_render_prompt { prompt: '<prompts/ 存储副本>', map: ['<ANCHOR=VALUE>', ...], require: ['<必含锚点>', ...] }`，并按 controller SKILL.md 声明的锚点映射表调用。它是宿主提供的 dispatch envelope 生产工具，不随包复制，不是 shared helper：

- 只读 `prompt` 指定的 `prompts/` 存储副本，渲染产物只进 dispatch envelope（内存、管道或仓库内 `.spawn` 临时文件），禁止写回 `prompts/`；
- 替换为确定性两段式：最长锚点优先摘出，`run_parameters` 真值原样填入且值不再扫描；必含锚点缺失时非零退出；
- 只读，不创建目录、不写 state、不读审计记录、不读切片库；
- 锚点映射表与必含锚点清单声明在 controller SKILL.md，不落 `prompts/` 目录。

宿主 renderer 不占 target `resources-manifest.json` 的 carrier asset 条目（target flow 直接使用宿主提供的能力）；若某 flow 另有自研渲染脚本，记录它的真实 consumer，不要复制两份可写的 shared renderer。

## Execution constitution（LD-015 切片内联）

source 执行宪法已解散（LD-015）：不再以任何运行时形态存在，也无全文建库。迁移器按受众从 `.agents/contracts/slices/` 选取相关切片，做内容三分修订后**内联**进 target prompts/controller；切片的 slice_id 与 sha256 以 dispatch 的 `rules_inline` 登记。target 运行时对切片库零感知；内联时剥离切片自身 frontmatter，切片中的旧载体字面（`.claude/*`、旧 slash 命名）在内联前清除（LD-014）。历史记录（C 轮前的全文 `execution_contract`）由 validator 向后兼容，不再用于新迁移。

## `resources-manifest.json`

审计目录中的 manifest 至少记录：

```json
{
  "schema": "flow-migration-resource-ownership/v2",
  "flow": "<flow>",
  "source_revision": "<commit-or-dirty-working-tree-hash>",
  "repository_root": "<absolute repository root>",
  "distribution_mode": "standalone|workspace-integrated",
  "resource_roots": {
    "target": "<absolute target skill root>",
    "shared_root": "<absolute shared root or null>"
  },
  "delivery_closure": ["<target-skill-root>", "<shared-root-when-used>"],
  "files": [
    {
      "source_path": "<source path>",
      "target_path": "<target or shared path, null for reference-only-unwired>",
      "kind": "script|template|rule|resolver|contract|sidecar",
      "ownership": "flow-local|shared|reference-only-unwired",
      "consumer_flows": ["<verified flow>"],
      "source_sha256": "<64 lowercase hex>",
      "target_sha256": "<64 lowercase hex or null for reference-only-unwired>",
      "transformation": "byte-identical|adapted|reference-only-unwired",
      "reason": "<required for adaptation or deferred item>"
    }
  ]
}
```

Every runtime resource appears exactly once. `flow-local` must resolve below the target package; `shared` must resolve below the declared shared root and have at least two consumers; `reference-only-unwired` has no target path and does not enter target delivery closure. A missing or mismatched hash is a failed migration, not a warning.

## Completion criterion

Resource ownership is complete only when each source runtime resource has one evidenced owner, each target resource is physically present or in an explicitly declared shared closure, and removing the entire audit directory does not change target runtime resolution.
