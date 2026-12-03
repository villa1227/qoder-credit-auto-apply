# qoder-credit-auto-apply —— Qoder credits 监控与自动申请

> **这是什么**：一个监控 **Qoder Desktop** 剩余 credits 的小工具。
> credits 掉到阈值以下时，它会自动去「办事大厅」这类门户提交一条额度申请。
>
> **给下载者的第一句话**：监控部分（`monitor/`）是通用的，下载即可用；
> **最后一步「在哪里申请、怎么申请」是需要你自己改的**（`apply/`）。
> 仓库里附的实现是**北京大学办事大厅**（`wsyy.pku.edu.cn`，app_id=575），
> 换学校/换门户请看 [`apply/README.md`](apply/README.md)。

- 检测方式：**被动** —— 只读 Qoder Desktop 自己写到本地的日志，不轮询接口、不产生任何 Agent 回合、**不消耗 credits**
- 触发条件：**只有 Qoder Desktop 打开时才会监测**，Qoder 没开就什么都不做
- 提交方式：本地脚本驱动 **Edge over CDP**（零 npm 依赖），自动填「剩余\<NNN\>credits」并点击「立即提交」
- 默认阈值：有效剩余 ≤ **250 credits**

### 下载者须知（三步）

1. **装依赖**：只要 Node.js ≥ 22，别的都不用装（零 npm 依赖）。
2. **改提交层**：打开 `config.json` 的 `application` / `browser` 两段，把门户 URL、按钮文案、
   事由输入框特征串换成你自己学校的；结构差太多就重写 `apply/apply-pku.mjs`
   （契约见 [`apply/README.md`](apply/README.md)）。**这一步不做的话，监控能跑，但提交会失败。**
3. **注册计划任务**：先手动登录一次你的门户（脚本会停在那儿等你），再执行
   `powershell -NoProfile -ExecutionPolicy Bypass -File .\register-tasks.ps1`。

`monitor/` 那一层（读日志、算额度、阈值判定、状态机、去重、派发）**不需要改**。

---

## 目录结构（两层）

```
credit-apply/
├── monitor/            ← 监控层：与学校无关，下载即可用
│   ├── credit-watch.mjs    读本地日志 → 算有效剩余 → 阈值判定 → 调用 apply 层
│   └── test-watcher.mjs    离线测试（94 项断言，不需要浏览器也不需要额度接口）
├── apply/              ← 提交层：**你要按自己门户改的部分**
│   ├── apply-pku.mjs       北大办事大厅实现（打开→申请→填事由→提交→回读）
│   ├── browser-driver.mjs  极简 CDP 客户端（通用，零 npm 依赖）
│   └── README.md           接口契约 + 换门户的改法
├── config.json         阈值、轮询间隔、按钮文案、日志上限、路径等全部配置
├── register-tasks.ps1  注册/更新两个 Windows 计划任务（路径自定位，可整目录搬迁）
├── migrate.ps1         搬迁助手：复制到新目录并重新注册任务，一条命令搞定
├── watch.cmd / check.cmd  手动兜底启动脚本
├── browser-profile/    Edge 专用 profile（保存登录态），**含 cookie，绝不入库**
├── artifacts/          提交前后的截图与页面结构 dump，**不入库**
└── state.json / *.log / *.lock  运行状态与日志，**不入库**
```

两层之间只有两个接口，耦合极低：

```
monitor/credit-watch.mjs
   │  有效剩余 ≤ 阈值
   │  spawn: node apply/apply-pku.mjs     (环境变量 REMAINING_CREDITS=<数字>)
   ▼
apply/apply-pku.mjs
   │  提交成功 / 失败
   │  spawn: node monitor/credit-watch.mjs --mark submitted|failed
   ▼
monitor/credit-watch.mjs  更新状态机
```

---

## 工作原理

