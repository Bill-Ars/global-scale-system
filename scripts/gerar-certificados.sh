#!/bin/sh
# ============================================================
# Gera a Autoridade Certificadora (CA) própria do Global-Scale System,
# um certificado TLS por nó e o par de chaves RSA dos tokens JWT.
# Correr de novo apaga e recria tudo (ex.: dentro de um contentor alpine/openssl).
# ============================================================
set -e
D="${1:-$(dirname "$0")/../certs}"   # pasta de destino (por omissão ./certs)
T="$(mktemp -d)"                       # ficheiros temporários (CSR, extensões)
mkdir -p "$D" && cd "$D"

# 1) CA raiz (válida 2 anos) — quem confia nela confia em todos os nós
openssl req -x509 -newkey rsa:4096 -sha256 -days 730 -nodes \
  -keyout ca.key -out ca.crt -subj "/C=MZ/L=Maputo/O=Global Scale Corporation/CN=GSC Root CA" 2>/dev/null

# 2) Um certificado por nó: nome DNS + IP fixo (SAN = Subject Alternative Name)
emitir() {   # $1=nome  $2=IP  $3=SANs extra
  cat > "$T/$1.ext" <<EXT
basicConstraints=CA:FALSE
keyUsage=digitalSignature,keyEncipherment
extendedKeyUsage=serverAuth,clientAuth
subjectAltName=DNS:$1,DNS:localhost,IP:127.0.0.1,IP:$2$3
EXT
  openssl req -newkey rsa:2048 -nodes -keyout "$1.key" -out "$T/$1.csr" -subj "/C=MZ/O=Global Scale Corporation/CN=$1" 2>/dev/null
  openssl x509 -req -in "$T/$1.csr" -CA ca.crt -CAkey ca.key -CAserial "$T/ca.srl" -CAcreateserial -days 365 -sha256 -extfile "$T/$1.ext" -out "$1.crt" 2>/dev/null
  echo "  certificado emitido: $1 ($2)"
}
emitir gateway     172.28.0.10
emitir api-1       172.28.0.11 ",DNS:apis"
emitir api-2       172.28.0.12 ",DNS:apis"
emitir auth        172.28.0.20
emitir db-eu       172.28.0.31
emitir db-am       172.28.0.32
emitir db-af       172.28.0.33
emitir legacy-bank 172.28.0.40

# 3) Par de chaves RSA para assinar os JWT (RS256)
openssl genpkey -algorithm RSA -pkeyopt rsa_keygen_bits:2048 -out jwt-private.pem 2>/dev/null
openssl rsa -in jwt-private.pem -pubout -out jwt-public.pem 2>/dev/null
echo "  par de chaves JWT gerado (jwt-private.pem / jwt-public.pem)"
rm -rf "$T"
