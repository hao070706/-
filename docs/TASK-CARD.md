# 阶段一任务卡：让全链路跑起来，并加上故障注入

这份任务卡是给你自己动手用的。我（AI）只负责给任务说明、答疑、review，不代写代码。

> **终端约定**：以下命令均按 **PowerShell** 语法书写。Windows PowerShell 5.1 不支持 `&&`，所以文中把多步操作拆成了单独几行，逐行执行即可（PowerShell 7+ 用户也可用 `&&` 连写）。注释行以 `#` 开头，不用输入。

## 0. 项目背景

你在做一个能写进简历的**嵌入式设备上云与远程调参平台**，把已有的嵌入式固件经验、Node 后端经验、测开经历串成一条完整链路。架构见 `README` 或对话中的架构图。

当前阶段目标：**没有硬件的情况下，用 Python 模拟设备跑通「设备 → MQTT → 服务端 → Web 看板 → 参数下发回设备」的闭环，再加上故障告警能力。**

## 1. 当前状态

| 项 | 状态 | 说明 |
|---|---|---|
| 协议文档 `docs/PROTOCOL.md` | 已完成 | 设备与服务端的唯一契约 |
| 服务端骨架 `server/src/` | 已完成，但有 bug | 见任务 1 |
| 单元测试 `server/test/` | 已完成，6/6 通过 | 任务 1 后应仍通过 |
| Web 看板 `web/index.html` | 已完成 | 无需改动 |
| Python 模拟器 `simulator/simulate.py` | 已完成基础版 | 任务 2 要扩展它 |
| paho-mqtt 依赖 | 未安装 | 见前置准备 |

## 2. 前置准备：装 Python 依赖

直接 `pip install paho-mqtt` 会报 502（代理问题），换国内镜像。

**重要**：本机 paho-mqtt 装在 `py` 启动器对应的 Python 上（`py` 解释器实测 2.2.0 可用；`python`/`python3` 都没有装），以下命令统一用 `py -m pip` / `py` 执行：

```powershell
py -m pip install paho-mqtt -i https://mirrors.aliyun.com/pypi/simple/ --trusted-host mirrors.aliyun.com
py -c "import paho.mqtt; print('ok')"
```

若阿里源不通，换清华源：`https://pypi.tuna.tsinghua.edu.cn/simple`。

### 常见问题：PowerShell 提示"无法将 npm 识别为 cmdlet"

原因：Node 装在 `C:\Users\a1829\.workbuddy\binaries\node\versions\22.23.4-6\`，但自己新开的 PowerShell 窗口没继承这个 PATH。

临时修复（当前窗口生效）：

```powershell
$env:Path += ";C:\Users\a1829\.workbuddy\binaries\node\versions\22.23.4-6"
npm.cmd --version
```

永久修复（重开 PowerShell 后生效）：

```powershell
[Environment]::SetEnvironmentVariable("Path", [Environment]::GetEnvironmentVariable("Path", "User") + ";C:\Users\a1829\.workbuddy\binaries\node\versions\22.23.4-6", "User")
```

注意：该路径带版本号，Node 升级后需更新；长期方案是安装正式 Node.js LTS 并加入 PATH。

### 常见问题：提示"无法加载 npm.ps1，因为在此系统上禁止运行脚本"

原因：PowerShell 在同一目录优先执行 `.ps1` 脚本，而默认执行策略禁止运行本地脚本。

方案 A（推荐，不改系统设置）：所有 npm 命令改用 `.cmd` 后缀。

```powershell
npm.cmd --version
npm.cmd start
npm.cmd test
```

方案 B（一劳永逸，只需执行一次）：

```powershell
Set-ExecutionPolicy -Scope CurrentUser RemoteSigned
```

提示时输入 `Y` 确认，之后普通 `npm` 即可使用。改动只影响当前用户，无需管理员权限。

## 3. 任务 1：修复服务端 MQTT Broker 崩溃

### 现象

在 `server` 目录执行 `npm.cmd start` 启动后反复报 `Malformed Packet: Invalid header flag bits, must be 0x0 for puback packet`，约 30 秒后进程崩溃退出。

### 根因（两个错误叠加）

`server/src/index.js` 里有两处错误：

1. 用 `http.createServer()` 承载 MQTT Broker。MQTT 和 HTTP 是两种并列的应用层协议，各自定义帧格式。HTTP 解析器收到 MQTT 的 CONNECT 二进制帧后，按 `400 Bad Request` 回应；客户端把 response 当 MQTT 帧解析，就报出 puback 错误。
2. `broker.handle(mqttServer)` 把 Server 对象当成了一个客户端 socket 传进去。而 aedes 的 `handle` 是"每个连接调用一次"的回调，应该作为 `connection` 事件的监听器使用。这导致创建了一个 `conn` 是 http.Server 的 Client，它永远等不到 CONNECT，30 秒后触发连接超时，在 `onError` 里访问 `conn._writableState` 时崩溃。

已用隔离脚本验证：改用 `net.createServer(broker.handle)` 后，5 秒内稳定收发 16 条消息，零报错。

详细字节级推演和源码依据见对话中的解释。

### 你要改的地方

只改 `server/src/index.js`：

1. 顶部加 `import net from 'node:net'`
2. 把 `const mqttServer = http.createServer()` 改为 `const mqttServer = net.createServer(broker.handle)`
3. 删掉下一行的 `broker.handle(mqttServer)`（net 方式已在构造时传入 handler）
4. `mqttServer.listen(MQTT_PORT, ...)` 保持不变

### 验收标准

打开两个 PowerShell 窗口，分别执行：

```powershell
# 终端 A：进入 server 目录后启动
cd server
npm.cmd start
# 预期：不再报 puback 错，进程稳定不退（观察 1 分钟）

