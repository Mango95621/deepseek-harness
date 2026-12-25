# 时间戳约定（worker 共享段）

所有 worker 内部生成时间戳必须使用以下命令，确保全项目格式统一：

```bash
python3 -c "from datetime import datetime; print(datetime.now().strftime('%Y-%m-%d %H:%M:%S'))"
```

输出格式：`YYYY-MM-DD HH:MM:SS`（24 小时制，本地时间）

## 用例

- coding-worker §5-1 写 `coding_done_at`
- verify-plan-worker §5 写 `generated_at`
- protocol-handshake-worker §8 写 `produced_at`
- protocol-fields-worker §6 写 `produced_at`

## 跨平台兼容性

本命令在 Windows / macOS / Linux 三端均输出一致格式，无需 platform-specific 处理。
