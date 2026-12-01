# Changelog

## 0.1.1

> 本版基于 0.1.0 重写。0.1.0 与 0.1.1 之间曾有一条 0.2.x–0.4.x 的开发线，其中多个版本在 Windows 上**完全不弹桌面通知**；这些版本从未正式发布，已从仓库历史中移除。本版只保留经实测可用的实现。

### 修复

- **Windows 上任务结束不再弹通知**。表现为：控制台 `Notification.permission` 为 `granted`，手动执行 `new Notification(...)` 能正常弹出，但插件发出的通知从不出现。根因是四处改动叠加后把通知永久扣留：

  1. **`inject` 从 `['uiSession','sessions']` 改为空数组**。原意是避免服务缺失时插件被无限期挂起，实际让插件在服务残缺的上下文中启动，通知对象能构造但送不到系统。现恢复显式声明，等服务就绪再启动。
  2. **通知 `tag` 从固定值改为拼接会话 id**。Windows 会为每个新 tag 建立一条通知通道，通道随会话数量增长而耗尽，之后的通知被系统静默丢弃。现恢复固定 tag。
  3. **权限请求从"启动时立即请求"改为"等用户点击"**。`apply` 可能早于页面初始化完成，若等不到点击，`permission` 停在 `default`，通知无法发出。现恢复启动时立即请求，同时保留手势兜底。
  4. **`permission === 'default'` 时把通知排队等待权限就绪**。排队通知的重放依赖权限回调触发；权限停在 `default` 时这些通知成为永远不会兑现的负载。现改为直接发送。

  完整排查过程见 [docs/TROUBLESHOOTING-windows-notifications.md](docs/TROUBLESHOOTING-windows-notifications.md)。

- **短时间内连续两轮任务，第二轮不弹通知**。通知共享同一个 tag，前一条通知的 `close()` 定时器（原为 60 秒后触发）在新通知创建后触发时，会把新通知一并关闭。现不再由插件主动关闭通知，生命周期交给系统：屏幕上的横幅由系统收回，记录留在通知中心直到用户处理。

- **启动行不可见**。`note()` 使用 `console.debug` 输出，而浏览器控制台默认隐藏 Verbose 级别，导致「插件没启动」和「启动了但没日志」无法区分。现改用 `console.log`。

### 变更

- `lingerSeconds` 的语义收敛为**窗口内横幅的停留时长**，不再影响桌面通知（其停留由系统管理）。
- 移除未使用的 `deferredAlerts` 队列、`flushDeferred` 重放函数，以及 `ensurePermission` 的 `onGranted` 与 `announce` 参数。

### 工程

- **修正 5 条与实现脱节的测试**。Windows 修复落地后测试没有同步，`npm test` 从远端拉下来就是 **5 红**（106 条中 101 通过），会让人误以为实现有回归。逐条对齐实现：

  - `every alert reuses one fixed tag`：期望值从 `task-alerts:s1` 改为固定的 `task-alerts`。原断言仍在守护被修复掉的按会话 tag。
  - `alerts on a pending request raised after the baseline`：同上，改为断言固定 tag。
  - `an alert raised while permission is still default is sent, not queued`：旧用例断言「权限待询问时先不弹、授权后重放」，而排队重放已在 0.1.1 中删除。改为断言提醒**立即发送**，且不再同时弹一条应用内横幅。
  - `startup names the services the shell actually provides` / `a shell with nothing available still reports rather than staying mute`：`note()` 改用 `console.log` 后，测试沙箱只把 `console.debug` 收进 `debugs`，启动行因此「看不见」。沙箱改为同时收集 `console.log` 与 `console.debug`。

- 测试 106 条，全部通过。

- **文档同步**。中文/英文 README 与 DETAIL 里「多会话各占一条通知位」「权限待询问时首条提醒暂存、授权后补发」两处说法已与实现相反，按实际行为改写（固定通知位、权限未定也直接发送）。

## 0.1.0

首个版本。

- 任务正常结束、执行失败、停下等待回答/授权/方案确认时发送桌面通知
- 通知正文带会话标题，取不到时回退到会话 ID 前 8 位
- 点击通知打开对应会话并聚焦窗口
- 通过 Host 的 Remote 端点发布配置，阈值写在 `cordis.patch.yml` 里
- 默认 8 秒内结束的回合不提醒