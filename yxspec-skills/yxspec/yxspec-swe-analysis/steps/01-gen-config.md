
> **本步原则**：config 是全流程唯一参数单源（分片/文档索引/约束），spec_id 从 project/config/yxspec.json 宪法派生、禁止硬编码（禁 glob 推断）；双轨（MCU/MPU）拆分由 project/config/swe-track-map.json 驱动——母版 config 是全功能域超集，每轨子目录 config 是「域过滤 + 轨文档绑定 + 轨约束注入」的派生物，轨后缀随 config `track` 字段自动进 SWR 编号与产物文件名；blocking CLQ 未关闭不得进入解析（rc 判定，clarify 产物缺席=跳过该项）；PRD 存在性由 io.inputs 门控自代，不在此重复

## 会话台账（Step级）

**step 指标台账** —— post 通过后**必须**追加一行（append-only；停步也照记；字段纪律与可选参数见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/ledger-step.py --trace-root project/traceability --stage swe-analysis --node gen-config \
  --action "<策略标识，<capability>/<impl>>" \
  --in <输入规模> --out <产出规模> --skipped <跳过数> --retry <重试数> --error <失败数> \
  --summary "<一句话 + 关键计数>"
```

**gate（前置门控）** —— 本步开始前确认**所需输入**就绪；缺任 → 停步，不得自报完成（三源输入 + 轨映射：PRD / 协处理器↔主处理器通信协议 / C25 硬件资源分配表 / swe-track-map.json）：

```bash
SPEC_ID="$(python3 -c "import json;print(json.load(open('project/config/yxspec.json'))['spec_id'])")"
for p in "project/specs/prd/prd-${SPEC_ID}.md" \
  "project/inputs/raw/03_功能规范与通信协议/多媒体屏_协处理器与主处理器通信协议V2.0(260814)(1).md" \
  "project/inputs/parsed/03_功能规范与通信协议/多媒体屏_协处理器与主处理器通信协议V2.0(260814)(1).md" \
  "project/inputs/baselines/baselines_zonghe/C25硬件资源分配表/MCU-IO资源分配表.md" \
  "project/inputs/baselines/baselines_zonghe/C25硬件资源分配表/SOC平台逻辑IO分配表.md" \
  "project/specs/parsed_ui_ue" \
  "project/config/uiue-screen-map.json" \
  "project/config/swe-track-map.json"; do
  [ -e "$p" ] || { echo "gate: 输入缺失 $p"; exit 1; }
done
echo "gate: 输入就绪（8 项）"
```

> 可选输入（**不进硬 gate**）：产品级隐性需求 `project/inputs/baselines/<track>-implicit-prd.md`（定义与注入见策略 ④）——存在才引用，未产出降级零阻塞。

**策略 ①：from-prd（母版 config 自动生成，确定性脚本）** —— 前置 CLQ 判定 → 从 PRD 派生母版 config（全功能域超集，无 track 字段）落盘 → 顺产母版 prd_index.json → selfcheck。母版产物是确定性派生物，每次重跑覆盖再生。

PRD 存在性由本步 io.inputs 门控自代；上游 parsed/raw 至少一个非空由 io.inputs 同表核对。

```bash
python3 project/traceability/mounts/scripts/config-from-prd.py --prd project/specs/prd/prd-<spec_id>.md（spec_id 由 project/config/yxspec.json 派生） \
  --out project/inputs/extracted/swe-swr/swe-swr-config.base.yaml --prd-index-out project/inputs/extracted/swe-swr/prd_index.json \
  --clarify-root project/inputs/clarify --parsed-root project/inputs/parsed
```

- `ok=false` 且 issues 含 blocking CLQ → 按提示关闭对应 CLQ 后重跑本步（不得带病派发）
- `stats.pre_clarify_present=true` → 后续 brief/worker prompt 自动注入最高优先级约束（提示不阻断）
- selfcheck 不过（domains 空 / docs 路径不可解析）→ 修 PRD §3.2.x 功能域标题或人工精调母版后重跑

**策略 ②：split-tracks（双轨拆分，确定性脚本）** —— 母版 + 轨映射 → 每轨子目录 `<out-root>/<track>/swe-swr-config.yaml`（域过滤 + 通信协议/C25 表文档绑定 + 轨 Scope 约束注入）与 `prd_index.json`（母版字节副本）。rc≠0（轨映射非法 / 某轨过滤后域空 / 文档路径不可解析）→ 停步，按 issues 修 `project/config/swe-track-map.json`（domain_targets 域名须与 PRD §3.2.x 标题逐字一致）后重跑。

```bash
python3 project/traceability/mounts/scripts/config-split-tracks.py \
  --base-config project/inputs/extracted/swe-swr/swe-swr-config.base.yaml \
  --base-prd-index project/inputs/extracted/swe-swr/prd_index.json \
  --track-map project/config/swe-track-map.json \
  --out-root project/inputs/extracted/swe-swr
