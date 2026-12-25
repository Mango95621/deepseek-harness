
# ┌─────────────────────────────────────────────────────────────────────────────
# │ [yxspec 副本] 复制自旧仓 yxspec/.claude/scripts/helpers/exit_codes.py
# │ 原型：多命令共享脚本（coding_batch=plan/do/verify/verify-pc 共用等）——主会话统一归位
# │ core/scripts/ops/ 后本副本退役。除头部溯源注释与 import 基点外逐字同源，见同目录 README.md。
# └─────────────────────────────────────────────────────────────────────────────
"""统一退出码定义（yxspec 各脚本共用）。

设计要点
 ========
* 0 / 1 由 POSIX 传统语义承载：成功 / 通用参数错误。
* 2 起为 yxspec 业务闸门专用，各语义由 validate / reconcile / write-* 等子命令
  抛出对应异常类后由顶层 except 拦截并退出。
* 各脚本入口 ``if __name__ == '__main__'`` 段统一 import 此模块，把 ``sys.exit(N)``
  改成 ``sys.exit(ExitCode.N.value)``，编排器可按数字精准判分支。
* 数字语义 0–11 全部冻结，禁止其他脚本覆盖既有数字的语义。

兼容性
 =======
* Python 3.10+。
* Windows 10/11 + Ubuntu 20.04/22.04 一致。
"""
from __future__ import annotations

from enum import IntEnum


class ExitCode(IntEnum):
    """yxspec 脚本退出码字典。

    Attributes:
        SUCCESS: 命令成功完成。
        INVALID_ARGS: 通用参数错误 / 状态不合法（task_id 不存在、字段缺失等）。
        FILE_NOT_FOUND: 输入文件不存在 / 解析失败。
        TASK_TYPE_MISMATCH: write-task-status 时 task.type 与 --expect-type 不一致。
        TASKS_PENDING_ON_DONE: write-index-row 写 status=done 时 plan tasks[] 仍有
            非 done 残留。
        IMPL_STATUS_MISSING: mapping-validate --require-impl-status 触发——mod-swr-mapping.json
            存在但 SWR 缺 impl_status 字段（防 swe-arch 任务 5 impl 精判被悄悄跳过）。
        SWR_COVERAGE_GAP: validate-tasks 发现业务 TASK 的 swr_ids 合并集合
            ⊇ MDG.frontmatter.swrs[] 不成立。
        BASELINE_FROZEN_VIOLATION: validate-tasks 发现 evolve 模块 baseline_frozen
            缺失或 TASK-001/002/evolve 的 done_check 未引用基线符号（M-X10）。
        BASELINE_DRIFT_VIOLATION: validate-tasks 发现反向 baseline_drift 配置错误
            （arch=new + dir 已存在但未校准 baseline_action_actual=evolve_from_drift）。
        FOLLOWUP_BLOCKLIST_VIOLATION: validate-tasks 发现 tasks[] 中 done_check
            / check_scope 字面命中 follow-up TODO 兜底黑名单。
        INTEGRATION_TASK_MISSING: validate-tasks 发现 APP 层模块有业务实现 task
            但缺集成装配 task（防 pub_*/handle_* 死代码）。
        UPSTREAM_APIS_MISSING: validate-tasks 发现 plan frontmatter 缺 upstream_apis
            且无 upstream_apis_exempt:true 显式豁免。
        PLAN_LINT_VIOLATION: plan_lint 发现 done_check 符号存在性 / 占位值 /
            契约防漂移 / 粒度 / COMMON 引用 / 锚点存在性 等规则命中 violation。
            （R4 委托对照表为 needs_human_review，不计 violation、不影响本码。）
        DONE_ASSERT_VIOLATION: write-task-status 写 status=done 时发现 task.done_assert
            有符号未落在 target_files 源码里（coding-worker 假完成：标 done 但功能未
            落地）。done_assert 符号由 plan-worker 在拆 task 时定义（new task 据 SW-IF
            public API + SWR + 协议锚点；evolve 据 baseline_frozen）。
    """

    SUCCESS = 0
    INVALID_ARGS = 1
    FILE_NOT_FOUND = 2
    TASK_TYPE_MISMATCH = 3
    TASKS_PENDING_ON_DONE = 4
    IMPL_STATUS_MISSING = 5
    SWR_COVERAGE_GAP = 6
    BASELINE_FROZEN_VIOLATION = 7
    BASELINE_DRIFT_VIOLATION = 8
    FOLLOWUP_BLOCKLIST_VIOLATION = 9
    INTEGRATION_TASK_MISSING = 10
    UPSTREAM_APIS_MISSING = 11
    PLAN_LINT_VIOLATION = 12
    DONE_ASSERT_VIOLATION = 13


def exit_with(code: ExitCode, message: str | None = None) -> None:
    """以指定 ExitCode 退出；可选打印 ``message`` 到 stderr 后退出。

    Args:
        code: :class:`ExitCode` 枚举值。
        message: 人类可读的诊断信息；``None`` 时不打印。
    """
    import sys
    if message is not None:
        print(message, file=sys.stderr)
    raise SystemExit(code.value)
