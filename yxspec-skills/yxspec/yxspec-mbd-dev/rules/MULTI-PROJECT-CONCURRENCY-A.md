# 多工程实例并发（A 档约定）

**适用场景**：多个 `.slx` 模型对（工程实例）**并发优化**。A 档 =「文件操作并发 + MATLAB 验证串行」。
**不适用**：同一工程内多模型对（需要 B3 排队器/改造，见文末）。

**一句话约定**：一工程（模型）= 一独立工作台目录 = 一独立 Claude Code 会话（独立 cwd）。
变换阶段并发跑，验证阶段串行跑（互斥锁强制）；每工作台逐单元执行（`--only=<key>`，累进产物链），
已取消人工门控（无 approved/confirmed/进度文件）。

> **术语基准**：下文 `<框架位>`＝工作台内由 `yxspec_swe_init_workspace` 实体化的 `.claude` 宿主目录
> （技能源＝`<本包>/scripts/stages/slx-layout-optimizer/`，随 yxspec-mbd-dev 包分发）。

**执行实证结论（血检 4 模型并行，本表为准）**：junction 共享 `<框架位>` **不可用于含 MATLAB 的流程**
（MATLAB `mfilename('fullpath')` 规范化 junction → `verify_layout.m` 上溯 4 级工程根推导到宿主目录，
`verify_config` 找不到——已由 proj_smoke.m 侦测，方案回退实体副本）。**当前推荐：每工作台实体 skill 副本**。

## 1. 并发边界

| 阶段 | 可并发（纯文件操作，无 MATLAB 依赖） | 必须串行（同一 MATLAB 引擎的物理约束） |
|---|---|---|
| 阶段 0 | 机械扫描 ✓；001:9 宿主性核验须 MATLAB → 每工作台一次（锁内），结论写回 LAYOUT_UNITS 标注 | — |
| 阶段 1 | 变换+站内自检+重打包 ✓（`yxspec_swe_slx_layout` 纯宿主工具；`temp/_work_layout_<pid>/` 按 pid 免冲突） | — |
| 阶段 2 | 端口收敛的布局变换重跑部分 ✓ | **`verify_layout.m`（整包验证）** |
| 阶段 3 | — | **`audit_model.m`（交付闸门，内部 `bdclose all` 清场）** |

原因：`bdclose all` 清场、模型名会话内唯一、工作区变量共享、`tools/ports.json` 竞争写——**单引擎上并行即伪并发**。

## 2. 工作台结构与初始化（一键脚本）

每模型独立根目录＝工作台 `<模型文件同级>/<模型名>_layout_optimizer/`（与模型文件同级、目录名=`<模型名>_layout_optimizer`）：

```
<PRJ>/
├── <框架位>\   # 实体 skill 副本（含 agents/skills；勿用 junction——见上）——yxspec_swe_init_workspace 自动复制
├── tools\     # bcm_layout.py / verify_config.m / ports.json / probe_001_9.m / proj_smoke.m（gen 生成）
├── temp\      # 解包工作目录、单一当前产物 <模型>_cur.slx（逐单元覆盖，起替代 step_NN 链）、<模型>_baseline.slx（仿真基线）
└── <模型>.slx # 源模型副本（根目录原作不动）
```

**初始化（推荐一条命令，等价手工 5 步）**：
```
yxspec_swe_init_workspace { model: '<模型名>', srcDir: '<模型文件所在目录>' }
```
（内部：mkdir tools/temp → 实体复制 <框架位> → 复制模型 + temp/<模型>_baseline.slx → `yxspec_swe_gen_layout_units` → 引擎版本防呆 → 打印后续剧本）
- `junction: true` 仅限无 MATLAB 环节试验（血检已证 MATLAB 侧不可靠）。
- `yxspec_swe_gen_layout_units` 产出四件：`bcm_layout.py`（LAYOUT_UNITS 骨架 + 9 全局齐备）、`verify_config.m`
  （**必须为 `function cfg = verify_config()`**——脚本不可！）、`probe_001_9.m`（001:9 核验器）、`proj_smoke.m`（junction 语义冒烟）。

