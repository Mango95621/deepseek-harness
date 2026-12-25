# 新项目机制探测清单（probe-playbook）

Phase 0 逐项执行，每项产出"结论 + 证据（文件:行号）"。十项全部覆盖或显式 N/A（第 10 项为 Phase 1C 输入）。**这是后续建 skill 与写架构约束的唯一事实来源。**

## 1. 进程与入口清单

**目的**：找出所有独立可执行单元（进程候选）。

```bash
# CMake 项目
grep -rn "add_executable" --include="CMakeLists.txt" | head -30
# Make 项目：找 executable 声明与 main
grep -rn "MODULE_TYPE.*executable\|_PROGRAM\b\|:.*\$\(BIN" --include="Makefile" --include="*.mk" | head -20
find . -name "*main*.c" -not -path "*/build/*" | head -30
```

**判读**：`main()` 数量 = 进程候选数；目录组织（`process/`、`app/`、`bin/`）决定扫描脚本遍历哪里。
**实测**：`trunk/{bsl,bml,app}/process/` + `custom/app/process/` 共 29 目录，每目录一个 `*_main.c`。

## 2. 模块注册机制（最关键，决定一切形态）

**目的**：确定"模块如何进入生命周期"——进程边界的权威源。

```bash
grep -rn "__attribute__((constructor))\|MODULE_CREATE\|REG_.*MODULE\|module_init(" --include="*.h" | grep -v build | head -20
grep -rn "MODULE_REGISTRATION\|register_module\|module_desc" --include="*.c" | head -20
```

**三种形态与后续适配**：

| 形态 | 识别特征 | 进程边界权威源 | 通用 实证 |
|------|---------|--------------|---------|
| A 自注册+order 表 | constructor 宏 + 进程 main 有顺序表 | main 里的 `g_module_order`/`s_order_ids[]` + 链接 `--whole-archive` 段 | `MODULE_CREATE`+`MODULE_AUTO_REGISTER`（chips/include/base_module_if.h） |
| B 显式注册表 | 无 constructor；中央 `xxx_load_modules()` 逐个注册 | 注册函数体内的调用序列（序号即装配顺序） | 示例：`fw_main.c::load_func_modules()` + `MODULE_REGISTER` |
| C 无框架 | 裸 main 直调 init | 退化为目录/静态库边界（Makefile 链接清单） | — |

## 3. 模块 ID 与命名体系

**目的**：模块全局唯一标识、ID 分段规律、命名宏。

```bash
grep -rn "#define MODULE_ID\|MODULE_ID_\|0x[0-9A-Fa-f]\{4\}" --include="*mid_def*.h" --include="*module_id*.h" | head -20
find . -name "*mid_def*" -o -name "*module_id*" | grep -v build
```

**产出**：ID 头文件位置清单 + 分段规则表（哪层用哪个段）+ 废弃 ID 惯例。
**实测**：custom 0x1000~0x1FFF / trunk app 0x20xx / bml 0x30xx / bsl 0x40xx~0x42xx；废弃 ID 注释"已废弃不复用"。

## 4. 进程边界三源交叉

**目的**：确认边界判定的完整证据链（缺一则扫描脚本会漏）。

- 源1（形态 A/B）：order 表 / 注册序列 —— 第 2 项已得
- 源2：链接边界：`grep -rn "whole-archive" --include="Makefile" | head`（A 形态关键：漏 whole-archive = 模块静默不注册）
- 源3：特性开关：`grep -rn "_EXE_\|FEATURE_" --include="*feature_config*" --include="Kconfig*" --include="*.mk" | head -20`，确认开关文件与覆盖优先级（`?=` vs `=` / Kconfig default）

**实测**：trunk `feature_config.mk` 全量 `?= on`，产品在 `custom/<PRODUCT>/app/app_feature_config.mk` 用 `=` 覆盖；trunk/custom 同名进程（diag）互斥。

## 5. 工具库（内存/字符串/链表，架构约束"工具替代标准库"条款的素材）

```bash
grep -rln "memcpy_s\|_s(" --include="*.h" <OS抽象层或common目录> | head
# 找自研封装家族命名规律
grep -rhoE "[a-z]+_(malloc|free|memcpy|memset|strcpy|snprintf)[a-z_]*\(" --include="*.h" . | sort -u | head -20
```