```
Qoder Desktop 刷新额度接口（仅在 Qoder 运行时）
        │  （服务端把归一化额度 JSON 写进本地日志的「用量响应摘要」行）
        ▼
计划任务每 1 分钟跑一次 --tick --burst
        │  ① 先看 Qoder 进程在不在
        │     不在 → 直接退出，什么都不做（开机不启动、Qoder 没开不工作）
        ▼  ② 在 → 连续 ~40 秒、每 5 秒解析一次日志尾部
        │     有效剩余 = userQuota + orgResourcePackage(available)
        │              + addOnQuota + Σ dedicatedResourcePackages
        ▼
③ 资格闸
   ├ 个人登录 → idle（记原因，绝不申请）
   ├ cap + 2000 > 20000 → 当前 tick 立即结束（下一分钟仍照常启动）
   ▼ 均通过
④ 基线新鲜度闸（快照超过 maxSnapshotAgeHours → 视为盲区）
   ├ 本地回合账本显示这段时间确实在烧 credits → 托盘告警，仍然不申请
   ├ 没有任何消耗（挂机、睡觉）→ 静默，不打扰
   ▼ 基线新鲜
≤ 250 ? ── 否 ──▶ idle（继续观察）
        │ 是
        ▼
triggered → dispatched ──▶ apply/apply-pku.mjs（Edge/CDP 自动填表 → 点提交 → 勾选审批人 → 确认）→ submitted | failed
```

> 为什么是「1 分钟一次 + 40 秒内每 5 秒」而不是简单的每分钟看一眼：Qoder 的额度快照是**成簇写入**的
> （实测同一轮对话里每隔几秒连续几行，轮与轮之间可能隔几分钟甚至更久），余额从 250 以上掉到 0
> 往往就发生在几秒之内。单次瞥一眼很容易错过，改成短爆发后采样粒度约 5 秒，
> 同时仍然没有常驻进程 —— 爆发到点自己结束，Qoder 一关下一轮就立即退出。

> 提交的最后一步是门户弹出的「请选择下一个节点审批人」：必须勾选审批节点再点「确认」，申请才算真正提交。
> 只有看到弹窗关闭 + 成功提示 / 页面跳走，才会记 `submitted`；表单还停在页面上则记 `failed` 并自动重试。

**Qoder 0.6 之后额度日志变成「按需刷新」，所以有盲区告警**：0.5.x 时代每次对话都会写一行「用量响应摘要」，
实测每个会话 46~49 行；0.6.1 改成只在应用启动、打开「我的用量」面板或显式诊断查询时才写，同一个会话可能几十分钟才一行。
监控层因此把「日志里没有新快照」当作**看不见**而不是**余额健康**：基线超过 `maxSnapshotAgeHours`（默认 1 小时）就绝不触发申请，
改为读取 Qoder 自己维护的本地回合账本（`main.sqlite` 的 `chat_session_messages.turn_credits`，只读、不联网、不产生 Agent 回合），
判断这段盲区里是否真的在消耗 credits；在消耗才提醒（托盘气泡 + `watch.log` 的 `ALERT[...]` 行 + `state.json` 的 `alert` 字段），
没在消耗就安静。收到告警后**打开一次「我的用量」面板**（或重启 Qoder）即可恢复基线，之后的低余额仍会自动申请。
`node monitor/credit-watch.mjs --alert-test` 可以随时验证气泡通知是否真能弹出来。
账本只用于告警，永远不参与申请判定：实测它与真实扣减存在两位数的偏差（结算延迟、计费口径），拿它决定申请会误伤。

**有效剩余不是单个额度包**：个人包经常已经耗尽而机构共享包还有余额，因此阈值必须按各池之和计算，否则个人包一归零就会误触发申请。

**两道资格闸（不满足就一次都不申请）**：

- **登录必须是团队账号**：只看快照里的 `userType`，默认只接受 `teams`（`personal_standard`、`personal_professional`、
  `personal_professional_trial`、`invalid` 一律不触发，并在 `state.json` 的 `note` 里写明原因）。
  个人登录没有机构共享包，去门户申请既不合适也不会生效。
