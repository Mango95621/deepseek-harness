
> **本步原则**：分组纪律——元素的「分组」与「坐标」必须采用设计稿原生分组，不得按基线素材方式人为拆分（人为拆分装饰件会在实机产生接缝与缺口），基线的分层结构写进 base 列供编码参考、不进元素分组。坐标纪律——取材即复制，`file` 一律指向页面自己的 `<屏>/assets/design/`，禁引用外部包路径（文档必须自包含）；**不重排 z**（state-visibility.json 按 z 匹配，重编号即静默失配），删除后 z 留缺号并写 redundancy_note。白名单纪律——谁回写 manifest，谁同批重生成 state-visibility.json，自检断言 visible[].z ⊆ manifest.z。命名纪律——元素 name 保留中文语义（那是交付物），Designer 素材/组件名 ASCII 化（字母/数字/下划线且不以数字开头）；禁重名（页内唯一）。

## 会话台账（Step级）

**step 指标台账** —— post 通过后**必须**追加一行（append-only；停步也照记；字段纪律与可选参数见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/ledger-step.py --trace-root project/traceability --stage mastergo-to-lvgl --node build-doc \
  --action "<策略标识，<capability>/<impl>>" \
  --in <输入规模> --out <产出规模> --skipped <跳过数> --retry <重试数> --error <失败数> \
  --summary "<一句话 + 关键计数>"
```

**gate（前置门控）** —— 本步开始前确认**所需输入**就绪；缺任 → 停步，不得自报完成：

```bash
for p in project/inputs/mastergo-lvgl/staging/import_list.json project/inputs/parsed_ui_ue/ui; do
  [ -e "$p" ] || { echo "gate: 输入缺失 $p"; exit 1; }
done
echo "gate: 输入就绪（2 项）"
```

**策略：v4（UIUE 元素表 v4 重建，脚本 + 编排）** —— 五条子命令，按场景选用。规则细节（真值层级/design-crop/元素表示口径/同域复用红线/位图字形/素材字段标准）见 `project/traceability/mounts/references/v4-rebuild-spec.md`。

**⓪ 作业树就位（首跑必做：`project/inputs/parsed_ui_ue/ui` → `project/inputs/parsed_ui_ue/ui-v4`，源树只读）** —— `project/inputs/parsed_ui_ue/ui` 是 **uiue-parse 命令的独占产物**，本命令**只读不写**；重建与去重全部在作业树 `project/inputs/parsed_ui_ue/ui-v4`（= 本 cell io.outputs）里做。

```bash
python3 project/traceability/mounts/scripts/rebuild-v4.py stage-tree --src-ui project/inputs/parsed_ui_ue/ui --dst-ui project/inputs/parsed_ui_ue/ui-v4 --json
```

字节复制整棵 ui 树（已存在的文件默认**不覆盖**，保住上一轮 v4 成果；要强制刷新加 `--force`）。幂等：重跑只补缺件。

**① 屏去重（批量作业第一步必跑，禁逐屏重复劳动）** —— 判定用**像素比对**，不用文件名/md5（同名副本的 PNG 编码可能不同但像素全等）。作业对象是**作业树**（ui-v4）——A/B 档「复用代表屏内容」的改动必须落进本命令的产物树，不得回写源树：

```bash
python3 project/traceability/mounts/scripts/rebuild-v4.py screens --ui-dir project/inputs/parsed_ui_ue/ui-v4 \
  --same-max 0.0 --near-max 1.0 \
  --variant-max 15.0 --json
