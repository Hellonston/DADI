FROM node:22-slim
WORKDIR /app
COPY package*.json ./
RUN npm ci
COPY . .
RUN npx tsc && npm prune --omit=dev
ENV PORT=8787 DADI_DATA_DIR=/data
EXPOSE 8787
CMD ["node", "dist/server.js"]
