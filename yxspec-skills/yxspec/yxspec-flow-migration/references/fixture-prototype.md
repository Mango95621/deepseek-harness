# Fixture prototype — script-only + 半停止 + 可选单 worker flow

> 为每轮迁移的 E2E 验证提供可复用骨架，避免现场手搓。原型取自 yxspec-clarify
> （script-only + STOP 半停止 + 可选 polish worker）；validator 侧的合成
> workspace 构造器见 `.agents/scripts/tests/test_flow_migration_validator.py`
> 的 `_fixture()`（目录树 + 三 manifest + contract 全套）。

## 1. 合成 workspace 清单（E2E 输入侧）

```text
<tmp>/ws/
  project/inputs/raw/          # ≥1 个含 TBD/歧义句的最小 md
  project/config/yxspec.json   # 最小 schema+spec_id（或缺省，验降级路径）
  project/tasks/               # 空，验证任务文件自动创建
  project/inputs/extracted/    # 空
```

## 2. gate rc 序列断言（机械链主干）

按 target SKILL.md 的 phase 表逐 gate 断言，模板：

```python
EXPECTED = [
    # (step, pre_rc, mark_done_rc)
    (0, 0, 0),   # session-open 后
    (1, 0, 0),   # 前置物存在
    # ...逐 phase 照 target 的 gate 表抄
]
for step, pre_rc, done_rc in EXPECTED:
    assert run(f"scan_xxx gate --step {step}") == pre_rc
    # ...执行该步主体...
    assert run(f"scan_xxx gate --step {step} --mark-done") == done_rc
```

要点：**把 target SKILL.md 的 gate 表原文作为断言来源**（语义保真锚点），
不要凭记忆重写；rc 序列即为行为契约。

## 3. 半停止点断言

```python
# STOP 语义：流程必须停在指定 phase 且产物可检查，不得自动越过
run_up_to_stop()
assert task_file_has("STOP") or interactive_gate_raised()
assert Path("project/inputs/extracted/<stage>/<expected>.json").is_file()
# 人工填入模拟后流程可继续到收尾
fill_answers_and_continue()
assert final_phase_completed()
```

## 4. 单 worker 注入断言（如有 worker）

- render_prompt.py 全量 `--map` + `--require` rc=0；渲染产物无项目词、无锚点残留；
- worker 输出 JSON 过 merge/校验脚本（用最小合成输入，不需要真模型——
  worker 逻辑单测与编排链 E2E 分离，E2E 用预录 worker 输出文件喂 merge）。

## 5. 落盘要求（LD-021）

fixture 与断言脚本随迁移记录存档（`migration-records/<flow>/e2e/`），
`static-validation.md` 的 runtime_evidence 引用其路径与 rc 摘要——
ENTRY_PORTED / FLOW_PORTABLE 判定必须能从存档复跑，不允许"当时跑过"口述。