```

产「A 像素全等（mean=0）/ B 近似重复（mean<1.0 且差异局限局部）/ C 状态变体（成片）/ D 不同屏」四档分组。**A/B 档「复用代表屏内容」时必须一起处理 `file` 指向**（实测教训：只照抄 manifest、素材目录没复制/改指 → 47 条断链 + 拼装残差 26.017/255，且因没人对它跑过拼装校验而长期未暴露）；两种正解二选一——① 把素材复制到 alias 屏自己的 `project/inputs/parsed_ui_ue/ui-v4/<域>/<屏>/assets/design/`；② 改指同库兄弟屏相对路径 `../<代表屏>/assets/design/zNNN_*.png`（**推荐 ②**，不产生 47×N 份重复素材；下游要求「单屏目录可独立拷走」时用 ①）。二者都不是引用外部包路径——禁的是 `mastergo-src` 那类**库外包**。

**② 金标准取材路径（优先级 1；有已验证切图包时走这条）** —— 按 `project/traceability/mounts/references/v4-rebuild-spec.md` 的「回写五步」人工/agent 执行：判同源（切图包 `组装渲染.png` ↔ 页面 `效果图.png` mean diff < 6）→ `cp` 所需图层进 `project/inputs/parsed_ui_ue/ui-v4/<域>/<屏>/assets/design/`（**字节复制**，取自 `project/inputs/mastergo-lvgl/staging` 的 1x 唯一集或切图包 `图片/z*.png` 再缩 1x）→ 生 manifest（坐标**原样保留包内 1x 值**，`file` 只指页面内路径）→ 生 UI md（**由 manifest 机读生成，禁手写**，见子命令 `uimd`）→ 生/校 UE md → **同批重生成 state-visibility.json** → 回跑门控（下一大步）。**没有切图包时的退化路径**：用 design-crop 逐件补（规则见 spec），并接受更高残差；此时必须在 `verify_note` 声明「该屏 diff 不构成独立验证」。

**③ 批量转化生产线（几十屏规模、零逐屏配置）** —— `--page` 传**作业树里的屏目录**（就地重建，源树不动）：

```bash
python3 project/traceability/mounts/scripts/rebuild-v4.py bulk-v4 --ui-root project/inputs/parsed_ui_ue \
  --page project/inputs/parsed_ui_ue/ui-v4/<域>/<屏> [--page ... ] [--no-locate] \
  --search-px 48 --step-px 4 \
  --tol-px 8 --gain-max 5.0 \
  --min-blob 60 --lum-bg 45 --json
```

七步全自动：① 剔退化 bbox（w/h ≤ 0）；② 剔**同 z 同位重复层**（bbox 完全相同，保留首个）；③ 剔**同名族同位副本**（去 `_数字` 后缀同名且 IoU ≥ 0.85，保留面积最大者）；④ **坐标自动校正**（切片模板匹配 FFT/SSD，**仅采纳 RMSE ≤ `--gain-max` 且改善 > 5 的强匹配**，低对比元素会匹配到噪声位置、必须靠这道门拦住）；⑤ **覆盖缺口自动补全**（排除真·全屏层后的连通域 → `decor_gapN`）；⑥ 名称 ASCII 安全化 + 页内唯一化；⑦ 逐元素自本屏效果图裁切（亮度→alpha，页内自包含）。已 v4 的屏自动跳过（幂等）。

两个几何口径（踩过，必须遵守）：**「全屏级元素」= 宽高均 ≥ 画布**（不是「面积 ≥ 60% 画布」，否则 1024×406 的场景底图会被误排除、gap 补全会把整块区域重画一遍）；**不透明画布底 = z 序中第一个真·全屏层**（不是「第 1 个元素」——解析器补的背景补偿层是 z1.5，「取第 1 个」会让没有任何元素是不透明的，页面无底）。
⚠ 本路径素材取自效果图，生成的 manifest 自带 `v4_note` 声明「拼装 diff 不构成独立验证」——验收时必须按 spec 的分区口径报数。

**④ 单屏配置驱动精修**（样板屏或逐屏人工裁决后）：

```bash
python3 project/traceability/mounts/scripts/rebuild-v4.py one --ui-dir project/inputs/parsed_ui_ue/ui-v4/<域> --screen <屏名> \
  --config <逐屏配置.json> --json
