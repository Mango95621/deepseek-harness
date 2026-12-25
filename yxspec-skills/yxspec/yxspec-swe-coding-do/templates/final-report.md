> [yxspec 资产化] 复制自旧仓 `.claude/skills/swe-coding-do-build/templates/final-report.md`——逐字保留（仅加本溯源行），
> 随所属策略 cell 资产化；归位/退役随主会话统一裁决。

# 最终报告模板（swe-coding-do-build·模板）

> 步骤 11.7 最终报告骨架。对应原 swe-coding-do 命令 Step 11.7。
> 数据源：freeze_result.json + 全部 coding-result-*.md + INDEX + round 结果。占位符由编排器填充。

```markdown
编码执行完成（ARCH 驱动）：
- 承接轨：{track}（批次 {batch}；工程 {project_path}；编码域 {code_domain}）
- 接口冻结：{new 模块 stub 骨架 N 个，module_id 宏 append M 个，装配序注册 K 个}｜{skipped：{code_domain} 域不适用 C stub 模板，接口由 worker 按域文档落码}
- 编译路由：{build_route}（platform={build_platform}）
- 成功编码：N 个 MOD 模块
- 编码失败：M 个模块（如有，见索引备注）
- review 门拦截：K 个模块（如有）
- 自动 rebake：X 个模块重试，Y 成功 / Z 仍失败
- 编译结果：✅ 通过 / ❌ 失败（经 N 次修复后仍有 X 个错误）

**task_blockers 跳过统计**：{N} 个业务 TASK 因未决议 unresolved 跳过
- {module_id}.{task_id}: pending [{u_ids}]
- ...

**接口冻结 unresolved 类型**：{K} 条来自 freeze-interfaces#uf_candidates，提示上游契约缺口
- {type}: {reason}（defined_in={defined_in}）→ 建议走 `/yxspec:feedback create` 上报
- ...

**SW-ARCH/SW-IF 反向更新建议**：{N} 项 followup_arch_update（来自所有 plan resolution[].followup_arch_update == true）
更新目标必须通过 `/yxspec:change` 修改：
- `project/specs/sw-arch/{track}/sw-if/sw-if-{spec}-index.md`
- `project/specs/sw-arch/{track}/sw-if/sw-if-{spec}-if-mod-{nnn}.md`
- {module_id}.{u_id}: {建议更新位置摘要}

**接口证据链**：
- SW-IF evidence：`project/specs/sw-arch/{track}/sw-if/sw-if-{spec}-index.md`
- 本轮使用 upstream_apis：{N} 个，其中 {M} 个带 SW-IF API ID 追溯

**执行期问题记录（零阻塞产物，事后 feedback 闭环）**：
- blocked 模块（registry 漂移 / freeze 脚本落盘异常 = 输入物问题）：{K1} 个 — {module: notes}
- failed 模块（self_check 失败 / review-gate 拦截 / spawn 异常 / 超时 = 编码失败，经 rebake 一轮仍失败或属 review-gate 不 rebake）：{K2} 个 — {module: notes}
- blocking unresolved 收集（plan 保留的 no_default 项 + task_blockers 跳过 TASK）：{K3} 条
- toolchain / fix-loop halt（编译未验证或剩余错误）：{K4} 项
- 上游反馈 UF 候选（逐条调 `yxspec-upstream-feedback` skill 生成 `/yxspec:feedback create` 命令；`feedback_command_ready=false` 的列 missing_required_fields）
```

> [yxspec 改动] 旧模板末两行「建议下一步 /yxspec:swe-static-verify + 不自动执行」按本仓纪律删除——
> 下一步建议由命令级 advise 按命令编排图（command-flow.yaml）动态渲染，step 正文/模板零路由话语
> （swe-coding-plan/report 步同款处置）。其余逐字同源。