- **每月上限 20000 credits**：`cap`（各池 `cap` 之和）就是本月累计已发放的额度，每批固定 +2000。
  门槛是 `cap + grantSize > monthlyCap` 就不再申请，即 cap 到 18000 时还能拿最后一组（18000 + 2000 = 20000），
  超过 18000（例如实测的 19250）就再也没有整组空间，本月不再申请，即使余额已经很低。
  一旦检测到月度额度已满，当前这次监控检查会直接退出，不再继续 40 秒短爆发；但计划任务下一分钟仍照常启动，
  所以新计费周期 cap 重置后会自动恢复监控和申请。已经发出（`dispatched`）或已完成（`submitted`）的提交不会被撤销。
  新计费周期 `expiresAt` 变化时服务端会重置 cap，状态机也随之复位。

两道闸只拦“新申请”：已经发出（`dispatched`）或已完成（`submitted`）的提交不会被撤销。

---

## 安装 / 启用

前置条件：Windows、Node.js（≥22，需支持内置 `WebSocket`）、Edge 或 Chrome。

1. **首次登录（只做一次，必须由本人完成）**
   用本目录的专用 profile 启动 Edge，手动完成门户的统一身份认证，登录态会保存在 `browser-profile/`：

   ```cmd
   node -e "import('./apply/browser-driver.mjs').then(m => m.launchBrowser({port:9333, profileDir:'browser-profile'}))"
   ```

   脚本本身**不接触任何账号、密码、验证码**；遇到验证码或短信验证会停下等你处理，不做绕过。

2. **注册计划任务**

   ```powershell
   powershell -NoProfile -ExecutionPolicy Bypass -File .\register-tasks.ps1
   ```

   | 任务 | 触发 | 说明 |
   | --- | --- | --- |
   | `QoderCreditWatch` | 每 1 分钟 | 调度 tick + 40 秒短爆发（每 5 秒看一次）：Qoder 在跑才监测，不跑就退出 |
   | `QoderCreditCheck` | 每 6 小时 | 兜底自愈：心跳还新鲜就跳过，否则补一次检查 |

3. **验证**

   ```cmd
   node monitor/credit-watch.mjs --status       REM 当前状态机
   node monitor/credit-watch.mjs --tick         REM 跑一次调度 tick（单次，不提交）
   node monitor/credit-watch.mjs --tick --burst REM 跑一次 40 秒爆发（单次检查仍不提交）
   node monitor/credit-watch.mjs --once --dry-run REM 只报告不派发
   node monitor/test-watcher.mjs                 REM 离线测试（66 项）
   node apply/apply-pku.mjs --verify-click        REM 验证自动点击（拦截提交，不产生申请）
   ```

---

## 日常运维

```powershell
# 查看任务状态
Get-ScheduledTask -TaskName 'QoderCreditWatch','QoderCreditCheck' | Select-Object TaskName,State
Get-ScheduledTaskInfo  -TaskName 'QoderCreditWatch' | Select-Object LastRunTime,LastTaskResult

# 手动拉起 / 停止
Start-ScheduledTask -TaskName 'QoderCreditWatch'
Stop-ScheduledTask  -TaskName 'QoderCreditWatch'

# 只看不提交的演练
$env:REMAINING_CREDITS = 888
node apply/apply-pku.mjs --dry-run
```

状态机各阶段的含义：

| stage | 含义 |
| --- | --- |
| `idle` | 额度充足，继续观察 |
| `triggered` | 已跌破阈值，等待派发 |
| `dispatched` | 提交脚本已启动 |
| `submitted` | 上一笔申请已提交，等额度到账 |
| `failed` | 提交失败，按重试规则 10 分钟后再试 |

**没有"每个额度周期只能申请一次"的限制**——只要有效剩余跌破 `threshold`，就可以申请（受上面两道资格闸约束）。为此状态机会自动重新武装：

- 申请提交后处于 `submitted`，此时**不会**每次检查都重复提交；
- 额度补回来后余额**涨回阈值以上** → 状态机复位成 `idle`，下次再跌破阈值立刻再申请一笔；
- 如果没等到"涨回阈值"，但额度上限 `cap` 变大了（说明新额度已到账，实测一笔申请上限就 +2000）→ 同样允许再申请；
- 万一申请被驳回、额度一直没到，超过 `escalation.resubmitCooldownMs`（默认 6 小时）后也允许再申请；
- 真正防重复的只有两道闸：在途锁 `apply.lock`，以及提交脚本写回状态时的时间戳比对。

