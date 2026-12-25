---
name: submodule-aware-commit
description: 按 .gitmodules 自动分组提交修改文件 — 文件落在 submodule 内时在子模块内提交（不更新主仓指针），落在主仓时直接提交。封装 git-ai 锁规避、submodule 未初始化容错。当用户或编排命令需要提交一批可能跨 submodule 与主仓的源文件时使用，如 yxspec:swe-coding-do 模块编码完成提交、SC 自查修复提交、yxspec:swe-coding-verify 修复轮次提交。触发词：提交修改、commit 源文件、submodule 提交、跨 submodule 提交。
---

# submodule-aware-commit — 按 .gitmodules 分组提交 skill

> 单文件 skill，封装「读 .gitmodules → 路径前缀分组 → submodule 内提交 → 主仓只提交自有文件 → git-ai 锁规避」整套 bash 逻辑，统一 yxspec swe-coding-do / swe-coding-verify 等处的 git 提交流程。子模块指针的更新不属于本 skill 职责，遵循「子模块指针更新策略」由发布流程按需处理。

---

## 1. 使用场景

| 场景 | 触发位置 | 典型调用 |
|------|---------|---------|
| 模块编码完成 | swe-coding-do-spawn | `--prefix Added --message-body "{module_name} 模块编码完成（{baseline_action_actual}）"` |
| SC 自查修复 | swe-coding-do-spawn | `--prefix Fixed --message-body "{module_name} {sc_task_id} 自查修复（{fixes_count} 处）"` |
| 验证轮次修复 | swe-coding-verify-run | `--prefix Fixed --message-body "{module_name} 编码验证修复（第 {N} 轮，VP-{ID}）"` |

---

## 2. 命令行接口

```bash
python3 .agents/skills/submodule-aware-commit/scripts/submodule_commit.py \
  --files "<逗号分隔路径列表>" \
  --prefix Added|Fixed|Doc|Remove|Revert \
  --message-body "<≤40 字摘要>" \
  [--dry-run] [--json] [--repo-root <path>]
```

| 参数 | 必填 | 默认 | 说明 |
|------|------|------|------|
| `--files` | 是 | — | 待提交的文件相对路径，逗号分隔（**禁止包含空格**；脚本对每项 strip 后处理） |
| `--prefix` | 是 | — | CLAUDE.md §自动提交规则要求的 5 个前缀之一 |
| `--message-body` | 是 | — | 提交消息主体；脚本会拼成 `{prefix}: {message-body}` |
| `--dry-run` | 否 | false | 不执行 git，仅打印分组计划 |
| `--json` | 否 | false | stdout 输出 JSON 摘要（人读模式为多行文本） |
| `--repo-root` | 否 | 当前目录 | 主仓 git 根（一般无需指定） |

---

## 3. 输出格式（`--json`）

```json
{
  "status": "ok",
  "main_sha": "abc1234567",
  "submodule_shas": {
    "project/source/app_src": "def5678901",
    "project/source/sdk": null
  },
  "files_committed": 5,
  "groups": [
    {
      "target": "submodule:project/source/app_src",
      "files": ["features/led_indicator/led_indicator.c"],
      "sha": "def5678901",
      "commit_message": "Added: led_indicator 模块编码完成（new）"
    },
    {
      "target": "main",
      "files": ["features/yxspec/coding-result-mod-015.md"],
      "sha": "abc1234567",
      "commit_message": "Added: led_indicator 模块编码完成（new）"
    }
  ],
  "blockers": []
}
```

**status**：

| 值 | 含义 | 退出码 |
|----|------|--------|
| `ok` | 全部分组成功提交 | 0 |
| `partial` | 部分分组成功（如某 submodule 未初始化，已记入 blockers） | 1 |
| `nothing_to_commit` | 全部分组 add 后无变更 | 1 |
| `failed` | 致命错误（repo-root 非 git 仓库 / `--files` 为空）或全部分组失败 | 2 |

---

## 4. 核心算法

```
1. 解析 .gitmodules，提取 [submodule_path] 列表（最长前缀优先）
2. 对 --files 每项：
   - 找最长前缀匹配的 submodule_path → 分到 submodule 组
   - 无匹配 → 分到 main 组
3. git-ai 锁规避：
   - GITAI_PID = pgrep -f 'git-ai bg run' | head -1
   - kill -STOP GITAI_PID（若存在）
   - 等待 .git/index.lock 释放（最多 5 秒；超时记 `index_lock_timeout` blocker，不强删）
4. 对每个 submodule 分组（按 path 排序，行为可重复）：
   - submodule 路径下不存在 .git 文件/目录 → blockers += submodule_not_initialized，跳过该组
   - 否则：git -C <sub_path> add <相对路径>
   - 若 git diff --cached 为空 → 跳过 commit（不报错）
   - 否则：git -C <sub_path> commit -m "{prefix}: {message-body}"
   - 记录 sub_sha
5. 主仓分组：
   - git add <main 分组文件>（仅主仓自有文件，不含子模块指针）
   - 若 git diff --cached 为空 → 跳过 commit
   - 否则：git commit -m "{prefix}: {message-body}"
   - 记录 main_sha
6. trap 恢复：kill -CONT GITAI_PID
7. 输出 JSON 或人读文本
```

---

## 5. 边角与容错

| 场景 | 行为 |
|------|------|
| 文件路径不存在 | warn 并从分组中剔除；其他文件继续处理 |
| submodule 未初始化（无 `.git` 文件/目录） | blockers += `submodule_not_initialized:<path>`；其他分组继续；status=partial |
| `.git/index.lock` 持有超 5 秒 | 记 `index_lock_timeout` blocker；不强删（避免损坏他进程索引），后续 git 操作若仍被锁会自然失败并报告 |
| 某 submodule add 后无 staged 改动 | 跳过该组 commit，不计入 submodule_shas，不报错 |
| 全部组都无 staged 改动 | status=`nothing_to_commit`，exit 1 |
| 主仓非 git 仓库（无 `.git/`） | exit 2，failed |
| git-ai 进程不存在 | 跳过 STOP/CONT，不报错 |

---

## 6. 设计原则

1. **无副作用的失败**：脚本只在主仓和 submodule 内做 add/commit，不做 push/pull/reset/checkout
2. **主仓只提交自有文件**：主仓 commit 不含子模块指针；子模块指针的更新由发布流程（`swe-release` / `swe-sdk-release`）按「子模块指针更新策略」处理
3. **无 Agent 调用**：纯 git 操作 + JSON 输出，所有派发动作由命令编排
4. **可重入**：如果调用方传入的文件已经被 commit 过，git diff --cached 为空 → 跳过 commit；status 仍为 ok（不视为失败）
5. **提交消息透传**：调用方负责消息内容；脚本只负责拼 `{prefix}: {body}`，不做任何措辞润色

---

## 7. 与现有规则的契合

- 遵守 CLAUDE.md「自动提交规则」：前缀关键字限定 `Added / Fixed / Doc / Remove / Revert` 之一
- 不绕过 git hooks（默认行为；如 hook 失败则 commit 失败，blockers 含 `hook_failed`）
- 不使用 `git commit --no-verify`、`git push --force` 等危险操作
- 遵守 CLAUDE.md「子模块指针更新策略（强制）」：主仓子模块指针仅在发布时由发布流程更新，本 skill 的提交不改动指针
