
> **本步原则**：切图包只读，暂存目录每次重建；只合并像素完全一致的图（有细微抗锯齿差异的不合并，宁冗余勿误合）；manifest 的 x/y/w/h 是 1x 逻辑值、PNG 是 @2x，一律先缩到 1x 再进任何下游；exportScale≠2 或 resize 脚本探测不到即停步上报，不猜不补。

## 会话台账（Step级）

**step 指标台账** —— post 通过后**必须**追加一行（append-only；停步也照记；字段纪律与可选参数见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/ledger-step.py --trace-root project/traceability --stage mastergo-to-lvgl --node stage-assets \
  --action "<策略标识，<capability>/<impl>>" \
  --in <输入规模> --out <产出规模> --skipped <跳过数> --retry <重试数> --error <失败数> \
  --summary "<一句话 + 关键计数>"
```

**gate（前置门控）** —— 本步开始前确认**所需输入**就绪；缺任 → 停步，不得自报完成：

```bash
for p in project/inputs/mastergo-src; do
  [ -e "$p" ] || { echo "gate: 输入缺失 $p"; exit 1; }
done
echo "gate: 输入就绪（1 项）"
```

**策略：mastergo（切图包解析 + 暂存去重，脚本）** —— 读 `project/inputs/mastergo-src/manifest.json`（z 序与 1x 坐标的**权威来源**）、`00-*_切图注释.md`（分区语义/动态性）与 `组装渲染.png`（成品预期，留验收看）；每张 @2x PNG 调官方 resize-image.py 缩到 manifest 声明的 1x 尺寸，再按**像素 MD5 哈希**去重（与文件名/压缩无关，内容相同即同图），产出唯一 1x PNG 暂存集与 `project/inputs/mastergo-lvgl/staging/import_list.json`。切图包结构、命名规则与注释口径见 `project/traceability/mounts/references/cutout-package.md`。

```bash
python3 project/traceability/mounts/scripts/staging-mastergo.py stage \
  --src project/inputs/mastergo-src \
  --out project/inputs/mastergo-lvgl/staging \
  --export-scale-expected 2 \
  --import-list-name "import_list.json" \
  --name-map "" \
  --resize-script "" \
  --designer-home "" \
  --json
```

- **停步语义（rc 即判据，不写 prose 判停）**：`rc=0` 通过；`rc=3` = `manifest.exportScale ≠ 2`（切图包不是 @2x 导出，1x 坐标口径不成立）或 `manifest.json` 缺 `canvas`/`elements`；`rc=4` = resize 脚本探测不到（三个探测位全空）或单张缩放失败；`rc=2` = 切图目录不可读。任一非零 → 停步上报原因，**不猜不补**。
- **命名规则**：语义化 C 安全名（小写字母/数字/下划线，如 `icon_phone`、`gauge_ring`）；内置默认主页命名表，新页面未知图层回退 `zNN_<原始名转写>`。组件名/素材名即未来导出代码的标识，必须见名知义——**建议用 `--name-map` 传一份 `{z: 素材名}` JSON 人工覆盖关键字图层**（该开关见 cell config `name_map`，传空串 = 不覆盖，走内置表 + 回退）。
- **只合并像素完全一致的图**：有细微抗锯齿差异的不合并（宁冗余勿误合）。
- **幂等**：暂存目录按 `import_list.json` 重建；已存在且尺寸正确的 1x PNG 跳过重缩放（源脚本行为），重复执行结果一致。
- **留档**：`project/inputs/mastergo-lvgl/staging/import_list.json` 与（verify-render 步产出并回写暂存目录的）`expected_composite.png` 一起构成「组装验收」留档备查。

**展示（本步完成前）**：向用户复述 `--json` 摘要里的 `total` / `unique` / `dup_count` / `canvas`——即「几层→几张唯一素材（去重掉几张）」；`dup_count>0` 时说明是哪几层复用同一素材（`dup_of` 非空），这是下游建页时「组件名取层名、`img_path` 取复用素材」的依据。

**多页作业**：换下一个切图目录即重跑本步（`--src` 换成新包的**最内层**同名嵌套目录）——素材库为项目级，去重跨页生效的前提是页面进同一个 `.bkprj`（见 import-assets 步）。

**post（后置门控）** —— 本步完成后确认**产出物**落盘；缺任 → 停步重做，不得自报完成：

```bash
for p in project/inputs/mastergo-lvgl/staging project/inputs/mastergo-lvgl/staging/import_list.json; do
  [ -e "$p" ] || { echo "post: 产物缺失 $p"; exit 1; }
done
echo "post: 产物就绪（2 项）"
```

**step 快照（全局回溯点）** —— post 通过后把**本步产物**单独提交并打快照 tag（幂等/非仓不停步；回溯用法见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/snapshot-git-checkpoint.py --trace-root project/traceability --stage mastergo-to-lvgl \
  --node stage-assets --outputs "project/inputs/mastergo-lvgl/staging project/inputs/mastergo-lvgl/staging/import_list.json" --repo "" \
  --tag True --tag-prefix "yxspec"
```

**失败埋点（on-failure 协议）** —— 本步**任何失败先记 fault 再停步**（不记就停 = 丢现场；severity/字段纪律与可选参数见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/fault-capture.py record --trace-root project/traceability --stage mastergo-to-lvgl \
  --node stage-assets --phase <gate|execute|post|dispatch|other> \
  --category <gate_missing_input|exec_error|post_missing_output|contract_mismatch|env_dep|prose_ambiguity|other> \
  --rc <失败命令退出码，机械抄> --repro "<可重放的失败命令行，机械抄>" \
  --evidence "<错误输出头几行/缺失路径，机械抄>"
```

> 本步收尾（台账/快照/埋点）按总纲「## 步协议」执行，收尾命令在同一轮响应中一并提交；未按协议收尾 = 本步未完成。
