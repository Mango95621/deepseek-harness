---
name: 'ui-visual'
description: 'UI 新链④·可视化看稿台:吃 mgdoc + 素材库 + 族结构,产出①自包含 HTML 看稿台(逐屏渲染,族着色/状态切换/变化区高亮,浏览器直接打开)②EEZ Studio 工程草稿(.eez-project JSON+PNG,首次打开需校准)③各族全尺寸合成预览图(供 AI 多模态核对/人工过目)。EEZ 原生 C 输出永不进仓库,本节点是"信任关"不是代码源。'
principle: '第一原则:① 所见即真身——看稿台渲染的图与 codegen 引用、烧进板子的素材是同一批文件(asset-map 唯一映射);② 渲染保真——元素按设计稿坐标/层级绝对定位,位图原样贴图,矢量/纯色以占位框+语义名标注,不臆造视觉效果;③ 信任关留痕——核对结论(通过/偏差清单)落盘 report;④ 幂等。'
disable-model-invocation: true
---

# ui-visual · 看稿台(HTML / EEZ / 预览图)

## 用法

```bash
# ① HTML 看稿台(静态总览)+ 预览图
python3 scripts/board.py --mgdoc DIR/mgdoc.json --asset-map DIR/asset-map.json \
    --families DIR/families.json --out DIR

# ② 交互模拟器(UE 切换逻辑验证,浏览器可点)
python3 scripts/simulator.py --mgdoc DIR/mgdoc.json --families DIR/families.json --out DIR

# ③ EEZ Studio 工程(LVGL 9.0,每域一个 .eez-project,每状态一 Page)
python3 scripts/eez_project.py --mgdoc DIR/mgdoc.json --asset-map DIR/asset-map.json \
    --families DIR/families.json --out DIR/eez [--domain 收音机]
```

## 产出

| 文件 | 用途 |
|---|---|
| `board/index.html` | 静态看稿台:左屏列表(族着色),右画布渲染,变化区红框 |
| `simulator/index.html` | **交互模拟器**:选族 → 点状态按钮触发 ApplyState(同状态短路/变化区高亮/切换日志),验证 UE 切换逻辑 |
| `preview/F<id>.png` | 各族基准屏 1:1 合成预览(AI 多模态核对 / 人工过目) |
| `visual-report.md` | 核对结论模板(逐族:通过 / 偏差清单) |
| `eez/ui-NN.eez-project` | EEZ Studio 工程(LVGL 9.0;素材 base64 内嵌;编辑器 Page 列表逐屏查看;仿真器导航交互后续迭代) |

## 核对关(人工定案②)

AI 多模态逐族读 `preview/*.png`(或用户开 board/index.html 肉眼),核对:元素齐不齐、坐标对不对、素材对不对。结论写入 `visual-report.md`;有偏差回 ui-mgdoc-collect/ui-family 修数后重跑。
