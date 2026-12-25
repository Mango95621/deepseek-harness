> 归属：swe-coding-verify-pc 命令级共享规则（run/fix-loop 两步共用）；随 stage assets/rules 走。

# PC 崩溃 / 链接失败根因分类（run 阶段下沉）

> 下表函数名/路径为**模式示例**，按实际崩溃帧符号/路径匹配，禁止硬编码单个符号。

## gdb 崩溃堆栈提取
进程以 SIGSEGV/SIGABRT 退出时：
```bash
cd {effective_path}/_build
gdb -batch -ex "bt" --args ./"$PC_EXE" 2>&1 | tee project/tasks/coding-verify-pc/crash.log   # PC_EXE = params.yaml 的 pc_sim.exe_name
```
gdb 不可用或非可调试目标 → 跳过（不重跑、不阻塞）。从 `#N ... at file:line` 行定位崩溃源码位置。

## Crash 根因分类

**豁免前置（防误豁免）**：崩溃帧落在 `common/storage/pp/` 或 `al/`/`osdrv/` 等豁免层时，**不可直接判
out_of_pc_scope**——须上溯 gdb bt 到首个业务层帧（`app/features/common`），核验调用点实参合法（rec_size 未越界、
id 未超范围）；仅当实参合法且根因确为 PC 无 NV seed/硬件时才豁免，报告附 bt 帧号证据。

| 崩溃帧层 | 函数名模式（示例） | 分类 | 动作 |
|----------|------------------|------|------|
| `common/storage/pp/` | `pp_drv_*` | NV_UNINIT（须过豁免前置） | out_of_pc_scope |
| `al/c/` / `osdrv/` | `ia_*` / HAL 函数 | HAL_STUB（须过豁免前置） | out_of_pc_scope |
| `common/` / `features/` / `app/` | 业务逻辑函数 | LOGIC_ERROR | 进 fix loop |
| `common/utils/` | `utils_mem_*` → NULL | OOM | 检查分配大小 / rec_size 溢出 |
| 任何层 | `memset`/`memcpy` 大 size | BUF_OVERFLOW | 检查 size 参数来源 |
| 返回地址 = 0 | 任何 | STACK_CORRUPTION | 上溯调用链找溢出点 |

## 链接失败分类（编译通过但链接失败：make_error 含 `ld.lld` 但 errors[] 空）

从 full_output_tail 提取 `duplicate symbol: <NAME>` / `undefined symbol: <NAME>`：

| 模式 | 判定 | 动作 |
|------|------|------|
| duplicate：同一模块 2 个 .c 都有定义 | ARM CC 弱符号合并 vs GCC ODR → 查 ARM build 配置确认 canonical | 移除冗余定义 |
| duplicate：头文件 inline 但 GCC 未内联 | 加 `static` 或 `__attribute__((unused))` | 修声明 |
| undefined：仅 extern 声明无实现 | ARM 下可能由芯片库提供 | public API → 实现；HAL → out_of_pc_scope |
| undefined：模块间依赖但 Makefile 缺 .o | 补 Makefile 链接 | fix Makefile |

## ARM 残留清理（首次切 PC 编译）
编译输出含 `unknown file type` → `swe-coding-do` 的 ARM `.o` 残留，执行 `make clean` 后重编。
**仅首次切 PC 编译触发**；fix loop 重编为 PC 增量编译，不再 clean。
