# pi-relay

一个自托管的 **专用 WebSocket 中继**，把本机（或内网）运行的 Pi Roam HTTP 服务安全地暴露到你自己的公网服务器上。

> 不是通用内网穿透：客户端**写死**只转发到本机 `127.0.0.1:8799`，服务端只接受白名单里的 `Host`，并强制 TLS + 共享密钥认证。适合“我有一台云服务器 + 想让 Pi 从外网打开”的场景。

## 工作原理

```
浏览器 ──HTTPS/WSS──▶  公网服务器 :443  (pi-relay server, Node)
                          │
                          │  常驻 WebSocket 控制通道
                          │  (客户端主动外连，wss://<host>/__pi_relay/connect?token=…)
                          ▼
                     你的电脑  (pi-relay client, Node)
                          │  http / 原始 TCP
                          ▼
                     127.0.0.1:8799  (Pi Roam)
```

- **HTTP 请求**：服务端把请求方法、路径、请求头、body（base64）打包成 JSON 经 WebSocket 发给客户端；客户端本地请求 Pi，把响应头与响应体分块（`response-start` / `response-chunk` / `response-end`）流式回传 —— SSE 和大响应不会整包卡住。
- **WebSocket（如 Pi 的 `/chord`）**：服务端收到浏览器 Upgrade 后发 `ws-open`；客户端用**原始 TCP 连接**连到本机 Pi 并把浏览器的握手请求原样发出（保留 `Sec-WebSocket-Key`、`Sec-WebSocket-Protocol` 等），把收到的 `101` 响应头回传，之后双向原始字节透传。因此任何 WebSocket 子协议/帧格式都透明支持。
- **重连与保活**：服务端每 15s 发 WS ping，无 pong 即 `terminate()` 清掉死连接；客户端断线指数退避重连（1s→15s），45s 无 pong 主动断开重连。

## 安全设计

- **强制 HTTPS**：配置证书后，`:80` 只保留 ACME 验证文件和 308 跳转；业务与 WebSocket 都走 `:443`。默认只接受白名单 **`Host`** 的请求（防 DNS rebinding / Host 混淆），其他返回 403。
- **共享密钥**：客户端连接需要 `?token=<TOKEN>`（建议 `openssl rand -hex 32`），服务端用 `crypto.timingSafeEqual` 比较。没有客户端在线时对外返回 503。
- **最小暴露面**：
  - 服务端以系统用户 `pi-relay` 运行，仅保留 `CAP_NET_BIND_SERVICE` 绑定 80/443 的权限（非 root）；`.env` 与私钥权限 600/640。
  - `/__pi_relay/*` 路径不转发；`/__pi_relay/healthz` 只允许本机回环访问。
  - 客户端只连 `127.0.0.1:<localPort>`，无法被服务端指示访问其他主机/端口。
  - 请求体上限 64MB，普通请求 120s 超时（收到响应头后转为流式不再计时）。
- **不存业务数据**：中继不落盘任何请求/响应内容，也不做缓存。

## 目录结构

```
server/server.mjs        服务端（HTTP/HTTPS 中继）
server/pi-relay.service  systemd 单元
server/.env.example      服务端配置示例
client/client.mjs        客户端（Windows / macOS / Linux 均可运行）
client/config.example.json
client/run.cmd           循环守护（崩了 5 秒后重启）
client/run-hidden.vbs    Windows 隐藏窗口启动
client/install-task.ps1  注册登录自启计划任务 PiRelay
```

## 部署

### 0. 准备

- 一台有公网 IP 的服务器（Linux + systemd + Node.js ≥ 18）
- 一台运行 Pi 的电脑（这里以 Windows 为例），Pi 默认监听 `127.0.0.1:8799`
- 一个解析到服务器的域名（或直接用 IP 申请 Let's Encrypt 短效证书，见下）

### 1. 服务端（服务器）

```bash
# 代码放到 /opt/pi-relay，并安装唯一依赖 ws
mkdir -p /opt/pi-relay && cd /opt/pi-relay
cp /path/to/pi-relay/server/server.mjs .
npm init -y >/dev/null && npm install ws@^8.23.4 --omit=dev

# 配置：生成 token，填写允许的 Host
cat > /opt/pi-relay/.env <<EOF
PORT=80
TOKEN=$(openssl rand -hex 32)
ALLOWED_HOSTS=relay.example.com
EOF
chmod 600 /opt/pi-relay/.env

# 非特权用户 + systemd
useradd --system --no-create-home --shell /usr/sbin/nologin pi-relay
cp /path/to/pi-relay/server/pi-relay.service /etc/systemd/system/
chown -R pi-relay:pi-relay /opt/pi-relay
systemctl daemon-reload && systemctl enable --now pi-relay
```

记得在云厂商安全组放行 **TCP 80 和 443**。

### 2. HTTPS 证书

