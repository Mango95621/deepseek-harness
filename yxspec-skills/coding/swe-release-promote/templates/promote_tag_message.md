Promote {{FROM_VER}} → {{TO_VER}}

阶段：{{FROM_STAGE}} → {{TO_STAGE}}
日期：{{RELEASE_DATE}}
分支：{{GIT_BRANCH}}
作者：{{GIT_USER}}

门控状态：
  UT: {{UT_VERDICT}}
  IT: {{IT_VERDICT}}
  Static: {{STATIC_VERDICT}}
  Open Critical Defect: {{CRITICAL_DEFECT_COUNT}}
  确认方式：{{CONFIRM_TYPE}}  (auto / human)

变更范围：自上一 tag {{LAST_TAG}} 以来 {{COMMIT_COUNT}} 条提交。

BSP：{{CHIP_VERSION}}  (bsp tag: {{BSP_TAG}})
固件：{{FIRMWARE_VERSION}}

CHANGELOG: 详见 changelog.md [{{TO_VER}}]
