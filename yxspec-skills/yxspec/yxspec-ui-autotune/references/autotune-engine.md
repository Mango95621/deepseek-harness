# autotune-engine — UI 位置自动调优引擎

> 本 cell 是 ui-autotune 的确定性引擎（方法论唯一权威）。命令侧（step-flow.yaml + 两个 step 策略）是薄封装，
> 只按参数调引擎并展示结果；本 README 与引擎脚本共同定义：流水线、子命令、spec schema、适配器契约。
>
> **本仓落位说明（迁移）**：本件为源 `ui-autotune/scripts/autotune-engine/README.md` 的 cell 自包含副本
> （流水线 / 子命令表 / spec schema / 适配器契约 / 已知限制逐字保留）。闭环编排入口在新架构由本 cell 的
> `scripts/run.py` 承担（源 `ui_pos_loop.sh` 的 bash 闭环逐逻辑搬运为 Python——本仓运行环境无 bash），
> 原脚本仍随 cell 保留于 `scripts/engine/ui_pos_loop.sh` 作 POSIX 侧对照。

## 流水线（闭环六步）

```
spec（UE 位置规格）
  └─→ 渲染截图（适配器 autotune_snapshot）
        └─→ 检测（yxspec_autotune_ui_pos_detect：像素亮区质心 / LVGL dump 权威坐标）
              └─→ 偏差分析（yxspec_autotune_ui_pos_diff：SHIFTED / MISSING 逐元素）
                    └─→ [可选 --fix] 补丁生成（yxspec_autotune_ui_pos_fix：按 fix-map 改坐标宏）
                          └─→ [--apply] 重编译（适配器 autotune_build）→ 重渲染重检测 → 收敛即停
```

- 编排入口：`ui_pos_loop.sh`（收敛判定：容差内 SHIFTED 数 == 0，或 `--iters` 耗尽）。
- 检测通道：`--detect pixel`（存在性/粗位置；文本有字号质心偏移）｜`--detect lvgl`（适配器
  `autotune_dump` 输出 `[DUMP]` 日志，LVGL 权威坐标，精确度默认推荐 `auto`：有 dump 用 lvgl）。

## 子命令

| 脚本 | 职责 | 关键参数 |
|------|------|----------|
| `yxspec_autotune_ui_pos_spec` | 位置规格生成/校验：UE positions md 表格 → spec；手写 spec 校验/规范化；`.c` 坐标宏 → fix-map 候选 | `--positions-md` / `--json` / `--scan-code` / `--validate` / `--out` |
| `yxspec_autotune_ui_pos_detect` | 截图检测（PPM/PNG）→ detected.json；`--discover` 全屏亮区扫描反推候选位置 | `--shot` / `--spec` / `--dump` / `--discover` / `--top` |
| `yxspec_autotune_ui_pos_diff` | spec ↔ detected 偏差分析 → deviations.json + md 报告 | `--spec` / `--detected` / `--tol`（默认 8px） |
| `yxspec_autotune_ui_pos_fix` | 按 deviations + fix-map 生成坐标补丁；`--apply` 落盘 | `--spec` / `--deviations` / `--fixmap` / `--apply` |
| `ui_pos_loop.sh` | 闭环编排上述四步（含迭代与重编译） | `<screen> --spec spec.json [--fix --apply --iters N --tol N]` |

## spec schema（`ui-autotune/spec@1`）

```json
{
  "schema": "ui-autotune/spec@1",
  "screen": "<屏名>",
  "canvas": {"w": 128, "h": 128},
  "elements": [
    {"id": "<元素id>", "label": "<中文名>", "kind": "text|image",
     "expected": {"x": 0, "y": 0, "w": 16, "h": 16}}
  ]
}
```

- 必须是含 `elements` 数组的 JSON 对象；`label` 缺省回退 `id`。
- 来源三通道：UE md 导出（`--positions-md`）/ 手写（`--json` 校验）/ 截图反推（`--discover`）。

## 适配器契约（新工程接入点）

适配器是业务仓侧的 bash 脚本（`--adapter FILE.sh`，缺省取业务仓根 scripts 目录下的 ui_autotune_adapter.sh），
需实现以下函数（`autotune_dump` / `autotune_build` 可选，缺失时对应通道降级/跳过）：

```bash
autotune_snapshot <screen> <out.ppm>   # 渲染目标屏并截图，成功返 0（必需）
autotune_dump     <screen> <out.log>   # 渲染目标屏并输出 [DUMP] 日志，成功返 0（可选：LVGL 通道）
autotune_build                         # 修复后重编译，成功返 0（可选：--apply 闭环）
```

缺适配器时引擎直接报错退出（`错误: 未找到适配器`），不静默降级。

## 已知限制

- 像素通道的文本元素质心受字号影响（`--tol` 需按字号放宽；精确验证用 lvgl 通道）。
- fix-map 指向错误代码位时修复不收敛——先核对 fix-map 候选与实际坐标宏的对应关系。
- `--fix --apply` 是门控改码：必须给 `--iters` 上限，收敛即停。