## 3. 工作台执行剧本（血检固化，每工作台按序执行）

1. **冒烟**：`run_matlab_file(tools/proj_smoke.m)` → `[SMOKE] OK`（实体副本恒 OK；FAIL=junction 被规范化→回退实体副本）。
2. **001:9 核验（锁内）**：`yxspec_swe_verify_lock { command: 'acquire' }` → `probe_001_9.m` → `yxspec_swe_verify_lock { command: 'release' }`；
   判定口径 = **`SFBlockType ∈ {Chart, SF}` → 包装画布（数据层，取消执行）**（与 verify_layout.m isSFCanvas 同口径，
   与 inner 块数无关——find_system 对部分版本宿主可枚举）；结论写回 `bcm_layout.py` 的 LAYOUT_UNITS 说明。
   ⚠️ **标注后不要再跑 `gen --force`**（R9：覆盖人工标注）。
3. **逐单元**：按 SKILL-LAY-001/002 填布局数据（`CANVAS_LAYOUTS` 位置/线、`CHARTS` 的 `(xmlname, states, trans, junctions, maxid)` 五元组——缺一打不散 5 元解包）→
   ```
   yxspec_swe_slx_layout { src: '<src>', dst: '<dst>', config: 'tools/bcm_layout.py', only: '<key>', ports: 'tools/ports.json' }
   ```
   - 产物：单一当前产物——每单元 src=`temp/<模型>_cur.slx` → dst=`temp/<模型>_cur_new.slx`，成功+SHA256 自检后 mv 覆盖（首单元 src=基线）；全部完成后 cur → 工程根 `<模型>_layout.slx`（精简：门控取消后不再保留 step_NN 历史链）。
   - **生效自检（防"空转 PASS"）**：SHA256(src)≠SHA256(dst)；stdout 须 `[LAYOUT] VERIFY PASS`；exit 2=校验失败→修数据表重跑；未知 key exit 1。
   - 顺序约定：节点内**状态图优先、接口画布在后**；包装画布单元跳过。
4. **整包验证（锁内）**：`verify_layout.m` → 加载 ✓ / ports.json 实测 / 斜线·重叠·间距<40·穿块·直连锯齿 / **仿真 maxdiff=0** / 状态文本。
   第 2 轮 `--ports=tools/ports.json` 重跑收敛；收敛判据：新模型五计数=0 且 maxdiff=0、不新增违规；轮数 ≤5。
5. **交付闸门（锁内）**：`audit_model('<ws>\<模型>_layout.slx', '<ws>\temp\<模型>_baseline.slx')` → `r.pass==true` 才交付。
6. **报告**：agent §5 分层执行报告（Simulink 层以 MATLAB 实测为准；Stateflow 层以 verify_charts 为准）。

## 4. 验证互斥（`yxspec_swe_verify_lock`）

锁默认 `~/<框架位>/tmp/slx_verify.lock`（全机唯一，对应全机单 MATLAB 引擎）；15 分钟陈旧锁自动接管。
**每次** MATLAB 调用（verify / audit / probe / 含 load_system·sim·bdclose 的 evaluate）：
```
yxspec_swe_verify_lock { command: 'acquire' }    # 阻塞直到获锁
... 调用 ...
yxspec_swe_verify_lock { command: 'release', token: '<acquire 回显>' }    # 异常路径也先 release 再报告
```
`status` 子命令（0=空闲/3=被持有）供排查。注意：门控取消后无机器层拦跨工程并发——**互斥完全由锁承担，缺锁=互相踩踏**。

## 5. 雷区与对策（血检实测）

