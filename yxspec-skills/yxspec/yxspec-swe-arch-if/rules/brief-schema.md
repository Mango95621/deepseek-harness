# brief-schema — IF Worker brief JSON

spawn 前为每个 in_flight 模块预写 `project/inputs/extracted/swe-arch/.spawn/if-brief-MOD-NNN.json`（ISSUE-14：`if-brief-` 阶段前缀命名，避免与 swe-arch impl-judge 的同目录 `brief-*.json` 同名混淆——两阶段 schema 不同，误读旧档应按 brief_stage_mismatch 上报，不得自行换路径），编排器只传 `brief_file` 单参。Worker 首步 Read 此 JSON 解析全部入参（禁止从自由文本 prompt 解析）。

```json
{
  "module_id": "MOD-NNN",
  "module_name": "...",
  "layer": "APP/SRV/HAL/DRV/BSP",
  "module_action": "evolve/new",
  "spec_id": "...",
  "baseline_if_file": "project/...（无基线填 —）",
  "if_dir": "project/specs/sw-arch/sw-if",
  "output_file": "project/specs/sw-arch/sw-if/sw-if-{spec}-if-mod-{nnn}.md",
  "source_root": "project/source/app_src",
  "public_api_delta": "none/changed（从 sw-if-plan.json 该模块段拷入）",
  "public_api_decisions": [
    {"decision": "retain/evolve/new", "api_name": "...", "reason": "...",
     "derived_from": "...", "no_existing_api_reason": "（仅 decision=new 必填）"}
  ],
  "briefing": {
    "existing_public_apis": [{"name": "...", "signature": "...", "derived_from": "..."}],
    "primary_swrs": [{"id": "...", "title": "...", "type": "FUN/IF"}],
    "shared_type_refs": ["..."],
    "constraints": {
      "coding_rules_ref": "§1 类型约定 / §6 API 规范 / §7 禁止事项",
      "error_code_base": "0x8000 + <模块编号> 左移 16 位（编码规则 §6）"
    }
  }
}
```

## 路径字段硬规则（Worker fail-fast）
- `baseline_if_file`：字面匹配 `^project/(specs|inputs)/.+\.md$` 或字面为 `—`
- `output_file`：字面匹配 `^project/specs/sw-arch/sw-if/sw-if-[a-z0-9_-]+-if-mod-\d{3}\.md$`
  （ISSUE-13：`<nnn>` = 模块编号三位数字（MOD-004 → 004）；收紧尾部为 `\d{3}` 排除
  `mod-003` 双 mod 段等不规则名，if-mod-mod-NNN 一律 fail）
- 任一路径以 `/` 起始 → fail `path_must_be_relative`
- 任一路径含 `..` → fail `path_contains_parent_ref`
- 任一路径缺 `project/` 前缀 → fail `path_must_be_absolute_or_project_relative`
- output_file 目录与 if_dir 不一致 → fail `output_dir_must_match_if_dir`

路径无效 → retry 1 次（IF-B8）；仍 fail → `if_mod_status=failed` + UF(`brief_path_invalid`) + 跳过 + continue。

## UIUE 可选键（仅UIUE/HMI 模块，非 UIUE 模块省略）
- `uiue_api_facts`：字面须为 `project/inputs/extracted/swe-arch/<track>/uiue-api-facts.json`（UIUE 接口事实包，由 if-plan 步 host 工具 `yxspec_swe_uiue_api_extract` 提取）。
- `uiue_binding`：`HMI-View` | `HMI-Control` | `HMI-Model`，取事实包 `bindings[<binding>]` 作为候选集合；`excluded` 内符号不得进入产品接口。`HMI-Model` 含业务输入 subject、业务入口 `biz_*` 与出站命令 `hmi_cmd_*`（均须在 `uiue-signal-binding.json`（信号绑定表） 中有绑定，见 steps/01）。
