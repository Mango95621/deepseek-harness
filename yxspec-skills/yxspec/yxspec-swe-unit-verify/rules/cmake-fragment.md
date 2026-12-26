# cmake-fragment —— Worker CMake 片段注册模板（旧单体 swe-unit-verify.md「CMake 注册模板」逐字迁移）

> 权威单源：Worker Phase 5 片段与本步 ④ 合并校验共用本模板；brief §4 只留指针不留副本。

Worker 生成的 CMakeLists 追加片段必须遵循以下模板：

```cmake
# ── {module_name} 单元测试 ({module_id}) ────────────────────
generate_mocks(
    HEADERS
        {需要 Mock 的头文件列表，每行一个，含完整 ${APP_SRC_DIR}/... 路径}
    CONFIG ${MOCK_CONFIG}
    OUTPUT_DIR ${MOCK_OUTPUT_DIR}
    OUTPUT_SOURCES {MODULE_UPPER}_MOCK_SOURCES
)

add_executable(test_{module_name}
    {test_source_files}
    # 单文件模式：test_{module_name}.c
    # 拆分模式：test_{module_name}_api.c / _lifecycle.c / _callback.c / _state.c / _dependency.c / _support.c（按适用项）
    # 被测源码
    {被测 .c 文件列表，含完整 ${APP_SRC_DIR}/... 路径}
    # 平台无关 utils
    ${APP_SRC_UTILS}
    # Stub
    support/stub_debug.c
    support/stub_fw.c
    # Mock
    ${MODULE_UPPER}_MOCK_SOURCES
)
target_include_directories(test_{module_name} PRIVATE
    ${MOCK_OUTPUT_DIR}/_preproc
    ${MOCK_OUTPUT_DIR}
    ${APP_SRC_INCLUDES}
)
target_compile_definitions(test_{module_name} PRIVATE ${APP_SRC_DEFINITIONS})
target_link_libraries(test_{module_name} unity cmock_lib)
# 若被测 .c 用了 timer_install/remove，需要加以下行：
set_source_files_properties(
    {被测 .c 路径}
    PROPERTIES COMPILE_FLAGS
    "-include ${CMAKE_CURRENT_SOURCE_DIR}/support/undef_timer_debug.h"
)
add_test(NAME unit_{module_name} COMMAND test_{module_name})
```

合并校验要点（本步 ④ / `yxspec_collect_check` 消费）：
- `generate_mocks(HEADERS ...)` 必须覆盖 brief §2 mock_headers 全部头文件；
- `add_executable(test_{module_name} ...)` 的被测源码列表必须覆盖 brief §1 全部非 excluded source_files_impl；
- `target_link_libraries(... unity cmock_lib)` 与 `add_test(NAME unit_{module_name} ...)` 必须存在；
- 一个模块一个 executable——拆分模式只追加 test_source_files，不新增 add_executable。