```

`--ui-dir` 传 **`project/inputs/parsed_ui_ue/ui-v4/<域>`**（v4_lib 的 `MG_PARSE_UI_DIR` 语义就是「域目录」，屏目录由 `--screen` 拼在其下），**不是** ui 树根——传根会报 `<屏>/manifest.json` 不存在。

配置键（源 v4_lib 口径）：`drop_z`（剔混入元素）/ `fix_z`（坐标人工校正 `{z:[dx,dy]}`）/ `add`（补漏元素）/ `rename_z` / `rename_name`（语义重命名 + 页内唯一化）。**它同时保留 base/dyn 锚点列并按 z 连续重排**——重排后必须同批重生成 `state-visibility.json`（匹配键是 z，重编号即静默失配）。

**⑤ 压平层裁切（design-crop 的严格形态）**：

```bash
python3 project/traceability/mounts/scripts/rebuild-v4.py unpremultiply --fg <压平后的裁剪图.png> --bg <同尺寸场景底图.png> \
  --out <本层墨迹.png> --json
```

已知背景 B 时反解 `a = clamp(max_c (P_c−B_c)/(255−B_c), 0, 1)`、`C = (P−(1−a)B)/a`，得**只含本层墨迹**的素材；放在任何其他背景上语义都正确（不会出矩形色块）。`--json` 里 `roundtrip_mean_err` = 量化误差，越小越好。**仅适用于线状件/环本体**；整块区域裁切（六边形面板等）可直接不透明（裁切内容即该区域的设计真值）。

**派发纪律（工具调用粒度，必读）**：按屏派发 worker 时，**必须在同一批次里把全部窗口内的屏一次性发出去**（或全部 `run_in_background` 发出后**统一等待**），**禁止逐个阻塞等待**——逐个发-等会让总耗时等于各屏之和而非最大值，且调大并发窗口数无效。编排会话先抽 1 屏做样板并验收、定 SOP 与命名规则，再批量放窗（分屏会话各管 1 域或数屏）。

**并发安全**：不同会话改不同屏目录互不冲突；**同一 Designer 工程被多会话同时写会互相覆盖**（见 verify-render 步的串行协议）。回写前先看目标 manifest 的 mtime，分钟级内的改动 = 别人正在写，**不碰别人正在改的域**。

**停步语义**：`stage-tree` `rc=0` 作业树就绪 / `rc=2` 源树不可读或 `--src-ui`/`--dst-ui` 缺失；`screens`/`bulk-v4`/`one` `rc=0` 全部目标屏完成；`rc=1` 存在失败屏（逐屏原因在 stdout，含「既无切图包可取材又无效果图可裁切」）；`rc=2` 输入不可读或参数不足（屏目录缺 manifest.json）。**不机械补 v2 manifest 的路径/重名/z 序去刷绿门控**——那只会得到「门控绿了但文档仍是错的」，正是本闭环要消灭的失效模式。

**策略：manifest-io（文档机读生成）** —— 两个能力：`<屏>.md` 由 manifest 生成（**禁止手写**），`transition-index` 由 ue md 机械重建。UI md 一旦手写就与 manifest 分叉，后续所有校验都在拿两份不同的"事实"互相对账。

**① 生成 UI md（逐屏，与 manifest 同源）**：

```bash
python3 project/traceability/mounts/scripts/docgen-manifest-io.py ui-md --page project/inputs/parsed_ui_ue/ui-v4/<域>/<屏> --json
```

产 `<屏>.md`（缺 `manifest.screen` 时回退目录名）：按 z 序分区分节，表列 = 名称 | 设计图层 | 图片 | 基线资源（`base`）| 坐标 | 尺寸 | z | 语义/动态性（`dyn`）；配色矛盾、设计稿瑕疵、浮层清单单列小节；末尾「验证记录」节从 `_verify/blocks.json` 取 `mean` 自动填写。**该节不断言 PASS**——健康检查与门控结论的唯一源是 doc-audit / doc-gate 步的报告；UI md 写「✅ / 0 热区块」即属伪造验证证据（验证独立性红线），发现旧文档里有这种写法要一并改掉。

**② 页面跳转索引（库级，机械重建）**：

```bash
python3 project/traceability/mounts/scripts/docgen-manifest-io.py transition-index --root project/inputs/parsed_ui_ue \
  --out-json project/inputs/parsed_ui_ue/transition-index.json --out-md project/inputs/parsed_ui_ue/transition-index.md \
  --date "" --json