| # | 雷区 | 症状 | 对策 |
|---|---|---|---|
| R1 | junction `<框架位>` 被 MATLAB 规范化 | proj_smoke FAIL；verify 报 `verify_config 未定义` | 实体副本（init 脚本默认）；smoke 打前哨 |
| R2 | `cmd mklink /J` 在 Git Bash 静默失败 | 无 <框架位>（MSYS 把 `/J` 转路径） | PowerShell `New-Item -ItemType Junction` 或 init 脚本 |
| R3 | PowerShell `Copy-Item` 两类陷阱（实际事故：5 处 `<框架位>/<框架位>` 嵌套三层） | ①目标为 junction 时 `-Recurse` 把内容**写穿进宿主编目录**；②目标目录已存在→嵌套复制（`...\skill\skill`） | `robocopy src dst /MIR`（只同步目标子目录）；`yxspec_swe_init_workspace` 使用 `copytree(dirses_exist_ok)` + 先删 junction；用前 `Test-Path + Get-Item LinkType` 核对；残留嵌套删除后再核对顶层完整性 |
| R4 | 引擎修复未同步各工作台副本 | 旧 bug 复现（如 card_pitch `c{1}` 花括号索引 char） | 主副本改后 `robocopy <主><框架位>\skills\slx-layout-optimizer <站>\...\ /MIR`；init 脚本有版本防呆 |
| R5 | `verify_config.m` 生成成脚本 | `不支持将脚本 verify_config 作为函数执行` | 生成 `function cfg = verify_config() ... end` |
| R6 | 波形表达式 `(ts>=0.5 & ts<8.0)` | MATLAB 比较运算返回 **logical**，double 端口拒收 | 表达式显式 `double(...)`（logical/uint8 端口再按类型包裹） |
| R7 | 骨架空配置先跑变换 | `[LAYOUT] VERIFY FAIL`(exit 2)（源模型既有违规全被报出）——这是**正常现象**，违规清单即优化工作项 | 先填布局数据再逐单元跑；勿把 FAIL 误当引擎故障 |
| R8 | `gen --force` 覆盖 LAYOUT_UNITS 人工 001:9 标注 | 标注消失 | 标注后禁 gen（见剧本第 2 步） |
| R9 | `mklink /J` 需要父目录存在/伪命令 | — | init 脚本封装 |
| R10 | `only` 未知 key | exit 1 | key 以 LAYOUT_UNITS 为准（`yxspec_swe_slx_layout` 会列出可用单元） |
| R11 | 线穿块检查的 lrmap/posmap 直接索引 | 键缺失报 `isKey` 类错误 | 主函数已用同源 blks 构建 map（勿改调用约定） |
| R12 | 包装画布同名端口卡覆盖 ports.json 同名键 | 根层卡被包装卡（20x18, off=9）覆盖 → 根偏移错位 → 2px/4px 微台阶 | 数据表 `PORT_OFFSET_OVERRIDES` 显式指定；**已引擎修复**：无 PortCounts 块先按 (名,宽,高) 尺寸消歧、带 PortCounts 块 (名,in,out) 优先（LiEffCtrl 归因，`yxspec_swe_slx_layout` 已含） |
| R13 | 仿真阶段 Stateflow 构建断言 `object[id]!=nullptr` | maxdiff 无法获得；**未修改基线同样崩=环境级**，非几何错误 | 清理 slprj/换会话重验后排除（BCM_LightCtrl 实测）；不得以此标记模型不收敛 |
| R14 | `load_system` 断言崩溃（LiEffCtrl chart89 实测）——**真相（探针 A/B/D 隔离实证）：junction SSID 与 chart 文件根 id 冲突**（69/89 撞 chart_69/chart_89 → loadhierarchy 断言）；短段 2 结点链为次要嫌疑，被探针排除 | 图表变换后模型不可载 | **SSID 池必须避开 machine 级 + 全部 chart 根 id 空间**（安全池探针验证后应用）；长跨链先局部探针；skilling 铁律见 SKILL-LAY-002 §3 |
| R15 | MATLAB Function 宿主（SFBlockType='MATLAB Function'） | probe 机械判据 {Chart,SF} 未覆盖 → 误判真实画布 | 按规则语义判数据层（Inport→sf_sfun→Demux/Terminator 仿真壳），差异记入数据表注释（LiEffCtrl 59-62 实测；probe 已记录扩展口径建议） |
| R16 | verify_charts 机器级 SSID 收集漏 chart 根 id | SSID 复核不全（本轮已绕过） | **已修复**：机器级 SSID 池并入 workdir 全部 chart_*.xml 根 id（`yxspec_swe_slx_layout` 已含，LiEffCtrl 归因） |
| R17 | `yxspec_swe_slx_layout` 校验失败（exit 2）时**跳过解包目录清理** | `temp/_work_layout_<pid>/` 逐失败轮堆积（单工程 40+ 个） | 维护层待办：清理放入 try/finally；临时清理 = `rm -rf temp/_work_layout_* temp/unz temp/inspect_src`（解包物可再生，纯过程垃圾） |
| R18 | **Stateflow 宿主图标端口由引擎按 ~35px 栅格强制重排**；宿主下排形态下 L2 让位线加载时亦被重排 | 跨模块连线端口行无法对齐 → 错位直连结构上不可消除（LiEffCtrl 5ms 构造性评估实证） | 行对齐设计前先以 ports.json（transform 后 verify 实测）核对宿主真实端口行；整画布重构前先做可行性评估（构造性论证），不可达即如实终止——防半程改动破坏已达标指标 |

