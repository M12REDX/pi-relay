# pi-relay

自托管的 **专用 WebSocket 中继**，把本机（或内网）运行的 Pi Roam HTTP 服务安全地暴露到你自己的公网服务器上。

> 不是通用内网穿透：客户端**写死**只转发到本机 `127.0.0.1:8799`，服务端只接受白名单里的 `Host`，并强制 TLS + 共享密钥认证。适合“我有一台云服务器 + 想让 Pi 从外网打开”的场景。

## 工作原理

```
浏览器 ──HTTPS/WSS──▶  公网服务器 :443  (pi-relay server, Node)
                          │
                          │  常驻 WebSocket 控制通道
                          │  (客户端主动外连，wss://<host>/__pi_relay/connect?token=…)
                          ▼
                     你的电脑  (pi-relay client, Node，零依赖)
                          │  http / 原始 TCP
                          ▼
                     127.0.0.1:8799  (Pi Roam)
```

- **HTTP 请求**：服务端把方法、路径、请求头、body（base64）打包成 JSON 经 WebSocket 发给客户端；客户端本地请求 Pi，把响应头与响应体分块（`response-start` / `response-chunk` / `response-end`）流式回传，SSE 和大响应不卡。
- **WebSocket（如 Pi 的 `/chord`）**：服务端收到浏览器 Upgrade 后发 `ws-open`；客户端用原始 TCP 连到本机 Pi 并把握手请求原样发出（保留 `Sec-WebSocket-Key` / 子协议），`101` 后原始字节双向透传。
- **保活与重连**：服务端每 15s 发 WS ping，无回应即 `terminate()` 清掉死连接；客户端每 15s 发应用层 `{type:"ping"}`（服务端回 `pong`），45s 没收到任何消息就主动断开重连。重连是指数退避（1s→2s→…→15s）加抖动；建连 15s 超时算失败直接重试。

## 目录

```
server/server.mjs        服务端（HTTP/HTTPS 中继，只依赖 ws）
server/install.sh        服务器端安装 / 更新脚本（幂等，systemd）
server/setup-tls.sh      Let's Encrypt 证书签发与安装（域名或公网 IP）
server/pi-relay.service  systemd 单元
server/.env.example      服务端配置示例
client/client.mjs        客户端（零依赖，Node >= 22 内置 WebSocket）
client/run.cmd           守护循环：找 node 并运行 client.mjs，退出 6s 后重启
client/run-hidden.vbs    Windows 隐藏窗口启动
client/install.ps1       Windows 安装 / 更新：复制文件、写配置、注册登录自启任务
client/config.example.json
```

## 安全设计

- **强制 HTTPS**：有证书时，`:80` 只保留 ACME 验证文件和 308 跳转；业务与 WebSocket 都走 `:443`。默认只接受白名单 **`Host`** 的请求，其他 403；`ALLOWED_HOSTS` 为空时服务端拒绝启动（除非显式设 `ALLOW_ANY_HOST=1`）。
- **共享密钥**：客户端连接需要 `?token=<TOKEN>`（32 字节以上十六进制），服务端用 `crypto.timingSafeEqual` 比较。没有客户端在线时对外返回 503。
- **最小暴露面**：服务端以系统用户 `pi-relay` 运行，仅保留 `CAP_NET_BIND_SERVICE`；`.env` 600，私钥 640。`/__pi_relay/*` 路径不转发；`/__pi_relay/healthz` 只允许本机回环访问，其他 404。客户端只连 `127.0.0.1:<localPort>`，无法被服务端指挥访问别处。请求体上限 64MB，普通请求 120s 超时（收到响应头后转流式不再计时）。
- **崩溃自愈**：服务端未捕获异常记录后退出，由 systemd `Restart=always` 拉起；客户端任何异常只记日志不退出，进程真退出了由 `run.cmd` 6 秒后重启。

## 部署

### 0. 准备

- 一台有公网 IP 的 Linux 服务器（systemd + Node.js ≥ 18）
- 运行 Pi 的电脑（Windows / macOS / Linux，Node.js ≥ 22；Pi Roam 自带的 node 也可以）
- 一个解析到服务器的域名，或直接用公网 IP 申请 Let's Encrypt 短效证书

