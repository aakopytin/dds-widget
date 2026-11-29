FROM node:22-alpine

WORKDIR /app

# Зависимостей нет — копируем только код
COPY package.json ./
COPY api ./api
COPY lib ./lib
COPY widgets ./widgets
COPY sources ./sources
COPY server.js ./

ENV NODE_ENV=production
ENV PORT=3000
EXPOSE 3000

CMD ["node", "server.js"]
