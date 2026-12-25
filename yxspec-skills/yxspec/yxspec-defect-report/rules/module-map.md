# 模块映射规则（defect-report · 提示词级摘要）

> 可执行权威：`scripts/yxspec_find_module_candidates`（`PATH_TO_MODULE` 路径片段表 + `KEYWORD_TO_MODULE` 关键词兜底
> + `ARCH_MODULES` 内置只读兜底表 + `load_arch_modules()` 按 SW-ARCH §6 `module_catalog` 块运行时刷新）。
> 本文件收编源 `README.md` §6「模块映射规则」——**示例基线**，不是本命令的判据；模块表以项目侧 SW-ARCH 为准。

## 1. 权威链（三级）

1. **SW-ARCH §6 运行时解析**（最高）：`{{%strategy.config.arch_doc_dir}}` 下最新 `sw-arch-*.md` 的
   `<!-- yxspec:block:module_catalog -->` 块逐行解析出标准 `MOD-xxx` 模块元数据（名称/动作/责任/父需求）。
2. **项目侧覆盖表**（可选）：`{{%strategy.config.module_map_override}}`（约定路径
   `project/config/defect-module-map.json`）存在即优先加载。同形 schema 与合并语义见脚本侧 helper
   `scripts/yxspec_build_def_context（内置模块映射读取）` 的 docstring；缺表 = 空覆盖，不报错不停摆。
3. **内置兜底表**：`{{%strategy.assets.module_map}}`（`assets/defect-module-map.json`，由
   `yxspec_find_module_candidates` 的 `PATH_TO_MODULE` / `KEYWORD_TO_MODULE` / `ARCH_MODULES` 导出）
   ——随源项目示例基线（`features/tsp`、`al/c/mqtt` 等 64 条目录片段 + 35 条关键词），**换产品线须以上两级覆盖**。
   注意 `ARCH_MODULES` 内置只有 `mod-unknown` 一条兜底，标准 `MOD-xxx` 元数据**必须**由 ① 的 SW-ARCH §6
   运行时解析提供；文档不可读时模块候选退化为 `mod-unknown`（如实降级，不编造）。
   SW-ARCH 文档不可读时按本表给出目录/关键词候选，且候选置信度自然压低（`confidence` 由 score 与命中项数决定）。

## 2. 输出契约

模块 ID 必须对齐 SW-ARCH §6 的标准 `MOD-xxx`（三位数字）。**禁止**输出旧式 `MOD-TSP / MOD-BMS / MOD-AL_MQTT`。
示例基线（源 README §6 逐字）：

| 场景 | 候选模块 |
|------|----------|
| MQTT / TL_A / TL_S | `MOD-004 tl_mqtt` |
| TSP 链路 | `MOD-001 tsp` |
| OTA | `MOD-003 ota_link` |
| BMS / SOC | `MOD-005 bms` |
| 控车/设防撤防 | `MOD-006 vcs` |
| BLE 触发 | `MOD-008 bt_app` |
| SIF / 一线通 | `MOD-014 proto_sif` |
| DSC | `MOD-031 dsc` |
| 存储/配置 | `MOD-034 storage` / `MOD-012 storemgr` |
| MQTT 平台适配 | `MOD-048 ia_mqtt` |

## 3. 不可定位时的行为（零臆造）

无候选模块时 `primary_module = mod-unknown`，`module_path` 与相关追溯字段写 `tbd — 待人工确认`，
report §5 标注 `confidence=none`，**不阻断**生成（由编码定位阶段补充）。禁止编造模块路径。