```

从 `ue/**/*.md` 的 §六 四列表**机械重建** `transition-index.json/.md`（§1 总览 / §2 A~E 对账 / §3 逐屏索引）。代码侧 `code_mode_switch_calls` 为**基线快照，原样继承不重算**。

- **幂等**：`--date` 固定 `generated` 字段（`` 为空时会用当前日期，导致每次重跑都有差异——需要可比对时给它一个固定值）。
- **只比对不写盘**：加 `--check` → 有差异 **rc=1**，用于发现「ue md 改了但索引没同步」（可挂提交前置）。
- **续编号（首跑必需）**：代码侧 `code_mode_switch_calls` 是**基线快照、本脚本不重算**——脚本要求 `project/inputs/parsed_ui_ue/transition-index.json` 位置（或 `--inherit-from`）**已存在一份基线索引**；两处都没有 → **rc=2 停步**并提示先给出基线。故首次在某库生成索引前，先把既有 `transition-index.json` 放到该位置，或用 `--inherit-from` 指过去（`` 为空 = 用 `project/inputs/parsed_ui_ue/transition-index.json` 处的既有件）。
- **排除域**：`--exclude-domain <域>`（可重复）跳过硬编域，由 `` 逗号分隔给出。

**停步语义**：`ui-md` rc=0 写入成功 / rc=2 屏目录缺 `manifest.json`；`transition-index` rc=0 完成 / rc=1 `--check` 有差异或写入失败 / rc=2 `--root` 不可读。

> 与 v4 重建的分工：v4 负责**元素表事实**（manifest），本策略负责**由事实派生的文档**（UI md / 索引）。二者都幂等覆盖写，重跑安全；**产物已存在时不要手改**——改 manifest 后重跑本策略即可。

**post（后置门控）** —— 本步完成后确认**产出物**落盘；缺任 → 停步重做，不得自报完成：

```bash
for p in project/inputs/parsed_ui_ue/transition-index.json project/inputs/parsed_ui_ue/transition-index.md project/inputs/parsed_ui_ue/ui-v4 project/inputs/mastergo-lvgl/rebuild-report.json; do
  [ -e "$p" ] || { echo "post: 产物缺失 $p"; exit 1; }
done
echo "post: 产物就绪（4 项）"
```

**step 快照（全局回溯点）** —— post 通过后把**本步产物**单独提交并打快照 tag（幂等/非仓不停步；回溯用法见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/snapshot-git-checkpoint.py --trace-root project/traceability --stage mastergo-to-lvgl \
  --node build-doc --outputs "project/inputs/parsed_ui_ue/transition-index.json project/inputs/parsed_ui_ue/transition-index.md project/inputs/parsed_ui_ue/ui-v4 project/inputs/mastergo-lvgl/rebuild-report.json" --repo "" \
  --tag True --tag-prefix "yxspec"
```

**失败埋点（on-failure 协议）** —— 本步**任何失败先记 fault 再停步**（不记就停 = 丢现场；severity/字段纪律与可选参数见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/fault-capture.py record --trace-root project/traceability --stage mastergo-to-lvgl \
  --node build-doc --phase <gate|execute|post|dispatch|other> \
  --category <gate_missing_input|exec_error|post_missing_output|contract_mismatch|env_dep|prose_ambiguity|other> \
  --rc <失败命令退出码，机械抄> --repro "<可重放的失败命令行，机械抄>" \
  --evidence "<错误输出头几行/缺失路径，机械抄>"
```

> 本步收尾（台账/快照/埋点）按总纲「## 步协议」执行，收尾命令在同一轮响应中一并提交；未按协议收尾 = 本步未完成。
