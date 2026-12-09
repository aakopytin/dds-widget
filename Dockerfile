FROM node:22-alpine

WORKDIR /app

# Зависимости ставим отдельным слоем — пересборка при правке кода не тащит npm заново
COPY package.json ./
RUN npm install --omit=dev --no-audit --no-fund

# Остальной код
COPY api ./api
COPY lib ./lib
COPY widgets ./widgets
COPY sources ./sources
COPY statements ./statements
COPY server.js ./

ENV NODE_ENV=production
ENV PORT=3000
EXPOSE 3000

CMD ["node", "server.js"]
