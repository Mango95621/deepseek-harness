Release {{APP_VERSION}}

阶段：{{STAGE}}（seq {{SEQ}}）
日期：{{RELEASE_DATE}}
分支：{{GIT_BRANCH}}
作者：{{GIT_USER}}

变更摘要：
- 新增 {{ADDED_COUNT}} 条
- 修复 {{FIXED_COUNT}} 条
- 变更 {{CHANGED_COUNT}} 条
- 删除 {{REMOVED_COUNT}} 条

需求覆盖：
- 软件需求 SWR：实现 {{SWR_IMPLEMENTED}}/{{SWR_TOTAL}}，PASS {{SWR_PASS}}，FAIL {{SWR_FAIL}}
- 系统需求 SYS-REQ：覆盖 {{SYS_COVERED}}/{{SYS_TOTAL}}
- 产品需求 PRD-REQ：覆盖 {{PRD_COVERED}}/{{PRD_TOTAL}}

验证状态：UT={{UT_VERDICT}} / IT={{IT_VERDICT}} / Static={{STATIC_VERDICT}}

BSP：{{CHIP_VERSION}}  (bsp tag: {{BSP_TAG}})
固件：{{FIRMWARE_VERSION}}

CHANGELOG: 详见 changelog.md [{{APP_VERSION}}]