中继从 `TLS_CERT` / `TLS_KEY`（默认 `/opt/pi-relay/certs/fullchain.pem`、`key.pem`）读取证书；两个文件都存在时自动开启 443 与 80→443 跳转。用 [acme.sh](https://github.com/acmesh-official/acme.sh) 签发：

**有域名：**

```bash
acme.sh --issue --server letsencrypt -d relay.example.com --webroot /opt/pi-relay/acme
acme.sh --install-cert -d relay.example.com \
  --fullchain-file /opt/pi-relay/certs/fullchain.pem \
  --key-file /opt/pi-relay/certs/key.pem \
  --reloadcmd "chown pi-relay:pi-relay /opt/pi-relay/certs/* && chmod 640 /opt/pi-relay/certs/key.pem && systemctl restart pi-relay"
```

**只有 IP（Let's Encrypt 短效证书，6 天有效，需自动续期）：**

```bash
mkdir -p /opt/pi-relay/acme /opt/pi-relay/certs && chown -R pi-relay:pi-relay /opt/pi-relay/acme /opt/pi-relay/certs
acme.sh --issue --server letsencrypt -d <你的公网IP> --webroot /opt/pi-relay/acme --cert-profile shortlived
acme.sh --install-cert -d <你的公网IP> --ecc \
  --fullchain-file /opt/pi-relay/certs/fullchain.pem \
  --key-file /opt/pi-relay/certs/key.pem \
  --reloadcmd "chown pi-relay:pi-relay /opt/pi-relay/certs/* && chmod 640 /opt/pi-relay/certs/key.pem && systemctl restart pi-relay"
```

acme.sh 安装后会自带 cron 定时任务（每天多次检查，按 ARI 窗口续期）。webroot 验证文件由中继的 `/.well-known/acme-challenge/*` 处理器从 `ACME_DIR/.well-known/acme-challenge/` 提供，无需停服务。

### 3. 客户端（运行 Pi 的电脑）

```powershell
# 复制 client 目录到运行目录，例如 %LOCALAPPDATA%\pi-relay 或 ~/.pi/relay
cd ~\.pi\relay
npm init -y ; npm install ws@^8.23.4 --omit=dev

# 复制 client.mjs / run.cmd / run-hidden.vbs，写配置：
@'
{
  "url": "wss://relay.example.com/__pi_relay/connect",
  "token": "<与服务端 .env 里的 TOKEN 相同>",
  "localPort": 8799
}
'@ | Set-Content -Encoding utf8 config.json

# 注册登录自启并立即启动
powershell -ExecutionPolicy Bypass -File .\install-task.ps1
```

Linux/macOS 也可以直接 `node client.mjs`（配合 systemd / launchd / pm2 守护）。

### 4. 打通 Pi 的 Host 白名单

Pi Roam 只接受本机回环地址或 **Settings → Public address** 中配置的 Host（防 DNS rebinding），且公网主机名一律按 `https://<host>` 生成 CSP 与链接。因此请把 `relay.example.com`（或你的 IP）加入 Pi 的 Public address，然后访问：

```
https://relay.example.com
```

`:80` 会自动 308 跳转到 `:443`。

## 配置项

### 服务端（`/opt/pi-relay/.env`）

| 变量 | 默认 | 说明 |
| --- | --- | --- |
| `PORT` | `80` | HTTP 监听端口（有证书时仅做 ACME 验证 + 跳转 HTTPS） |
| `TOKEN` | 必填 | 客户端共享密钥，至少 32 字符 |
| `ALLOWED_HOSTS` | 空=任意 | 逗号分隔的 `Host` 白名单，强烈建议设置 |
| `ACME_DIR` | `/opt/pi-relay/acme` | ACME HTTP-01 webroot |
| `TLS_CERT` | `/opt/pi-relay/certs/fullchain.pem` | 证书链（PEM） |
| `TLS_KEY` | `/opt/pi-relay/certs/key.pem` | 私钥（PEM） |
| `REDIRECT_HTTP` | `1` | `0` 关闭 80→443 跳转（有证书时 80 仍可直连中继） |

### 客户端（`config.json`）

| 字段 | 说明 |
| --- | --- |
| `url` | 服务端控制通道地址：`wss://<host>/__pi_relay/connect`（本地调试可 `ws://`） |
| `token` | 与服务端 `TOKEN` 相同 |
| `localPort` | 本地目标端口，默认 Pi 的 `8799` |
| `logFile` | 可选，日志文件路径，默认 `client.log`（2MB 轮转） |

> `config.json`、`.env`、证书、日志均已加入 `.gitignore`，请勿提交。

## 健康检查与排错

```bash
# 服务器本机查看在线客户端数与运行时间
curl -s http://127.0.0.1/__pi_relay/healthz     # {"ok":true,"clients":1,"uptime":123}

journalctl -u pi-relay -f                        # 服务端日志
tail -f ~/.pi/relay/client.log                   # 客户端日志
```

| 现象 | 可能原因 |
| --- | --- |
| 503 `no tunnel client connected` | 客户端未连上/离线，检查 `client.log` 与 token |
| 403 `Forbidden` | 浏览器 `Host` 不在 `ALLOWED_HOSTS`，或 Pi 的 Public address 未加该主机名 |
| 打开空白页 | 用 `http://` 访问了公网主机名：Pi 会把公网主机当作 https 来源生成 CSP，脚本会被浏览器拦截。务必用 `https://` |
| 401 / 证书错误 | 证书未安装或过期；`ls /opt/pi-relay/certs`、`journalctl -u pi-relay` |

## 限制

- 一次主要服务一个客户端（多个连接时取最新连上的那个）。
- HTTP 请求体整包读入后发送（上限 64MB），适合 Pi 的页面/API/文件传输，不是为超大上传/下载优化的通用代理。
- 控制通道基于 WebSocket 文本消息 + base64，带宽效率略低于原生 TCP 隧道；优点是只依赖 443 端口和标准 HTTPS，客户端主动外连、无需公网入站。

## License

[MIT](LICENSE)