`cycleKey` 取服务端 `expiresAt`，只用于在**新的计费周期**里清空历史记录，不再是"申请次数"的上限。

---

## 配置（`config.json`）

| 键 | 默认 | 说明 |
| --- | --- | --- |
| `threshold` | `250` | 触发阈值（有效剩余 credits，达到或低于此值才申请） |
| `limits.monthlyCap` | `20000` | 每个额度周期的发放总上限 |
| `limits.grantSize` | `2000` | 每批发放量；`cap + grantSize > monthlyCap` 时不再申请 |
| `guard.allowedUserTypes` | `["teams"]` | 允许触发申请的登录类型；个人账号（`personal_*`）一律不申请 |
| `burst.intervalMs` | `5000` | 短爆发的采样间隔（每 5 秒看一次日志） |
| `burst.durationMs` | `40000` | 短爆发持续多久后退出（40 秒，留 20 秒余量给下一轮 tick） |
| `pollIntervalMs` | `60000` | 常驻模式（`--watch`，默认不用）下的轮询间隔 |
| `heartbeatAliveMs` | `300000` | 心跳保鲜期，超过则认为调度任务挂了 |
| `maxSnapshotAgeHours` | `1` | 快照超过这个小时数视为过期：不触发申请，转入盲区告警 |
| `ledger.enabled` | `true` | 是否读取 Qoder 本地回合账本（`main.sqlite`，只读）用于判断盲区风险 |
| `alert.staleMinutes` | `40` | 基线落后多少分钟开始考虑告警 |
| `alert.creditFloor` / `alert.turnFloor` | `40` / `2` | 盲区内至少消耗多少 credits 或多少个回合才算真正有风险（否则视为挂机，不吵） |
| `alert.throttleMinutes` | `180` | 同一类告警的最小间隔，避免每分钟刷屏 |
| `alert.toast` | `true` | 是否弹托盘气泡（设 `QODER_CREDIT_ALERT_TOAST=0` 可关闭） |
| `maxLogBytes` | `1048576` | 单个日志文件上限（1 MB），超过后只保留尾部 |
| `keepLogBytes` | `262144` | 截断时保留的尾部大小（256 KB） |
| `artifactMaxBytes` | `20971520` | `artifacts/` 目录总大小上限（20 MB），超了删最旧的 |
| `escalation.dispatchRetryMs` | `600000` | `failed` 之后多久允许重新派发（10 分钟） |
| `escalation.resubmitCooldownMs` | `21600000` | 已提交后若额度一直没到账，多久允许再申请一次（6 小时） |
| `paths.applyScript` | `apply/apply-pku.mjs` | 提交层入口，换成你自己的脚本 |
| `paths.monitorScript` | `monitor/credit-watch.mjs` | 监控层入口（供提交层回报状态） |
| `guard.processNames` | `["Qoder CN.exe","Qoder.exe"]` | 判定「Qoder 已打开」的进程名 |
| `browser.*` | — | 提交层用：端口、profile、按钮文案、事由模板 |
| `application.*` | — | 提交层用：门户 URL 与页面特征串 |

日志/产物都有硬上限，长年运行不会把磁盘撑大：`watch.log` 约 110 KB/天，到 1 MB 就截断成 256 KB。

---

## 已知限制

- **只在 Qoder Desktop 打开时监测**。Qoder 不写 Windows 事件日志，而 WMI 事件订阅需要管理员权限，
  所以用「每 1 分钟一次的调度 tick + 40 秒短爆发 + 进程检测」实现：Qoder 关着时 tick 立刻退出，
  机器上不留常驻进程，也不会有常驻控制台窗口。
  tick 间隔在 `register-tasks.ps1` 里的 `$tickMinutes`，爆发参数在 `config.json` 的 `burst`。

