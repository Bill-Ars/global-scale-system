# Imagem base: Linux (Alpine) com Node.js 20
FROM node:20-alpine

WORKDIR /app

# 1) Copia primeiro só o package.json e instala as dependências (Express).
#    Assim o Docker guarda esta camada em cache e só reinstala se o package.json mudar.
COPY package.json .
RUN npm install --omit=dev

# 2) Copia o código
COPY *.js .

EXPOSE 3000
CMD ["node", "server.js"]
