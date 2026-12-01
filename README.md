# 任务提醒

[![CI](https://github.com/ZachZou-logs/dsh-task-alerts/actions/workflows/ci.yml/badge.svg)](https://github.com/ZachZou-logs/dsh-task-alerts/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)

[English](README.en.md) | 中文

在 DeepSeek Harness（DSH）中执行长任务时，你看不到它的执行状态：任务什么时候结束、是否失败、是否停在提问或授权上等待处理，都要切回 DSH 窗口才知道。为了及时介入，通常只能反复切换窗口查看。dsh-task-alerts 针对这个问题构建，在任务执行完毕、失败、或需要你介入时发送一条桌面通知，其余时间可以离开 DSH 页面，不必一直盯着。

已在 Windows 与 macOS 上验证通过，直接安装，开箱即用。

> **Windows 用户请注意**：若曾在早期开发版本上遇到过「任务结束完全不弹通知」，0.1.1 已修复该问题。原因是通知的权限请求时机、通知 tag 分配与通知队列逻辑三处相互抵消，把通知永久扣留了。排查全过程见 [docs/TROUBLESHOOTING-windows-notifications.md](docs/TROUBLESHOOTING-windows-notifications.md)。

## 平台支持

| 平台 | 状态 |
| --- | --- |
| Windows | ✅ 已在 Windows 11 + DSH 桌面版实测通过 |
| macOS | ✅ 已在 DSH 桌面版实测通过 |

插件的全部逻辑只调用窗口自带的标准 Web API（`Notification`、`setTimeout`）：没有 `process.platform` 分支，没有 shell 调用，也没有原生二进制。DSH 桌面版在 Windows 和 macOS 上都是 Electron，同一份代码两边都跑得通。若存在 Linux 版，同为 Electron，理应也能用，但尚未实测——欢迎在 Issues 里反馈结果。

## 什么时候会通知

| 时机 | 通知标题 |
| --- | --- |
| 一轮任务正常结束 | 任务完成 |
| 一轮任务执行失败 | 任务失败（正文带失败原因） |
| 停下来等你回答提问 | 等待你的回答 |
| 停下来等你批准工具调用 | 需要你的授权 |
| 停下来等你确认方案 | 等待方案确认 |

通知正文会带上会话标题，例如「重构登录模块 已完成这一轮」；取不到标题时显示会话 ID 的前 8 位。点击通知会直接打开那个会话并聚焦窗口。所有提醒复用同一个通知位，新的一条会替换上一条——这是 Windows 上通知能稳定送达的前提（按会话分配通知位会让系统通道随会话增长而耗尽，之后的通知被静默丢弃）。

## 什么时候不通知

- **默认 8 秒内就跑完的回合**——问一句「这个函数干嘛的」不该弹通知。等待你操作的通知不受这个门槛限制，再短也会提醒。
- **（可选）你正看着这个会话**——`silentWhenFocused` 默认**关闭**。打开后，窗口在前台且当前会话正是出事的那个时不再打扰；关闭时该弹就弹。
- **子代理的回合**——子代理在你指定的会话里跑，它的结束不单独提醒。
- **打开页面那一刻已经存在的状态**——刷新页面不会把早就等着的提问重新弹一遍。
- 同一次等待不会因为切换窗口或重复渲染而重复提醒；但**新的**一次请求（换了一条授权、又问了新问题）会照常提醒。
- 一个回合只会提醒一次。会话列表的回填可能让「运行中」短暂重现，那不算新回合，也不会补发通知。
- 一个回合**停下来等你操作**时，只会收到一条「需要你的授权」，不会紧接着再收到一条「任务完成」——它是一件事，不是两件。
- 通知语言由 `language` 决定，默认中文，与界面语言和操作系统语言都无关。

## 配置

配置写在插件自带的 `cordis.patch.yml` 里，改完**重启 DSH** 生效：

```yaml
- insert:
    - id: task-alerts
      name: 'dsh-task-alerts'
      config:
        minSeconds: 8            # 少于这么多秒的回合不提醒；0 = 每轮都提醒（0–3600）
        lingerSeconds: 60        # 窗口内横幅的停留秒数（3–600）；桌面通知不受此项影响
        silentOnFinish: false    # true = 只提醒「等待你操作」
        silentWhenFocused: false # true = 你正看着那个会话时静默
        language: zh             # 通知语言：zh / en，或 auto 跟随界面语言
        remindAfterSeconds: 0    # 等待超过这么多秒再提醒一次（0 = 不追加）
        quietHours: ''           # 静音时段，如 23:00-07:30；留空不启用
        mutedSessions: []        # 永不提醒的会话 id（或前缀）
        showDuration: true       # 完成通知里带上本轮耗时
        inAppFallback: true      # 桌面通知发不出去时，改在窗口内显示横幅
        sound: true              # 提醒时播放提示音
```

### 新增能力

**完成通知带耗时**：正文变成「重构登录模块 已完成这一轮，用时 12 分 34 秒」。页面加载前就开跑的回合拿不到起点，不会瞎猜一个时长。

**等待升级提醒**：`remindAfterSeconds` 设成大于 0 后，一次等待超过这么久还没处理，会再提醒**一次**。这是对「第一条通知没看见」的补救——不会变成每隔几分钟骚扰一次。

**应用内兜底**：系统通知可能根本没弹出来（通知权限被拒、Windows 专注助手、macOS 专注模式），插件此前无法得知。开启 `inAppFallback` 后，这种情况会在 DSH 窗口内显示一条横幅，点击直达会话。

**静音时段与按会话静音**：`quietHours` 按本地时间抑制桌面通知（跨午夜如 `23:00-07:30` 也支持），但**仍会显示应用内横幅**，所以夜里跑完的任务不会彻底无声。`mutedSessions` 接受完整 id 或前缀。

### 通知语言

`language` 默认是 `zh`，**固定中文，不跟随界面语言**。所以界面语言是英文（或 Windows / macOS 系统语言是英文）时，通知依然是中文——两个平台表现一致。

想要英文通知就把 `language` 设成 `en`；想让通知跟随 DSH 的界面语言，设成 `auto`。

字段名写错不会静默失效：Host 日志里会留下一条 `unknown config key` 警告。

## 安装

**本地目录**：DSH → 设置 → 插件 → 添加插件，选择本目录。

**从 GitHub**：

```sh
dsh plugin --profile <你的 profile> add https://github.com/ZachZou-logs/dsh-task-alerts
```

## 前提

操作系统的通知权限要放行。Windows 上如果开了「专注助手」、或系统设置里关了 DSH 的通知，横幅会被吞掉；macOS 上首次使用需在「系统设置 → 通知」里允许 DSH。插件在启动时请求一次权限，若浏览器因缺少用户手势而忽略，会在你第一次点击时再请求一次；权限仍为「待询问」时产生的提醒会直接发送，不再排队等一个可能永远不来的授权。

## 已知限制

- **DSH 窗口完全关闭时无法提醒**——通知由窗口进程发出，窗口关掉就没有发送方。窗口最小化或被挡住不受影响。
- **多条提醒在通知中心里只保留最新一条**——所有通知复用同一个通知位（见上文「什么时候会通知」）。短时间内连跑多个任务时，通知中心里看到的是最后一条；每条提醒在发出的那一刻仍会正常弹出。
- 没有可视化设置表单，阈值只能改 `cordis.patch.yml`。

## 开发

```sh
npm test      # Host 配置解析 + Client 行为（用 vm 沙箱加载真实的 client.js）
npm run check # 语法检查 + 测试
```

`index.js` 是 Host 半侧（解析配置 + 通过一个 Remote 端点发布解析后的设置）。`client.js` 是浏览器半侧（会话状态监听 + 桌面通知）。`client.js` 经 `window.__ModuleLoader__.load` 原样加载，因此必须保持 IIFE 风格的普通脚本，不能写成 ES module——也正因为如此，测试用一个 `vm` 沙箱加载真实文件，而不是 `import` 一份副本。

设置链路是「Host 解析 → Typert Remote 端点 → Client `$mount` 读取」：`index.js` 给提供的 Service 挂上 Gateway 需要的 `typertRemote` 绑定，`client.js` 用带 `service` 和 `result` 的描述符挂载，任一侧漏掉字段都会在测试里失败。

CI 在 Node 20 / 22 / 24 上跑 manifest 校验、语法检查、测试套件，以及 `npm pack` 的产物清单校验。

## 许可证

[MIT](LICENSE)

## 三条通道

插件同时走三条路，任何一条能到就够了：

| 通道 | 依赖 | 能保证送达吗 |
|---|---|---|
| 提示音 | 无（Web Audio 合成） | **能**，除非静音或系统静音 |
| 应用内横幅 | 无 | **能**，只要 DSH 窗口在 |
| 系统通知 | 操作系统授权 | **不能**，系统可能静默丢弃且无法感知 |

默认三条全开。横幅是兜底：只有在桌面通知**发不出去**时才出现，所以正常情况下你只会看到系统通知 + 听到提示音。

## 排查：一条通知都不弹

按顺序看这三件事：

1. **系统通知权限**。插件无法绕过它；权限被拒时，应用内横幅（`inAppFallback`）是唯一的兜底。
2. **插件是否真的在运行**。在 DSH 的插件设置里确认 `dsh-task-alerts` 已启用。旧版本在缺少依赖服务时会静默地完全不启动；0.1.1 起改为打印一条 warn，并且显式声明依赖，等服务就绪再启动。
3. **是否被配置静音**。`silentOnFinish`、`silentWhenFocused`、`mutedSessions`、`quietHours` 四项任一命中都会让你看不到通知。

如果你的 profile 里手写过本插件的配置，那层会覆盖包内默认值——检查 `silentWhenFocused` 是不是被写成了 `true`。

一次完整的 Windows 通知失效排查记录见 [docs/TROUBLESHOOTING-windows-notifications.md](docs/TROUBLESHOOTING-windows-notifications.md)：从"通知完全不弹"到定位到四处改动的叠加失效，包含走过的弯路与可复用的排查方法。