### 1. 服务端（服务器，二选一）

**脚本（推荐）**：

```bash
git clone <本仓库> ~/pi-relay && cd ~/pi-relay
sudo server/install.sh --host relay.example.com    # 或你的公网 IP；首次会生成随机 TOKEN 写入 /opt/pi-relay/.env
```

脚本做的事：拷 `server.mjs` 到 `/opt/pi-relay`、装 `ws`（已有则跳过）、首次生成 `.env`（已有则保留）、建 `pi-relay` 系统用户、按当前 node 路径写 systemd 单元并启动。升级时再跑一次同样的命令即可（`.env`、证书、数据不动）。

**手工**：`cp server/server.mjs /opt/pi-relay/`、在该目录 `npm install ws@^8.23.4 --omit=dev`、按 `server/.env.example` 写 `/opt/pi-relay/.env`（`TOKEN=$(openssl rand -hex 32)`，`ALLOWED_HOSTS=<host>`）、装 `server/pi-relay.service` 到 `/etc/systemd/system/` 并 `systemctl enable --now pi-relay`。

在云安全组放行 **TCP 80 和 443**。

### 2. HTTPS 证书

```bash
sudo server/setup-tls.sh relay.example.com     # 域名：普通 90 天证书
sudo server/setup-tls.sh 203.0.113.10          # 公网 IP：Let's Encrypt 短效 IP 证书（6 天，自动续）
```

脚本用 acme.sh 的 webroot 模式（`/opt/pi-relay/acme`，由中继在 80 端口提供 `/.well-known/acme-challenge/*`），签发后安装到 `/opt/pi-relay/certs/` 并重启中继。续期由 acme.sh 的 cron 完成，无需停服务。

acme.sh 没装的话先装：

```bash
git clone --depth 1 https://github.com/acmesh-official/acme.sh.git /opt/acme.sh
cd /opt/acme.sh && ./acme.sh --install
```

（国内机器 `github.com` 慢时可以改用 `https://gitee.com/neilpang/acme.sh.git`；不要用 `get.acme.sh`，它要拉 raw.githubusercontent.com。）

### 3. 客户端（运行 Pi 的电脑）

**Windows（推荐）**：

```powershell
cd pi-relay\client
powershell -ExecutionPolicy Bypass -File .\install.ps1 `
  -ServerUrl wss://relay.example.com/__pi_relay/connect `
  -Token <服务端 .env 里的 TOKEN>
```

默认装到 `%LOCALAPPDATA%\pi-relay`，写 `config.json`，注册登录自启任务 `PiRelay` 并立即启动。**客户端零依赖**，不需要 `npm install`。`run.cmd` 每次启动会依次找：PATH 里的 `node` → `%LOCALAPPDATA%\Programs\nodejs\node.exe` → `%ProgramFiles%\nodejs\node.exe` → Pi Roam 自带的 node（`%LOCALAPPDATA%\Pi\install\pi-roam\*\node\bin\node.exe`）。所以全局 node 被卸载也不影响，只要 Pi 还在。

**Linux / macOS**：把 `client.mjs` 和 `config.json` 放一个目录，`node client.mjs`，配 systemd / launchd / pm2 守护即可。

### 4. 打通 Pi 的 Host 白名单

Pi Roam 只接受本机回环地址或 **Settings → Public address** 中的 Host（防 DNS rebinding），且公网主机名一律按 `https://<host>` 生成 CSP 与 cookie。把 `relay.example.com`（或你的 IP）加入 Pi 的 Public address，然后访问：

```
https://relay.example.com
```

`:80` 会自动 308 跳转到 `:443`。

## 配置项

### 服务端（`/opt/pi-relay/.env`）

| 变量 | 默认 | 说明 |
| --- | --- | --- |
| `PORT` | `80` | HTTP 监听端口（有证书时仅做 ACME 验证 + 健康检查 + 跳转 HTTPS） |
| `TOKEN` | 必填 | 客户端共享密钥，至少 32 字符 |
| `ALLOWED_HOSTS` | 必填 | 逗号分隔的 `Host` 白名单 |
| `ALLOW_ANY_HOST` | 空 | 设为 `1` 时允许空 `ALLOWED_HOSTS` 接受任意 Host（不推荐） |
| `ACME_DIR` | `/opt/pi-relay/acme` | ACME HTTP-01 webroot |
| `TLS_CERT` | `/opt/pi-relay/certs/fullchain.pem` | 证书链（PEM） |
| `TLS_KEY` | `/opt/pi-relay/certs/key.pem` | 私钥（PEM） |
| `REDIRECT_HTTP` | `1` | `0` 关闭 80→443 跳转（有证书时 80 仍可直连中继） |

