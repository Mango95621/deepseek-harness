## 本轮派发参数（run_parameters，LD-027 payload 字段）

- worker_role: `slx-layout-optimizer`
- model（模型名）: {model}
- workbench（工作台路径）: {workbench}
- src_slx（源模型，codegen 后的冻结 slx）: {src_slx}
- skill_root（工作台规则包根）: {skill_root}
- exec_log（过程留档，断点续跑与审计唯一依据）: {exec_log}
- output_contract（输出契约）: {output_contract}
- rules_inline（派发边界与回报协议，内联切片）: {rules_inline}
- retry_fix_context（重试上下文；首派为空）: {retry_fix_context}
- attempt（本次是第几次派发）: {attempt}

## 交付要求（编排器侧）

1. 你的第一个动作是 Read `prompt_file` 并核对 `prompt_sha256`（两者都在派发 payload 里）；不符立即返回 `failed / prompt_hash_mismatch`。
2. 只改画布外观几何：**不动算法逻辑、模块参数、端口顺序、信号连接、labelString**（红线见 `skill_root/SKILL.md` §2 与 LAY-001/002 §1）。
3. 每单元完成先落 `{exec_log}`（单元 key / VERIFY 结果 / 产物路径）再进下一单元。
4. 交付闸门：`audit_model(<workbench>/{model}_layout.slx, <workbench>/temp/{model}_baseline.slx)` 的 `r.pass == true` 才算交付。
5. 终局只回报**状态词 + 统计计数 + 产物路径 + 失败原因**——产物全文落盘，禁止回传。
