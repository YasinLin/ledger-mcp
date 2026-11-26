# Ledger 远程部署

本目录提供三种部署方式：直接 Node + OpenRC/systemd、Docker Compose、Nginx HTTPS 反向代理。

## 0. 准备 token

```sh
export LEDGER_AUTH_TOKEN=$(openssl rand -hex 32)
echo "LEDGER_AUTH_TOKEN=$LEDGER_AUTH_TOKEN" > /etc/ledger-mcp.env
chmod 600 /etc/ledger-mcp.env
```

## 1. 直接部署（宿主机已有 Node）

```sh
mkdir -p /opt/ledger-mcp
tar xzf ledger-mcp-deploy.tar.gz -C /opt/ledger-mcp
cd /opt/ledger-mcp
npm ci
npm run build
mkdir -p data
```

Alpine 安装依赖：

```sh
apk add --no-cache nodejs npm python3 make g++
```

启动（前台验证）：

```sh
set -a; . /etc/ledger-mcp.env; set +a
LEDGER_TRANSPORT=http LEDGER_HTTP_PORT=3000 node /opt/ledger-mcp/dist/index.js
```

systemd（Ubuntu/Debian）：

```sh
cp deploy/ledger.service /etc/systemd/system/ledger.service
systemctl daemon-reload
systemctl enable --now ledger
systemctl status ledger
```

OpenRC（Alpine）可使用等价脚本：

```sh
cat > /etc/init.d/ledger <<'EOF'
#!/sbin/openrc-run
name="ledger-mcp"
command="/usr/bin/node"
command_args="/opt/ledger-mcp/dist/index.js"
command_background=true
pidfile="/run/ledger.pid"
depend() { need net; }
EOF
chmod +x /etc/init.d/ledger
rc-update add ledger default
rc-service ledger start
```

## 2. Docker Compose

```sh
cd /opt/ledger-mcp
set -a; . /etc/ledger-mcp.env; set +a
docker compose up -d --build
docker compose logs -f
```

 compose 默认把端口绑定到 `127.0.0.1:3000:3000`，适合 Nginx 前置。若单独暴露，请改为 `3000:3000` 并配合防火墙。

## 3. Nginx HTTPS

```sh
cp deploy/nginx.conf /etc/nginx/conf.d/ledger.conf
# 修改 server_name / ssl_certificate / ssl_certificate_key
nginx -t && systemctl reload nginx
```

HTTPS 地址：

```text
https://ledger.example.com/mcp?token=<TOKEN>
https://ledger.example.com/dashboard?token=<TOKEN>
https://ledger.example.com/share?token=<TOKEN>
https://ledger.example.com/health
```

## 4. 客户端配置

### OpenCode V2 远程

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "mcp": {
    "servers": {
      "ledger": {
        "type": "remote",
        "url": "https://ledger.example.com/mcp?token=<TOKEN>",
        "oauth": false,
        "codemode": false,
        "pool": true,
      },
    },
  },
}
```

### Claude Code

```sh
claude mcp add --transport http ledger 'https://ledger.example.com/mcp?token=<TOKEN>'
```

### 通用客户端

```json
{"mcpServers":{"ledger":{"url":"https://ledger.example.com/mcp?token=<TOKEN>"}}}
```

也可以直接打开 `/share?token=<TOKEN>` 页面复制配置。

## 5. 验证

```sh
wget -qO- https://ledger.example.com/health
wget -S -O- https://ledger.example.com/api/dashboard 2>&1 | head -5   # 期望 401
wget -qO- --header="Authorization: Bearer $LEDGER_AUTH_TOKEN" https://ledger.example.com/api/schemas
opencode mcp list
```

## 6. 备份

SQLite 数据目录为 `/opt/ledger-mcp/data`。

```sh
sqlite3 /opt/ledger-mcp/data/ledger.db ".backup /backup/ledger-$(date +%F).db"
```

Docker 部署：

```sh
docker compose exec ledger sqlite3 /data/ledger.db ".backup /data/backup.db"
docker cp <container>:/data/backup.db ./backup.db
```

恢复前先停服务，替换 `ledger.db` 后重启。

## 7. 安全清单

- 必须设置 `LEDGER_AUTH_TOKEN`；
- 公网必须 HTTPS；
- Nginx 限制来源 IP（如只允许公司网段）；
- token 不放代码仓库，不放公开日志；
- 定期备份数据库并验证可恢复；
- `/health` 不绕过 Nginx 的 IP 限制时可按需要单独放行。
