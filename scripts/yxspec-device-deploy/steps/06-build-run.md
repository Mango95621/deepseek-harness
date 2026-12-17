# 06 编译运行修复

## 本步要做什么

在构建服务器上编译，把这次编译的产物部署到车机，并留下可核对的报告。**编译成功不等于本步通过**：产物有没有真的到设备上，只由部署报告里的一致性证据说话。

## 先判定车机挂在哪

先调 `remote_server_list`。声明里有 `deploy-device` 这条 recipe → 车机挂在构建机上，走 A；没有 → 车机挂在本地开发机，走 B。

## A. 车机挂在构建机

1. 点名**这次编译的模块**（你刚改的那个，例如 `libfoo`、`MyApp`），一次可以多个；多台车机时还要点名目标：

   `remote_build { serverId, recipe: 'deploy-device', extraArgs: 'serial=<车机> <模块名…>', fetch: ['deploy-report.txt'], fetchInto: '<本地绝对目录>' }`

   USB 单台时 `serial=usb` 可以省略。产物路径与设备路径都由 `module-info.json` 推导，你不需要提供路径。
2. **不确定模块名就不要猜。** 先不带模块名调一次：脚本会把"比最新集合新的 staged 产物"候选列出来，并以退出码 5 结束；从候选里点名，再正式调用。
3. **接一台新车机前先干跑一次**：在 `extraArgs` 末尾加上 `dry`，脚本只解析并打印将执行的动作（每个产物对应的设备路径、install 还是 push、是否被拒），完全不接触设备；确认计划无误后去掉 `dry` 再正式调用。
4. 读两件事：
   - `exitCode` 与 `log`：非零是**数据不是异常**——`Failure [INSTALL_FAILED_*]`、push 失败、摘要不一致都会写在报告里。
   - 报告里每个文件的 `sha256 local=… device=…`：**两边一致才是字节证据**。设备算不了摘要时会退化为 md5 或字节数，并在报告里标明那是弱校验。
5. **字节证据不等于生效。** `.so`、`.jar`、framework、apex 的改动要**消费它的进程重启**后才生效：优先重启那个服务或进程，不要把整机重启当默认手段。确实需要 `adb reboot` 时，重启后必须重新核对一次；并且注意 push 落在 overlay 上，**重启后这些写入是否仍然可见需要先实测**（推一个探针文件 → 重启 → 再看它在不在）。脚本不会自动重启，重启由你决定。

## B. 车机挂在本地开发机

1. `remote_build { serverId, recipe: '<编译 recipe>', fetch: ['app.apk', 'libfoo.so'], fetchInto: '<本地绝对目录>' }`，产物落在 `<fetchInto>/run-<时间戳>/`。逐条看 `fetched[].error`——那是**取回失败**，与 `exitCode` 无关。
2. 设备路径就是 staged 路径：`module-info.json` 的 `installed` 去掉 `out/target/product/<product>/` 前缀即设备上的绝对路径。
3. 普通应用用 `adb install -r -d`；系统侧用 `adb root` → `adb remount` → `adb push <产物> <设备路径>` → `adb shell sync`。
4. 校验同样是两边摘要一致；推完 `.so`/`.jar` 要重启消费它的进程后再核对一次。
5. **Windows 上用 Git Bash 调 adb 当心路径改写**：真机实测，`adb push <文件> /system/...` 里的 `/system/...` 会被 MSYS 改写成 `D:/Program Files/Git/system/...`，push 直接失败。改用 `pwsh`，或 `export MSYS_NO_PATHCONV=1`，或把设备路径写成 `//system/...`。

## adb 判定纪律

- 本部署的车机是 userdebug，`adb root` 与 `adb remount` 可用，`/system`、`/vendor`、`/odm`、`/product` 都能写；遇到 user 版设备则只能走 flash。
- 一台车机同一时刻只能有一个 adb 会话在操作它。动手前 `adb devices` 看现状；多台一律 `-s <serial>` 显式指定，不要依赖"当前唯一设备"。
- **不要 push 到符号链接路径。** 真机实测：`adb push` 会把符号链接**替换成普通文件**，而不是写进链接目标；而 `/system/lib64` 下大量 `.so` 正是指向 `/apex/com.android.*` 的链接，照推就是用普通文件盖住 apex 里的实现，**而且摘要比对还会报"一致"**。检测到 `->` 就拒绝，这类产物改走 flash 或重建所属模块。
- `adb install` 以输出里的 `Success` 为准，失败形态是 `Failure [INSTALL_FAILED_*]`；不要只看退出码。
- **这台车机有两个用户（0 司机 / 10 Driver，当前在用的是 10）**：真机实测，不带 `--user` 的 `adb install` 会把包装到 user 0，**正在被使用的那个用户看不到它**。data/ 产物一律按当前用户装（脚本自己读 `am get-current-user`，必要时用 `user=<id>` 覆盖）。
- 装了不等于验了：`dumpsys package` 的 `versionName` 在这台车机上可能是 `null`，所以判定用**设备上那一份 APK 的 sha256 与本地一致**；脚本拿不到这份证据时以退出码 8 结束（`UNPROVEN`）。
- **priv-app 的 APK 不要 `adb install`**：它会被装进 `/data` 而丢掉系统特权，要 push 到 staged 路径。
- `adb remount` 失败（user build 或未 `disable-verity`）是硬边界：那种设备只能走 flash，反复重试没有意义。
- `wait-for-device` 可能长时间挂住；声明的 `timeoutMs` 到点会被标 `timedOut`，且不自动重试。
- 整机 `*.img` **推不上设备**：这是另一条路（fastboot/RKDevTool 的 flash 流程），不要指望用 `adb install` 覆盖。

## 产物落在哪

把取回来的 `deploy-report.txt` 落到后续步骤 `consumes` 的路径上——流程只认磁盘上的产物，不认自述。

## 被拦住时不要重试

出现 `gate: 阶段 … 步骤 … 的输入缺失`，说明本步声明的输入还没落盘：此时 `remote_build` 会被**直接拒绝**（它不在可放行的命令名单里），本地 `bash` / `run_code` 调用则会停在人工确认。补齐输入或让操作员放行，不要反复重试同一条调用。

退出码就是判据，逐条对应处理，**不要一律重试**：`1` 部署失败（看报告里的 `!!!` 行）、`4` rockdev 里那份不是本次编译的集合、`5` 模块解析不到（先点名模块，别猜）、`7` 系统分区写不进或产物是符号链接／属于 ramdisk、`8` 装了但拿不到字节证据。
