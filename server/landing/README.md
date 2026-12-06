# 源课根域名主页

1. 备案通过后，在 `index.html` 页脚的两处注释下填入核准的完整备案号。工信部备案号保留查询链接，公安备案号使用公安备案平台提供的查询链接。
2. 将填好备案号的 `index.html` 放在 Caddy 可读取的目录，例如 `/srv/yuanke/landing/`。
3. 根域名具备上线条件后，将以下站点块添加到服务器现用的 Caddyfile，保留其他站点配置。

```caddyfile
yuanke-app.xyz {
    root * /srv/yuanke/landing
    file_server
}
```

按服务器的实际配置路径运行 `caddy validate --config /etc/caddy/Caddyfile`，通过后运行 `systemctl reload caddy`。打开根域名检查网页版、GitHub 及两处备案查询链接。
