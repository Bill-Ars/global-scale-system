#!/bin/sh
# ============================================================
# Gera TODOS os certificados de uma instalação nova (corre dentro de um contentor Alpine):
#   CA própria, certificado de cada nó, certificados das BD (primário + réplica),
#   par de chaves JWT e o PKCS12 do banco legado (Java).
# Chamado por scripts/preparar-ambiente.ps1 — não é preciso correr à mão.
# ============================================================
set -e
apk add --no-cache openssl >/dev/null
sh /s/gerar-certificados.sh /c
sh /s/emitir-certs-bd.sh /c
openssl pkcs12 -export -in /c/legacy-bank.crt -inkey /c/legacy-bank.key -certfile /c/ca.crt \
  -name legacy-bank -out /c/legacy-bank.p12 -passout pass:gsc-legado
chmod 644 /c/*
echo "  PKCS12 do banco legado gerado (legacy-bank.p12)"
