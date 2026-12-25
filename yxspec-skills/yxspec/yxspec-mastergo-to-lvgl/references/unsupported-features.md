# Unsupported Features

Use this file when the user asks for behavior not covered by the current MCP tools.

## Currently Unsupported By MCP

- MCP animation playback preview
- Legacy `animations[]` property-tween model — use `timelineAnimations` only
- Custom code editing
- Resource import, deletion, rename, or generation
- Project settings changes outside supported i18n language/default-language operations
- LVGL version changes
- Build, compile, or simulator control

## Response Pattern

Be explicit and brief. Do not invent workarounds.

```text
当前 MCP 还不支持这个功能，无法安全写入对应项目数据。
```

If part of the request is supported, complete the supported part and clearly state what was not changed.