### 客户端（`config.json`）

| 字段 | 说明 |
| --- | --- |
| `url` | 服务端控制通道地址：`wss://<host>/__pi_relay/connect`（本地调试可 `ws://`） |
| `token` | 与服务端 `TOKEN` 相同 |
| `localPort` | 本地目标端口，默认 8799（Pi） |
| `logFile` | 可选，日志文件路径，默认同目录 `client.log`（2MB 轮转） |

配置文件路径也可用环境变量 `PI_RELAY_CONFIG` 或命令行第一个参数指定。

> `config.json`、`.env`、证书、日志均已加入 `.gitignore`，请勿提交。

## 维护

```bash
# 升级服务端：拉仓库后重跑安装脚本（保留 .env 与证书）
cd ~/pi-relay && git pull && sudo server/install.sh

# 升级客户端（Windows）：重跑 install.ps1，或在原目录覆盖 client.mjs 后重启任务
powershell -ExecutionPolicy Bypass -File .\install.ps1 -ServerUrl wss://<host>/__pi_relay/connect -Token <TOKEN>

# 健康检查（在服务器本机）
curl -s  http://127.0.0.1/__pi_relay/healthz          # {"ok":true,"clients":1,"tls":true,"uptime":123}
curl -sk https://127.0.0.1/__pi_relay/healthz         # 同上（不存在证书告警）

# 日志
journalctl -u pi-relay -f                              # 服务端（连接/断开/错误）
tail -f "$LOCALAPPDATA/pi-relay/client.log"            # 客户端（连接/重连/心跳/本地错误）
tail -n 20 "$LOCALAPPDATA/pi-relay/stdout.log"         # run.cmd 的启动失败信息（如找不到 node）

# 计划任务
Get-ScheduledTask PiRelay | Format-List State
Start-ScheduledTask PiRelay                            # 手动拉起
```

## 排错

| 现象 | 可能原因与处理 |
| --- | --- |
| 503 `no tunnel client connected` | 客户端离线：看 `client.log` 与 `stdout.log`；`Get-ScheduledTask PiRelay` 看任务；`Start-ScheduledTask PiRelay` 重拉起 |
| `client.log` 一直 `connecting` 或 `socket error` | token 不对（对照服务端 `.env` 的 TOKEN）、域名/端口不通、服务器安全组没放行 443 |
| `stdout.log` 写「no node.exe found」 | 机器上没有任何 Node.js 22+，且 Pi Roam 不在默认位置；装 Node.js 或让 Pi 自带 node 可用。脚本每 30 秒重试一次 |
| 403 `Forbidden` | 浏览器 `Host` 不在 `ALLOWED_HOSTS`，或 Pi 的 Public address 未加该主机名 |
| 打开空白页 | 用 `http://` 访问了公网主机名：Pi 会把公网主机当 https 来源生成 CSP，脚本被拦。务必用 `https://` |
| 401 / 证书错误 | 证书没装或过期：`ls -l /opt/pi-relay/certs`、`journalctl -u pi-relay -n 30`；重跑 `server/setup-tls.sh` |
| 服务端起不来 | `journalctl -u pi-relay -n 30`：多半是 `.env` 缺 `TOKEN`（≥32 字符）或 `ALLOWED_HOSTS` 为空，或 80/443 被占 |

## 限制

- 一次主要服务一个客户端（多个连接时取最新连上的那个）。
- HTTP 请求体整包读入后发送（上限 64MB），适合 Pi 的页面/API/文件传输，不是为超大上传/下载优化的通用代理。
- 控制通道基于 WebSocket 文本消息 + base64，带宽效率略低于原生 TCP 隧道；优点是只依赖 443 端口和标准 HTTPS，客户端主动外连、无需公网入站。

## License

[MIT](LICENSE)
