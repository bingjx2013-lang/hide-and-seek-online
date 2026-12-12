# 部署说明（云端固定地址）

启动：`node server.js`，端口读 `PORT` 环境变量（默认 8080）。
Web 页面在同目录 `web/`，无需额外构建。

- Render：Build `npm install`，Start `node server.js`，端口自动注入。
- Docker：`docker build -t hideseek . && docker run -p 8080:8080 hideseek`