- **检测延迟取决于 Qoder 自己写快照的节奏，不再是 5 秒**。采样本身是每 5 秒一次（40 秒短爆发），
  但物理下限是日志里出现新「用量响应摘要」行的时刻。0.5.x 每次对话都会写，实测一轮 46~49 行，所以当时最坏也就几分钟；
  0.6.1 改成按需刷新，实测活跃会话里 ~16 分钟才自发一行，其他时候要等启动或手动打开「我的用量」。
  因此监控层不再假设日志一直在更新：基线过期就不申请，只在本地账本显示确实在烧 credits 时弹告警，
  提醒去打开一次「我的用量」重新校准。想彻底消除这段盲区只能改成主动查接口（会动用登录凭据），本工具按用户要求不做。

- **应用目录可以是任意路径，含中文也没问题**（实测：计划任务直接调用 node 时中文脚本路径正常，`conhost --headless` 同样正常）。搬迁用一条命令：

  ```powershell
  powershell -NoProfile -ExecutionPolicy Bypass -File .\migrate.ps1 -Target 'D:\apps\credit-apply'
  ```

  它会停任务 → 复制目录（`browser-profile/` 连同登录态一起带走，不用重新登录）→ 在新位置重新注册任务 → 启动监视器并打印验证结果。**旧目录不会自动删除**，确认新位置正常后自己删。

  也可以手动搬：把整个文件夹移到新位置，在新位置运行 `register-tasks.ps1` 即可（脚本所有路径都从自身位置推导，不含硬编码路径）。

  历史上踩过的坑与现在的规避方式：

  | 坑 | 现象 | 现在的做法 |
  | --- | --- | --- |
  | `.cmd` 作为任务动作 | 含中文目录时 `cmd.exe /c` 静默失败，退出码 1 | 任务动作直接调 `node.exe`，不用批处理包装 |
  | WorkingDirectory 含中文 | 报 `0x8007010B`（目录无效） | 固定用 `$env:USERPROFILE`，脚本路径全部自解析 |
  | `Register-ScheduledTask -Force` 覆盖已有任务 | 报 `0x80070005`（拒绝访问） | 先 `Unregister-ScheduledTask` 再注册 |
  | `Stop-ScheduledTask` 杀不掉孙进程 | node 变成孤儿进程，继续写旧目录 | 注册/搬迁时按命令行特征显式清理 node 进程 |

- **不依赖亮屏，但依赖「机器没睡着」**。计划任务、读日志、阈值判断、状态机与亮屏无关：
  屏保、锁屏、合盖但未睡眠时都照常运行。提交那一步是真实 Edge 窗口 + CDP，
  点击和读文本并不经过物理鼠标或屏幕；Edge 启动时已关闭后台节流和「窗口被遮挡」检测
  （`--disable-background-timer-throttling`、`--disable-backgrounding-occluded-windows`、
  `CalculateNativeWinOcclusion`），截图失败也只记一条 warn，不再中断提交。
  真正会停的是睡眠 / 现代待机：错过的 tick 不会补跑，醒来后下一分钟继续（机器冻结期间额度也不会被消耗）。
  所以电源计划里要把「关闭盖子时」设为「不采取任何操作」；如果希望连桌面都完全不参与，
  可以把 `browser.headless` 设为 `true`——最稳，但就看不到提交过程了。

- **控制台窗口不会弹出**。计划任务用 `conhost.exe --headless` 启动 —— 子进程照常运行，但**不分配可见窗口**。

  > 提交额度时弹出的 **Edge 窗口是故意的**：那是真实提交过程，留着你能亲眼看到填了什么、点了什么。

- **门户改版**会导致定位失败：按钮/字段改名时脚本会把页面结构 dump 到 `artifacts/` 并标记 `failed`，不会乱点。
- **提交结果不确定**时仍按 `submitted` 处理（宁可先不重复提交），并在 `state.json` 备注里提示人工核实；之后额度到账或冷却期一过，仍会按上面的规则继续工作。
- Edge 窗口被关闭或机器重启都没关系：脚本每次都会重新拉起 Edge，登录态保存在专用 profile 里。

---

## 安全边界

- 全程不产生 Agent 回合、不调用额度接口，**不消耗任何 credits**
- 不接触任何凭据：密码、验证码、短信验证一律由本人在浏览器里完成
- 申请事由只写入额度数字（`剩余<NNN>credits`），不写入任何个人信息
- `browser-profile/`（含登录 cookie）与 `artifacts/`（含姓名/学工号）**不入库**
