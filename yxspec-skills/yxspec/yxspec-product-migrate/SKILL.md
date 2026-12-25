---
name: yxspec-product-migrate
description: 旧配置迁移命令：把 project/config/yxspec.json（yxspec-config/v1）转换为 project/product/product.yaml（yxspec-product/v2 产品身份单源），同时把 project/config/anchor-templates/ 锚点模板整目录复制到 project/product/anchor-templates/（product/ 目录不存在时自动新建）。模板驱动（包内 templates/product-template.yaml 骨架与格式注释全保留）、必填身份键零丢失、无源键出 TODO 空桩（v2 格式文档明确"缺键=空表降级"合法）、不删不改源 yxspec.json、未迁移键与锚点覆盖差异如实报告。当用户要求"迁移产品配置""生成/初始化 product.yaml""yxspec.json 转 product.yaml""把锚点模板挪到 project/product"时使用本 skill。
inputs: '{"config": "project/config/yxspec.json", "anchor_src": "project/config/anchor-templates"}'
outputs: '{"product_yaml": "project/product/product.yaml", "anchor_templates": "project/product/anchor-templates/"}'
disable-model-invocation: true
metadata:
  opencode/autoinvoke: false
---

# yxspec-product-migrate：yxspec.json → product.yaml 迁移命令

## 概述

一次性把旧版单配置 `project/config/yxspec.json`（yxspec-config/v1）迁移为 v2 产品身份单源
`project/product/product.yaml`（消费方：ledger / gate / prd-analysis 链 / clarify 等均以
product.yaml 为 spec_id 与产品指路配置单源），并同步落位锚点模板。三件事：

1. **转换**：模板驱动生成 product.yaml（骨架与格式注释来自包内模板，值来自 yxspec.json）；
2. **复制**：`project/config/anchor-templates/` → `project/product/anchor-templates/`（同名覆盖并报告差异，不删除目标多余文件）；
3. **建目录**：`project/product/` 不存在时自动新建。

## 字段映射表（yxspec.json → product.yaml）

| yxspec.json | product.yaml | 规则 |
|---|---|---|
| `spec_id` | `spec_id` | 必填，缺失即 rc=1 中止（身份键不允许空值降级） |
| `naming_version` | `naming_version` | 缺省 `lowercase-paths/v1` |
| `product_scope.product` | `product_scope.product` | 必填，缺失即 rc=1 |
| `product_scope.in_scope` | `product_scope.in_scope` | 逐条迁入（长中文串按 YAML 双引号标量安全转义） |
| `product_scope.out_of_scope` | `product_scope.out_of_scope` | 同上 |
| `anchor_template` | `overrides.product.anchor_template` | 路径段 `config/anchor-templates` 重写为 `product/anchor-templates`；裸文件名补 `project/` 前缀 |
| `anchor_template_dir` | （复制源目录） | 缺省 `project/config/anchor-templates`，不写入产物 |
| `clarify_partitions`（可选） | `clq_priority_rules` | 有源且 PyYAML 可用时整节迁入；否则留空桩+告警 |
| `residue_tokens`（可选） | `residue_tokens` | 无源出 `[]` 空桩 + TODO 注释 |

其余键（`prd` / `hw` / `prd_pipeline_overrides` / `workspace_layout` / `product_scope` 内
`standard_version_policy`·`scope_revision` 等）**不迁移**：summary 如实列出留驻
yxspec.json，是否迁入 `overrides.product` 由用户人工评估（编译验证技能 等仍读 yxspec.json 的
`.platform` 等键，源文件不删不改）。

## 执行步骤

### Step 1 · Gate Check

- 自 cwd 上溯定位工作区根（含 `project/` 的目录）；
- `project/config/yxspec.json` 必须存在且可解析，`spec_id` / `product_scope.product` 必填；
- 包内模板 `templates/product-template.yaml` 与脚本 `scripts/yxspec_to_product.py` 存在。

### Step 2 · dry-run 预览

```bash
python3 .agents/skills/yxspec-product-migrate/scripts/yxspec_to_product.py --dry-run
```

核对 summary：范围条数、anchor_template 换径结果、未迁移键清单、告警。**目标
product.yaml 已存在且内容将变化、或锚点模板将出现 OVERWRITE-DIFF 时，先向用户展示再实跑。**

### Step 3 · 实跑

```bash
python3 .agents/skills/yxspec-product-migrate/scripts/yxspec_to_product.py --backup
```

- `--backup`：覆盖已存在的 product.yaml 前备份为 `product.yaml.bak-<旧spec_id>`（首次迁移
  建议携带；幂等重跑可不带）；
- 可选 `--root` / `--config` / `--anchor-src` 覆盖默认路径。

### Step 4 · 核对与报告（必做）

向用户报告四类事实，**不得省略**：

1. **迁移结果**：product.yaml 新建/覆盖/无变化，范围条数，anchor_template 换径前后值；
2. **未迁移键清单**（summary 已列出）——请用户裁决是否需要人工迁入；
3. **锚点模板复制报告**：NEW / SAME / OVERWRITE-DIFF（含大小）/ EXTRA-KEPT；
4. **告警**：典型如重写后 anchor_template 指向的文件不存在（模板缺失）、residue_tokens /
   clq_priority_rules 空桩需产品维护人补填。

### Step 5 · 提交

按自动提交规则：`git add` 仅限 `project/product/` 下本次产出文件（product.yaml、
anchor-templates/*；`.bak-*` 备份不提交），提交信息 `Added:<中文描述>`。
`.agents/skills/` 本身 gitignore 不入库；团队共享需走 teamai push / MR 通道。

## 红线

- **禁删禁改源**：project/config/yxspec.json 全程只读；
- **重跑即覆盖**：本命令按 yxspec.json 重新生成 product.yaml，人工续维护的改动会被覆盖——
  重跑前先 `--dry-run` 比对，需保留的手工键先登记并人工回灌；
- **锚点覆盖须明示**：OVERWRITE-DIFF / EXTRA-KEPT 必须出现在向用户的报告里，禁止静默覆盖；
- **身份键零臆造**：spec_id / product 缺失即中止，禁止占位续跑；
- 产物 UTF-8、LF、小写连字符路径命名。