# 终端 B：进入 server 目录后测试
cd server
npm.cmd test
# 预期：6/6 通过
```

### 思考题（不用写进代码）

为什么 MQTT over TCP 必须用 `net.createServer()` 而不是 `http.createServer()`？提示：MQTT 报文不是 HTTP 请求，aedes 需要直接拿到 TCP socket 字节流。

## 4. 任务 2：给模拟器加故障注入

### 目标

让模拟器能主动进入 `FAULT` 状态并上报 `event`，Web 看板的事件日志出现红色 ERROR 条目，演示效果强。

### 改哪个文件

`simulator/simulate.py`

### 接口约定（必须遵守，否则服务端会丢弃）

| 项 | 取值 | 依据 |
|---|---|---|
| event topic | `dclab/v1/{id}/event` | PROTOCOL.md §2 |
| 进入故障 payload | `{"v":1,"ts":…,"level":"ERROR","code":"BALL_OUT_OF_RANGE","msg":"pos=195mm"}` | §3.5 + `validateEvent` |
| 恢复 payload | `{"level":"INFO","code":"RECOVERED","msg":"…"}` | `level` 只接受 INFO/WARN/ERROR |
| telemetry.state | 故障期间由 `RUN` 改为 `FAULT` | `validateTelemetry` 的 state 枚举 |
| QoS | 1 | event 是离散重要消息 |

### 建议的触发方式（你可以改成自己想要的）

命令行参数 `--fault-at N` 表示第 N 帧触发故障，`--fault-duration M` 表示持续 M 帧后自动恢复。这样可复现、演示稳定。

故障期间可以让球位置发散（例如给 `pos` 加一个持续增大的偏置），这样曲线和告警能对上。

### 动手前先看这三处

- `docs/PROTOCOL.md` §3.5 和 §4（事件约定）
- `server/src/protocol.js` 的 `validateEvent`（校验底线）
- `simulator/simulate.py` 里 `on_message` 的 publish 写法（照着发 event）

### 验收标准

1. 带参数启动后，看板"事件日志"出现 ERROR 条目
2. 故障期间 telemetry 的 `state=FAULT`，球位置曲线出现发散
3. 持续时间结束后 `state=RUN`，出现 INFO 恢复事件
4. 在 `server` 目录执行 `npm.cmd test` 仍 6/6 通过

## 5. 任务 3：全链路验收

三项都完成后，按这个顺序启动：

打开两个 PowerShell 窗口（在工作区根目录 `device-cloud-lab` 打开）：

```powershell
# 终端 A：服务端
cd server
npm.cmd start

# 终端 B：模拟器（先跑 60 秒看看）
cd simulator
py simulate.py --device SIM-001 --seconds 60

# 浏览器：打开 http://localhost:3000
```

验收清单：

| 检查项 | 预期 |
|---|---|
| 设备列表 | SIM-001 显示"在线" |
| 球位置曲线 | 持续滚动 |
| 拖动 kp 滑块并点"下发参数" | 状态显示"参数已生效"，模拟器终端打印 `params -> ...` |
| 带故障参数启动模拟器 | 看板出现 ERROR 事件，state 变 FAULT |
| 故障恢复 | 出现 INFO 事件，state 回 RUN |

## 6. 交付要求

- 每完成一个任务，用 git commit 提交一次，提交信息写清楚任务号，例如 `feat: task1 fix mqtt broker with net server`
- 卡住时把**完整报错输出**贴给我，我来定位和给思路，不代改代码
- 全部完成后，用自己的话总结：这个项目的三个面试亮点是什么
