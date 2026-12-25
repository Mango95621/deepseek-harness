---
name: 'ui-asset-dedupe'
description: 'UI 新链②·素材去重:吃 mgdoc.json + 原始切图,按字节哈希(MD5)精确合并 + 感知哈希(dHash)近似分组,产出全工程唯一的素材库(PNG 真身)与 asset-map.json(元素→物理文件多对一映射+内容哈希)。近似图不自动合并,出人工确认清单。'
principle: '第一原则:① 唯一真身——同一内容全库只留一份物理文件,多对一映射可追溯;② 不猜——近似(dHash 汉明距≤阈值)只提示不合并,人工裁决;③ 命名可编译——物理文件名 sanitize 成 [A-Za-z0-9_],附 md5 短缀防撞;④ 幂等——同输入重跑产出一致。'
disable-model-invocation: true
---

# ui-asset-dedupe · 切图去重 → 素材库 + asset-map

## 用法

```bash
python3 scripts/dedupe.py --mgdoc <outdir>/mgdoc.json --out <outdir> [--near-threshold 6]
```

- 输入:`mgdoc.json`(ui-mgdoc-collect 产出,元素含 `assetFiles` 相对路径)
- 输出:
  - `assets/<key>.png` —— 去重后素材库(全工程唯一真身;接目标工程时整目录拷入 app `res/`)
  - `asset-map.json` —— 元素→文件多对一映射 + md5/dHash + 近似组清单
- `--near-threshold`:dHash 64bit 汉明距离阈值(默认 6),距离≤阈值的**不同内容**图进 `near_review` 待人工裁决,不自动合并。

## 后续(人工)

`asset-map.json` 的 `near_review` 数组非空时:人看图裁决(同一张 → 手工并入 assets 并改映射;确属不同图 → 保持分离)。
