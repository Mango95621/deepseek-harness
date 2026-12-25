---
name: 'ui-family'
description: 'UI 新链③·页面族分析:双证据(元素树 diff 面积加权 × 渲染图 diff)对屏做相似聚类,族内差异降级为状态。产出分族建议报告(并排对比图)+ families.json + ui-family-XX.xml 族规格(公共底座+变化区框+状态表)。机器只建议,分族经人工/AI 视觉预审定案后生效。'
principle: '第一原则:① 内容对齐——元素匹配按素材内容哈希(dedupe 后 assetKey)而非名字,同图异名不漏;② 面积加权——底座占比按面积计,小图标差异不稀释大区域一致性;③ 机器建议人定案——阈值只产生建议,分族报告必须经视觉确认(人工看图或 AI 多模态预审+用户终审)才落 XML;④ 切页边界——族间才切页,族内一律状态驱动;⑤ 幂等可重跑。'
disable-model-invocation: true
---

# ui-family · 屏聚类 → 族规格

## 用法

```bash
python3 scripts/family.py --mgdoc DIR/mgdoc.json --asset-map DIR/asset-map.json \
    --out DIR [--threshold 0.6] [--domain-name 收音机]
```

## 产出

| 文件 | 内容 |
|---|---|
| `family-report.md` | 分族建议:每族成员/底座占比/变化区框,附并排对比图路径 |
| `family-compare/F<id>.png` | 每族并排缩略对比图(AI 多模态预审 / 人工看图用) |
| `families.json` | 机器可读分族结果(下游 ui-visual/页面骨架生成 吃) |
| `xml/ui-family-<id>.xml` | 族规格(交付面):公共底座+变化区+状态表,交 swe-analysis 与 页面骨架生成 |

## 判定规则(references/clustering.md 同步维护)

1. 每屏元素 → 特征(内容键=assetKey 或 name;归一化中心点;归一化面积);
2. 两屏贪心匹配(同内容键且中心距≤0.08 屏单位);
3. 底座占比 = 匹配对面积和 ÷ min(两屏总面积),≥阈值建边;
4. 连通分量 = 族;族内未匹配元素 = 状态差,包围盒并集 = 变化区;
5. 状态名从屏名派生(qb_收音机-FM → fm;重名加序号);
6. 族间导航(nav):设计稿无跳转数据时留空,由人工/澄清补充。

## 人工定案

报告给出建议后:AI 用多模态读 `family-compare/*.png` 预审(成员是否同族、变化区框是否合理),结论写入报告;用户终审点头后 XML 生效。
