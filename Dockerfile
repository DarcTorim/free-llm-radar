FROM node:22-alpine
# bash — локальные команды агента, openssh-client — SSH к хостам, sshpass — вход по паролю
# docker-cli — инструмент docker для контейнеров этого сервера (нужно смонтировать /var/run/docker.sock)
RUN apk add --no-cache bash openssh-client sshpass curl jq docker-cli docker-cli-compose tzdata
WORKDIR /app
COPY package.json ./
COPY src ./src
COPY public ./public
ENV PORT=8787 DATA_DIR=/data NODE_ENV=production
VOLUME /data
EXPOSE 8787
CMD ["node", "src/server.js"]