**产出**：强制替代表（标准库原型 → 项目封装名 → 头文件）+ 例外白名单（封装自身实现/平台薄封装）。
**实测**：osia `memset/memcpy_s/malloc/free`（sys.h）、`strtool.h` 全家族、`list/rbuf/stream`、超时强制 `sys_get_uptime_sec()`。

## 6. 日志宏族

```bash
grep -rn "#define.*LOG[DIWE]\b" --include="*.h" | grep -v build | head -10
```

**产出**：宏定义位置、级别族、是否自动带 FILE/LINE、是否可编译裁剪、有无 `_HEX/_MEM` 变体、内容语言规范（问团队/看存量日志）。
**实测**：`chips/include/debug.h`，LOG_DEBUG/I/W/E + `_HEX/_MEM`，自动 FILE/LINE，编译裁剪；团队规则"日志内容一律英文"。

## 7. IPC / 消息通信

```bash
grep -rln "topic\|publish\|subscribe" --include="*.h" | grep -v build | head -10
find . -name "*topic_def*" -o -name "*msg_def*" | grep -v build | head
```

**产出**：发布/订阅 API 名、topic 定义文件约定、命名规范、负载结构体位置、跨层防冲突惯例。
**实测**：liteipc `ipc_clt_publish/subscribe/reg_module`；`*_topic_def.h` 集中定义；`/模块/类别/动作` 命名；BSL/APP 层前缀防冲。

## 8. 共享属性 / 持久化参数

```bash
find . -name "*.csv" -path "*cfg*" -o -name "*pp_def*" -o -name "*param*" | grep -v build | head
grep -rn "MK_PP_ID\|PP_ID\|spp_set\|param_read" --include="*.h" | head -10
```

**产出**：参数权威源（CSV/枚举/分区表）、注册流程（几处修改）、读写 API 家族、ID 编码规则（若有位域）。
**实测**：SPP 共享属性池，`sppcsv/<产品>.csv` 权威 → 生成二进制 → `spp_get_u8/u16/u32/u64/bool/bin` + `spp_set_*` + `spp_set_handler`；模块交付 `spp_usage.txt`。对照：PP 参数 `MK_PP_ID(area,class,id)` 16-bit 位域。

## 9. 构建与裁剪体系

```bash
ls <build入口>（build.sh / Makefile / CMakeLists.txt / Kconfig）
grep -rn "on/off/trim\|三态" --include="*.mk" --include="*.md" | head -5
```

**产出**：构建入口与分层编译方式、三态（或二态）开关语义、产品覆盖机制、质量门（零告警？）、平台/产品配置文件位置。
**实测**：`build/build.sh` + 三态 on/off/trim（off=不编译/trim=dummy 占位）；产品覆盖用 `=`；完成标准 error+warning 双零；`PLATFORM_NAME` 每次调试前必读。

---

## 10. 架构文档类型与证据源（Phase 1C 输入，代码反推架构文档用）

**目的**：判定 code-to-arch 实例采用哪种文档形态（doc-type），并登记正向架构文档有无（决定 as-built 文档的互引关系与 RTM 三态）。

```bash
find <项目根> -path "*baselines*" \( -iname "*SW-ARCH*" -o -iname "*架构*" \) -name "*.md" 2>/dev/null | head
ls <doc|docs|设计文档目录> 2>/dev/null | head
find <项目根>/specs -iname "*sw-arch*" 2>/dev/null | head
```

**三源判定（优先级从高到低）**：

| 源 | 判定 |
|----|------|
| 存量基线架构文档 | 命中 → 以其章节体系选型（缺则按其新建 doc-type 目录）；记录路径与章节表 |
| 用户指定 | 用户明确给出目标格式 → 按指定 |
| 缺省 | 均无 → `aspice-swe2`（团队缺省 doc-type），画像中注明缺省依据 |

**产出**：`doc_type` 结论 + 依据 + `rtm_mode`（SRS 已存在→srs-backlink / 仅 PRD→prd-domain / 皆无→capability-matrix）+ 正向 sw-arch 文档路径（如有）。写入机制画像表新增行"10 架构文档类型"。

---

## 产出格式：机制画像表

```markdown
# <项目名> 机制画像（探测时间 / 代码版本）
| # | 机制项 | 结论 | 证据 |
|---|--------|------|------|
| 1 | 进程清单 | N 个，目录… | … |
| 2 | 注册机制 | 形态 A/B/C | … |
| … | … | … | … |
| 特记 | 分层结构 / 进程间通信 / 敏感信息约定 | … | … |
```
