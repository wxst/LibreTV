FROM node:22-alpine

LABEL maintainer="LibreTV Team"
LABEL description="LibreTV - 免费在线视频搜索与观看平台"

# 设置环境变量
ENV PORT=8080
ENV CORS_ORIGIN=
ENV DEBUG=false
ENV REQUEST_TIMEOUT=8000
ENV MAX_RETRIES=2
ENV CACHE_MAX_AGE=1d
ENV PROXY_URL=

# 设置工作目录
WORKDIR /app

# 可选出站代理支持：设置 PROXY_URL 后通过 proxychains-ng 转发容器内请求
RUN apk add --no-cache proxychains-ng

# 零运行时依赖：仅复制运行时所需源码与静态资源，无需 npm ci 或 node_modules
COPY --chown=node:node server.mjs docker-entrypoint.sh package.json VERSION.txt robots.txt manifest.json service-worker.js ./
COPY --chown=node:node index.html player.html diagnostics.html about.html cast.html watch.html offline.html ./
COPY --chown=node:node server-api ./server-api
COPY --chown=node:node css ./css
COPY --chown=node:node js ./js
COPY --chown=node:node libs ./libs
COPY --chown=node:node image ./image
COPY --chown=node:node download ./download

# 以非 root 用户运行
USER node

# 暴露端口
EXPOSE 8080

# 健康检查（/robots.txt 在 STEALTH_MODE=1 下同样可用）
HEALTHCHECK --interval=30s --timeout=10s --start-period=40s --retries=3 \
  CMD node -e "const http = require('node:http'); http.get('http://127.0.0.1:' + (process.env.PORT || 8080) + '/robots.txt', (res) => { res.resume(); process.exit(res.statusCode === 200 ? 0 : 1); }).on('error', () => process.exit(1));"

# 启动应用
CMD ["sh", "docker-entrypoint.sh"]
