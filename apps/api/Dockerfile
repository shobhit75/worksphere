FROM node:20-alpine AS build
WORKDIR /app
COPY apps/api/package.json ./
RUN npm install
COPY apps/api/tsconfig.json ./
COPY apps/api/src ./src
COPY apps/api/migrations ./migrations
RUN npx tsc

FROM node:20-alpine
WORKDIR /app
ENV NODE_ENV=production
COPY apps/api/package.json ./
RUN npm install --omit=dev
COPY --from=build /app/dist ./dist
COPY apps/api/migrations ./migrations
EXPOSE 4000
CMD ["node", "dist/index.js"]
