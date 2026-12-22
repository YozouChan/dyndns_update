FROM node:24-alpine

WORKDIR /app
ENV NODE_ENV=production

COPY package.json package-lock.json ./
RUN npm ci --omit=dev

# Settings are passed as environment variables, so the API key never becomes part of the image
COPY index.js ./

USER node
CMD ["node", "index.js"]
