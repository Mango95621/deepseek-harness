# impl-judge-rubric — 实现度精判标准与降级

## 判定 rubric（Worker 内部，杜绝并发漂移）
对每条 SWR，基于 **SWR 语义 + 候选符号 + 源码现状**判定：
- **existing**：存在等价函数/逻辑且**语义覆盖** SWR 全部要点（不仅是符号名命中）。impl_evidence 必须非空（file/line/symbol/why）。
- **partial**：覆盖部分要点，或符号命中但逻辑缺关键分支。
- **new**：无任何语义等价实现。

**从严即默认**：任一 SWR 要点未覆盖即降级（防误判漏功能）。证据为本：existing 不靠"看起来像"，无证据 = 不能判 existing。符号名/日志串是弱证据，单独不支撑 existing。

## 时效性（增量重判，省成本）
若 stored_impl 含 impl_srs_version：
1. `current_fingerprint` = SRS 窗口文本的 sha256 前 12 位（**唯一权威定义**：对窗口文本按 UTF-8 编码后计算 sha256 并取十六进制前 12 位，**文本非原始字节**；Windows 下须显式按 UTF-8 读文本）。等价于 `yxspec_swe_scan_arch` 的 SRS 窗口指纹算法，worker 直接对 `srs_window_file` 文本计算即可，无需 import 任何脚本。
2. impl_srs_version != current_fingerprint（SRS 锚点变）→ impl_status 强制 partial、impl_stale=true（交冻结点人工确认）
3. 未变 → 保留原判定（跳过重判）

## 输出 schema（每条 SWR，Write 到 impl-judge-MOD-NNN.json，纯 JSON 对象）
```json
{"SWR-FUN-xxxx":{"impl_status":"existing|partial|new","impl_confidence":0.0,
  "impl_evidence":[{"file":"...","line":88,"symbol":"xxx","why":"..."}],
  "impl_analyzed_at":"YYYY-MM-DD HH:mm:ss","impl_srs_version":"<fp>","impl_stale":false}}
```
**输出硬锚定**：Write content 以 `{` 开头 `}` 结尾，禁止围栏/说明文字/前后缀；否则编排器 json.load 崩 + 整模块丢失 + 重 spawn。

## self_check（Worker）
- 所有 swr_ids 都有判定；所有 existing 有非空 impl_evidence；所有 SWR 计算 impl_srs_version。任一缺 → self_check=failed。

## 降级点（本阶段）
| 点 | 触发 | 动作 | UF 类别 |
|----|------|------|---------|
| ARCH-B7 | SRS 窗口切片空（SWR 全 grep 未命中） | impl_status=unknown + 跳过 spawn | srs_window_empty |
| ARCH-B8 | rc=5 重跑 1 轮仍失败 | 该模块未补全 SWR impl_status=unknown + evidence=impl_judge_failed_after_1_rounds | impl_judge_unknown |
| ARCH-B11 | confirmed_at 捕获为空 | 占位时间戳兜底 | confirmed_at_missing_placeholder |

## 北极星（全程自查）
1. 每个 swr_id 有判定；2. 每个 existing 有非空 evidence；3. 每个 SWR 有 impl_srs_version。

## 并发约束
并发单元=模块（与 swe-arch-if/coding-do 同范式），sliding-window 上限 5。