```

**策略 ③：可选注入 · UI/UE 双树 + 显示层链 + 音频清单（config-inject-ue 策略，幂等；逐轨执行；未接入项目自动降级跳过）** —— `project/inputs/parsed_ui_ue/`（UI+UE 双树）、`project/config/uiue-display.json`（V40 显示层清单单源）或屏域映射存在时，把界面/音频事实源文档挂到**每轨** config 对应域 `docs[]`（供 brief §2 带给 Worker，是 verify V36 三源挂钩与 12b~12e 规则的前置数据链）：

```bash
UIUE_TRACKS="$(python3 -c "import json;t=json.load(open('project/config/swe-track-map.json')).get('uiue_tracks');print(' '.join(t) if t else '')" 2>/dev/null || echo "")"
[ -z "$UIUE_TRACKS" ] && UIUE_TRACKS="$(python3 -c "import json;print(' '.join(json.load(open('project/config/swe-track-map.json'))['tracks']))")"
for t in $UIUE_TRACKS; do
  python3 project/traceability/mounts/scripts/config-inject-ue.py --config "project/inputs/extracted/swe-swr/$t/swe-swr-config.yaml" \
    || { echo "inject-ue 失败于轨 $t"; exit 1; }
done
```

- UI/UE 双树根自动探测：`project/specs/parsed_ui_ue` 优先，回退 `project/inputs/parsed_ui_ue`；屏域映射单源 = `project/config/uiue-screen-map.json`（键 = PRD §3.2.x 功能域名）

- `ue_injected/ui_injected/display_injected/audio_injected` 计数落 JSON stats（0 注入 = 未接入，属正常兼容路径）
- `screens_unmapped` / `display_unmapped_domains` 非空 → 告警不阻断（屏域映射键须与 PRD §3.2.x 功能域名逐字一致；项目覆盖文件 `project/config/uiue-screen-map.json`）
- `uiue-display.json` 存在但 schema 非法 / 声明文件缺失 → rc=2 停步（上游漂移必须可见，按 `display_missing_files[]` 补齐交付包或修清单后重跑）
- 注入后重跑策略 ①② 会覆盖 config（派生物）——**注入永远在 ①② 之后执行**；重跑顺序：from-prd → split-tracks → inject-ue → inject-implicit

**策略 ④：可选注入 · 产品级隐性需求（config-inject-implicit，幂等；逐轨执行；隐性需求文档未产出时自动降级跳过）** —— `project/inputs/baselines/<track>-implicit-prd.md`（MCU/MPU 轨产品级隐性软件需求。定义（暂定方案）= 正向 SW-SRS（本命令产出）与逆向软件需求 `project/design/srs-mcu/`、`project/design/srs-mpu/` 比对得出的隐性软件需求；文档模板与产品 PRD 需求保持一致；尚未产出属正常路径）存在时，把该文档挂到**本轨** config 两条注入链：constraint_files 追加（merger 写 SW-SRS §3.1「项目级约束」引用链 + validate-config 存在性校验）+ 各域 docs[] 追加（`implicit-prd/` 前缀，Worker 派生需求时对照吸收本域相关条目——已覆盖的隐性需求不得漏派、SWR 需求来源标注本文档，无关条目跳过）：

```bash
TRACKS="$(python3 -c "import json;print(' '.join(json.load(open('project/config/swe-track-map.json'))['tracks']))")"
for t in $TRACKS; do
  python3 project/traceability/mounts/scripts/config-inject-implicit.py --config "project/inputs/extracted/swe-swr/$t/swe-swr-config.yaml" \
    || { echo "inject-implicit 失败于轨 $t"; exit 1; }