## 6. 并行子代理提示词模板（4 模型并行即用，cwd 各自工作台）

```
你是 slx-layout-optimizer agent。工作台根（＝工程根）：<工程根>/<模型名>_layout_optimizer（只许操作本工作台，路径用绝对路径）。
- 源模型 <M>.slx；基线 temp\<M>_baseline.slx 已就位；tools/ 四件已由 yxspec_swe_gen_layout_units 生成
- 门控已取消：逐单元 --only 直接执行；单一当前产物 temp/<模型>_cur.slx（每单元 SHA256 自检后覆盖）
- 执行：按本文档 §3 剧本（冒烟→001:9核验(锁)→逐单元+SHA256自检→verify(锁)→收敛→audit(锁)→§5报告）
- 收敛判据：新模型 斜线/重叠/间距<40/穿块/直连锯齿=0 且 maxdiff=0；轮数≤5 超限如实报告
- MATLAB 互斥：每次 MATLAB 调用前 yxspec_swe_verify_lock { command: 'acquire' }、后 yxspec_swe_verify_lock { command: 'release' }（异常也先 release）；锁阻塞等待（15min 陈旧接管）
- 红线：MATLAB MCP 不可用立即停并如实报告；严禁以布局工具站内校验冒充 MATLAB 实测
- 交付回复须含：单元数/产物链/ports.json 块数/verify 新旧计数+maxdiff/audit r.pass/遗留问题
```

## 7. 升级路径（验证成瓶颈时）

- **B3 排队器**：`verify_runner.m` 读 `temp/verify_queue.json` 串行执行 + `verify_layout.m` 参数化 cfgFile——仍 1 许可证。
- **B1 多 MCP 实例**：每实例 1 套 Simulink 许可证，验证真并行，零脚本改动。
- B2（放宽 `matlab -batch`）：门控取消后无"绕过门控"问题，仍有冷启动/许可/退出码代价，B1 降级备选。

## 资产文件索引

- `yxspec_swe_init_workspace` — 工作台一键初始化（含执行剧本打印）
- `yxspec_swe_gen_layout_units` — tools/ 四件骨架生成器（LAYOUT_UNITS / verify_config 函数 / probe / smoke）
- `yxspec_swe_verify_lock` — 跨工程 MATLAB 验证互斥锁
- `verify_layout.m` — 引擎（含 修复：8 局部函数补齐、4 处解析错误、基线子目录归一化、card_pitch 索引修复）
- 规则正文 `SKILL-LAY-001/002`（本目录）；模板工程 `assets/BodyCtrl.slx`（`<本包>/scripts/stages/slx-layout-optimizer/assets/`）
