# 同步公开课程快照

## 本机运行

需要 Node.js 18 或更高版本。在项目根目录执行下面一行，按提示输入 JCourse Key，即可试跑。输入时密钥不会回显。

```sh
bash -c 'read -rsp "JCourse Key: " JCOURSE_KEY && echo && export JCOURSE_KEY && exec node scripts/sync-snapshot.mjs --dry-run'
```

正式同步前，在环境中设置 `JCOURSE_KEY`、`CF_ACCOUNT_ID`、`CF_API_TOKEN` 和 `CF_KV_NAMESPACE_ID`。填写 Worker 的 `YUANKE_SNAPSHOT` 所绑定的命名空间 ID，并给令牌授予该账号的 Workers KV Storage 写权限。

```sh
node scripts/sync-snapshot.mjs
```

脚本串行拉取公开课程摘要及 Course+ 最新学期目录。北京时间 11:45 至 12:25（含首尾分钟）自动跳过，手动运行时可加 `--force` 覆盖。它仅上传 SHA-256 有变化的数据键，最后写入 `meta`。全部相同时，本次 KV 写入次数为零。

`--dry-run` 只拉取数据并报告课程数和待上传键数。正式发布成功后，哈希保存在当前目录的 `.yuanke-sync-state.json`，可用 `STATE_FILE` 指定其他路径。中断后使用同一状态文件重跑，脚本会根据旁边的 `.pending` 文件重传未确认的键。

## 阿里云 2 核 2 GB 部署

在已安装 Node.js 18+ 和 systemd 的服务器上，从项目根目录执行。只需复制一个脚本，无需安装 npm 包。

```sh
id yuanke-sync >/dev/null 2>&1 || sudo useradd --system --no-create-home --shell /sbin/nologin yuanke-sync
sudo install -d -m 755 /opt/yuanke-sync
sudo install -m 644 scripts/sync-snapshot.mjs /opt/yuanke-sync/
sudo install -d -m 700 -o yuanke-sync /opt/yuanke-sync/state
sudo touch /opt/yuanke-sync/sync.env
sudo chmod 600 /opt/yuanke-sync/sync.env
sudoedit /opt/yuanke-sync/sync.env
```

在 `sync.env` 中填写下列变量。密钥由 systemd 从这个文件载入。

```ini
JCOURSE_KEY=你的JCourse密钥
CF_ACCOUNT_ID=你的账号ID
CF_API_TOKEN=你的KV写入令牌
CF_KV_NAMESPACE_ID=你的命名空间ID
STATE_FILE=/opt/yuanke-sync/state/.yuanke-sync-state.json
```

创建 `/etc/systemd/system/yuanke-sync.service`。示例使用系统安装的 `/usr/bin/node`，其他安装位置请填写服务用户可执行的绝对路径。

```ini
[Unit]
Description=Yuanke course snapshot sync
Wants=network-online.target
After=network-online.target

[Service]
Type=oneshot
User=yuanke-sync
WorkingDirectory=/opt/yuanke-sync
EnvironmentFile=/opt/yuanke-sync/sync.env
ExecStart=/usr/bin/node /opt/yuanke-sync/sync-snapshot.mjs
```

创建 `/etc/systemd/system/yuanke-sync.timer`，每天北京时间 03:15 同步。显式指定时区，服务器使用 UTC 时也会按北京时间触发。

```ini
[Unit]
Description=Daily Yuanke course snapshot sync

[Timer]
OnCalendar=*-*-* 03:15:00 Asia/Shanghai
Persistent=true

[Install]
WantedBy=timers.target
```

启动定时器，执行首次同步并查看结果。以后手动同步也可用同一条 `systemctl start` 命令，以免与定时任务并发写入。

```sh
sudo systemctl daemon-reload
sudo systemctl enable --now yuanke-sync.timer
sudo systemctl start yuanke-sync.service
systemctl list-timers yuanke-sync.timer
sudo journalctl -u yuanke-sync.service -n 20 --no-pager
```
