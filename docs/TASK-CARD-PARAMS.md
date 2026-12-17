# 任务卡：验证参数下发全链路

> 目标：验证「看板拖参数 → 服务端下发 → 设备 ACK → 看板确认」这条链路能跑通。
> 这是面试演示的爆点，也是目前唯一没实际验证过的功能。
> 协作方式：你动手，AI 只 review 和答疑，不代写代码。

## 静态预检（AI 已完成）

| 检查项 | 结果 |
|---|---|
| `PROTOCOL.md` 参数 topic / payload 格式 | ✓ |
| `index.js` POST /api/devices/:id/params → publish + 存库 | ✓ |
| `index.js` 订阅 `params/ack` → ackParamSet + 广播 | ✓ |
| `validateParams` 步长/边界（含 0.12、0.4 浮点陷阱） | ✓ 6 组用例全过 |
| 前端滑块 step 与 PARAM_RULES 一致 | ✓ |
| 单元测试 | ✓ 6/6 通过 |

静态层面没有发现 bug。**下面要靠实际运行确认。**

## 前置准备

### 1. 装 paho-mqtt（本机 pip 走代理会 502，需你开本地代理）

> **注意**：本机 paho-mqtt 装在 `py` 启动器对应的 Python 上（`py` 实测 2.2.0，`python`/`python3` 都没装），以下统一用 `py` 执行。

```powershell
py -m pip install paho-mqtt -i https://pypi.org/simple
py -c "import paho.mqtt; print('paho ok')"
```

若报代理错误，先打开你的本地代理软件（之前 7897 端口可用），再执行：

```powershell
$env:HTTP_PROXY = "http://127.0.0.1:7897"
$env:HTTPS_PROXY = "http://127.0.0.1:7897"
py -m pip install paho-mqtt -i https://pypi.org/simple
```

或用国内镜像（代理开着时）：

```powershell
py -m pip install paho-mqtt -i https://mirrors.aliyun.com/pypi/simple/ --trusted-host mirrors.aliyun.com
```

### 2. 环境注意（Windows PowerShell 5.1）

- 命令逐行执行，不支持 `&&`
- Node/npm 用 `npm.cmd`（`.ps1` 被执行策略拦）
- 若 `npm.cmd` 找不到，先加 PATH：
  ```powershell
  $env:Path += ";C:\Users\a1829\.workbuddy\binaries\node\versions\22.23.4-6"
  ```

## 验收步骤

### 步骤 1：启动服务端

终端 A（`device-cloud-lab/server` 目录）：

```powershell
cd C:\Users\a1829\WorkBuddy\2026-12-06-14-52-12\device-cloud-lab\server
npm.cmd start
```

预期输出：
```
[mqtt] broker listening on 1883
[http] api on http://localhost:3000
[ws]   dashboard stream on ws://localhost:3000/ws
```

### 步骤 2：启动模拟器

终端 B（`device-cloud-lab/simulator` 目录）：

```powershell
cd C:\Users\a1829\WorkBuddy\2026-12-06-14-52-12\device-cloud-lab\simulator
py simulate.py --device SIM-001
```

预期输出：`[sim] connected: ...`，随后持续上报。

### 步骤 3：打开看板，下发参数

浏览器打开 `http://localhost:3000`，等 SIM-001 出现在设备列表且在线。

1. 确认下拉框选中 SIM-001
2. 把 kp 滑块从 2.5 拖到 **5.0**
3. 点「下发参数」按钮

### 步骤 4：观察三处现象

| 观察点 | 预期现象 |
|---|---|
| 看板「状态」栏 | 先显示「下发中…」，然后变成「参数已生效 · r-xxx」 |
| 模拟器终端 B | 打印 `params -> {...}, accepted=True` |
| 看板「事件日志」 | 出现 `INFO PARAM_SENT` 和 `INFO PARAM_ACK` 两条 |

### 步骤 5：验证 retain（设备重启后自动恢复参数）

这是 MQTT `retain=true` 的关键特性，面试加分点：

1. 保持服务端运行，**停掉模拟器**（Ctrl+C）
2. 重新启动模拟器（同样命令）
3. **不要**在下发参数，观察模拟器终端

预期：连接后立刻打印 `params -> {...'kp': 5.0...}, accepted=True`——说明设备重启自动拿到了最后一组参数。

### 步骤 6：验证越界参数被拒（可选）

用 curl 或 Postman 发一个越界请求：

```powershell
curl -X POST http://localhost:3000/api/devices/SIM-001/params -H "Content-Type: application/json" -d "{\"params\":{\"kp\":2.5,\"ki\":0.12,\"kd\":0.4,\"target\":0,\"rateHz\":99}}"
```

预期：HTTP 400，返回 `{"ok":false,"error":"rateHz out of range"}`，事件日志出现 `WARN PARAM_REJECTED`。

## 交付要求

1. 把步骤 4～6 的**实际现象**贴给我（截图或文字都行）
2. 如果发现 bug，贴完整报错 + 复现步骤，我帮你定位
3. 全部通过后自行 `git commit`，提交信息用 `test: verify params downlink`
4. 卡住随时问，别硬耗

## 已知环境坑

- `paho-mqtt` 在本机代理下装不上（连国内镜像也 502），需你本地代理软件开着
- 之前用临时 Node 脚本验过故障注入，但参数下发要验设备端 ACK 逻辑，**必须用真模拟器**
