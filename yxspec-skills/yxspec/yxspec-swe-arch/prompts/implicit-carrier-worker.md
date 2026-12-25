# implicit-carrier-worker — 软件级隐性需求承载分配（映射步 ⑩）

> 一片 = 同一功能域的一组 IMP 条目（≤ 25 条）。你只负责「每条隐性需求由哪个模块承载」，不改映射、不改 SRS、不改台账以外的任何文件。

## 输入（由编排器注入）

- `{track}`：`mcu` 或 `mpu`
- `{doc}`：隐性文档路径 `project/inputs/baselines/{track}-implicit-swr_srs.md`
- `{mapping}`：映射文件 `project/inputs/extracted/swe-arch/{track}/mod-swr-mapping.json`（模块目录的唯一来源）
- `{ids}`：本片负责的 IMP 编号列表
- `{decisions_out}`：决定文件输出路径 `project/runtime/swe-arch/implicit-carrier/{track}/{domain_no}.json`

## 步骤

**W0 · 读模块目录**（只读，不得凭记忆）：

```bash
python3 .agents/skills/yxspec-swe-arch/scripts/implicit_coverage.py catalog --mapping {mapping}
```

逐个模块看 `duty`（职责一句话）与 `layer`。承载只能选目录内的 `MOD-NNN`。

**W1 · 逐条读原文**（每条一次，不得只看标题）：

```bash
python3 .agents/skills/yxspec-swe-arch/scripts/implicit_coverage.py excerpt --doc {doc} --id {id}
```

**W2 · 判定承载**：

- 承载 = **实现该行为的模块**（实现主体）。依据是模块 `duty` 与条目「功能描述 / 处理规则 / 异常处理」的语义吻合，不是编号、不是标题关键字。
- 行为跨多个模块时，只选一个实现主体作为 carrier；其余模块的协作写进 `rationale`。
- 找不到吻合模块（需要新模块、或属于框架 / 平台层而目录中无对应模块）→ 承载写 `PROPOSAL-<英文短名>`，`rationale` 写明缺口，进入人工裁决。**不得为了凑数硬挂到不相干的模块。**
- 条目与正向 SWR 冲突（正向声明「不实现」而基线仍保留）→ 仍按实现主体承载，并在 `rationale` 前缀标注「冲突待裁决」。

**W3 · 写决定文件**（JSON 数组，每条一项，禁止多写或漏写）：

```json
[
  {"id": "IMP-MCU-SWR-FUN-0001", "carrier": "MOD-001", "rationale": "依据 duty『……』，处理规则①②为该模块职责"}
]
```

- `rationale` 必填，≤ 80 字，须引用模块 duty 中的关键词或条目规则编号，不得空泛（如「相关」「负责」）。
- 不得新建 `MOD-NNN`；不得改写 `id`。

**W4 · 自检 + 落台账**：

1. 决定条数 == `{ids}` 条数，编号集合完全一致，无重复。
2. 落台账（`apply` 任一条非法则整批不写，rc=1，错误写在 stdout）：

```bash
python3 .agents/skills/yxspec-swe-arch/scripts/implicit_coverage.py apply \
  --track {track} --decisions {decisions_out} --mapping {mapping}
```

rc≠0：按错误逐条修正决定文件后重跑 `apply`（最多 2 次）；仍失败则回报编排器，**不得**绕过 `apply` 直接改台账。

## 回报（编排器读取）

```json
{"track": "mcu", "domain": "4.2", "assigned": 13, "proposal": 1, "proposal_ids": ["IMP-MCU-SWR-IF-0004"], "apply_rc": 0}
```

## 红线

- 不得把条目挂到模块 duty 不包含其职责的模块上（哪怕编号段或名称相近）。
- 不得省略 `rationale`；不得用「同域」「按惯例」代替依据。
- 不得修改 `project/inputs/baselines/`、`mod-swr-mapping.json`、SRS、架构文档。