done
```

- `implicit_present=false`（`skip_reason=implicit_prd_missing`）= 隐性需求文档未产出，降级跳过零阻塞——**禁止因缺失停步**（机制为文档产出后重跑本步自动生效）
- 母版 config（无 `track` 字段）不挂隐性需求——隐性需求按轨注入（`mcu-implicit-prd.md` → mcu 轨、`mpu-implicit-prd.md` → mpu 轨）
- 注入顺序约束与 inject-ue 同律：**永远在 ①② 之后执行**；与 inject-ue 相互独立、先后不拘（同写 config 时按本顺序串行执行）

**⑤ 产物消费**（本步完成后下游即有单源）：

- `project/inputs/extracted/swe-swr/swe-swr-config.base.yaml`——母版（全功能域超集），仅 gen-config 步消费，人工精调分片在此改（改完重跑 ② 即可再分发到轨）
- `project/inputs/extracted/swe-swr/<track>/swe-swr-config.yaml`——轨 config（分片/文档索引/约束的唯一载体，下游 parse-prd~cr-finalize 全部只读本轨 config）；`track` 字段使 swr_io.load_config 给 spec_id 追加 `-<track>` 后缀，SWR 编号与产物文件名（sw-srs-<裸 spec_id>-<track>.md 等）随之分轨
- `project/inputs/extracted/swe-swr/prd_index.json` + `<track>/prd_index.json`——PRD 解析单份副本（parse-prd 步新鲜度命中即跳过；brief/merge/verify 直接消费本轨副本）
- 幂等：PRD 未变时重跑本步产物字节相同；CLQ 索引缺席 = 无澄清记录，该项跳过

**维护模式 · 深度校验既有 config**（旧 `validate-config` 子命令；非流程内动作，人工按需调用，不立步；双轨项目对每轨 config 各跑一次）：

```bash
python3 project/traceability/mounts/scripts/config-from-prd.py --mode validate-config --config <轨 config 路径> \
  --prd-index <同轨 prd_index.json> --check-prd
```

校验项：constraint_files 存在 / docs 路径可解析 / protocol_anchors 引用已在 domains 声明 / prd_file 派生存在 /（`--check-prd`）每域 prd_ids 在 prd_index 中可寻。输出 errors[] / warnings[] / summary 与 **hardcoded_assumptions**（流水线未配置化清单）——接入新项目先读该清单，判断该改代码还是改 config。

**字段说明参考**：`project/traceability/mounts/references/config.example.yaml`——只在人工精调 config 字段时读；派生产物仍以本策略输出为准。轨映射字段说明见 `project/config/swe-track-map.json` 内嵌 description 与 config-split-tracks.py 模块头。

**post（后置门控）** —— 本步完成后确认**产出物**落盘；缺任 → 停步重做，不得自报完成：

```bash
TRACKS="$(python3 -c "import json;print(' '.join(json.load(open('project/config/swe-track-map.json'))['tracks']))")"
for p in project/inputs/extracted/swe-swr/swe-swr-config.base.yaml project/inputs/extracted/swe-swr/prd_index.json; do
  [ -e "$p" ] || { echo "post: 产物缺失 $p"; exit 1; }
done
for t in $TRACKS; do
  for p in "project/inputs/extracted/swe-swr/$t/swe-swr-config.yaml" "project/inputs/extracted/swe-swr/$t/prd_index.json"; do
    [ -e "$p" ] || { echo "post: 产物缺失 $p"; exit 1; }
  done
done
echo "post: 产物就绪（母版 2 项 + 每轨 2 项）"
```

**step 快照（全局回溯点）** —— post 通过后把**本步产物**单独提交并打快照 tag（幂等/非仓不停步；回溯用法见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/snapshot-git-checkpoint.py --trace-root project/traceability --stage swe-analysis \
  --node gen-config --outputs "project/inputs/extracted/swe-swr" --repo "" \
  --tag true --tag-prefix "yxspec"
```

**失败埋点（on-failure 协议）** —— 本步**任何失败先记 fault 再停步**（不记就停 = 丢现场；severity/字段纪律与可选参数见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/fault-capture.py record --trace-root project/traceability --stage swe-analysis \
  --node gen-config --phase <gate|execute|post|dispatch|other> \
  --category <gate_missing_input|exec_error|post_missing_output|contract_mismatch|env_dep|prose_ambiguity|other> \
  --rc <失败命令退出码，机械抄> --repro "<可重放的失败命令行，机械抄>" \
  --evidence "<错误输出头几行/缺失路径，机械抄>"
```

> 本步收尾（台账/快照/埋点）按总纲「## 步协议」执行，收尾命令在同一轮响应中一并提交；未按协议收尾 = 本步未完成。
