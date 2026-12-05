# ============================================================
# BLOCO 4 - Seguranca: TLS, JWT descentralizado, RBAC, integridade e anti-replay
# Pre-requisito (1 vez): scripts\instalar-ca.ps1
# ============================================================
. "$PSScriptRoot\_comum.ps1"
Titulo "BLOCO 4 - SEGURANCA EM SISTEMAS DISTRIBUIDOS"

function DecB64Url($s) { $s = $s.Replace('-', '+').Replace('_', '/'); switch ($s.Length % 4) { 2 { $s += '==' } 3 { $s += '=' } }; [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($s)) }
function VerCertificado($porta) {
  $tcp = New-Object Net.Sockets.TcpClient("localhost", $porta)
  $ssl = New-Object Net.Security.SslStream($tcp.GetStream(), $false)
  $ssl.AuthenticateAsClient("localhost")
  $c = New-Object Security.Cryptography.X509Certificates.X509Certificate2($ssl.RemoteCertificate)
  Write-Host ("    porta {0}: {1}" -f $porta, $c.Subject)
  Write-Host ("               emitido por: {0}" -f $c.Issuer)
  Write-Host ("               protocolo: {0}  cifra: {1} {2} bits  valido ate: {3}" -f $ssl.SslProtocol, $ssl.CipherAlgorithm, $ssl.CipherStrength, $c.NotAfter.ToString("yyyy-MM-dd"))
  $ssl.Dispose(); $tcp.Close()
}
function Mostrar($r) { if ($r.erro) { Write-Host "    -> $($r.erro) $($r.detalhe)" -ForegroundColor Red } else { Write-Host "    -> $($r.resultado) $($r.coordenador)" -ForegroundColor Green } }

# ---------------- 1. TLS ----------------
Passo 1 "TLS: certificados de cada no, emitidos pela CA propria (GSC Root CA)"
foreach ($p in 8443, 3001, 3002, 3010) { VerCertificado $p }

Passo 2 "Sem TLS nao ha acesso: HTTP simples na porta da API falha"
try { Invoke-WebRequest "http://localhost:3001/info" -UseBasicParsing -TimeoutSec 3 | Out-Null; Falha "aceitou HTTP?!" } catch { Ok "HTTP recusado: $($_.Exception.Message)" }

Passo 3 "TLS entre as APIs e as bases de dados (pg_stat_ssl no db-eu)"
Get-Api "$API1/contas" | Out-Null; Get-Api "$API2/contas" | Out-Null   # garante ligacoes activas
docker exec db-eu psql -U gsc -d banco -c "SELECT a.client_addr AS cliente, s.ssl, s.version AS tls, s.cipher FROM pg_stat_ssl s JOIN pg_stat_activity a USING (pid) WHERE a.usename = 'gsc' AND a.client_addr IS NOT NULL;"

Passo 4 "Ligacao a BD SEM TLS e recusada (pg_hba: hostnossl -> reject)"
docker exec db-am sh -c "psql 'host=db-eu user=gsc dbname=banco password=gsc_pass sslmode=disable' -c 'SELECT 1;' 2>&1"
Write-Host "    ...e COM TLS (sslmode=require) e aceite:"
docker exec db-am psql "host=db-eu user=gsc dbname=banco password=gsc_pass sslmode=require" -tAc "SELECT 'ligado com TLS: ' || version FROM pg_stat_ssl WHERE pid = pg_backend_pid();" 2>&1
Captura "captura-24-tls-certificados-bd.png"

# ---------------- 2. GATEWAY ----------------
Passo 5 "Gateway HTTPS: balanceamento entre api-1 e api-2"
for ($i = 1; $i -le 4; $i++) { $w = Invoke-WebRequest "$GW/api/info" -UseBasicParsing; Write-Host ("    pedido {0} -> {1}  (upstream {2})" -f $i, ($w.Content | ConvertFrom-Json).no, $w.Headers["X-Gateway-Upstream"]) }

Passo 6 "Failover: api-1 em baixo -> o gateway envia tudo para api-2"
docker stop api-1 | Out-Null
for ($i = 1; $i -le 3; $i++) { $w = Invoke-WebRequest "$GW/api/info" -UseBasicParsing; Write-Host ("    pedido {0} -> {1}" -f $i, ($w.Content | ConvertFrom-Json).no) }
docker start api-1 | Out-Null; Ok "api-1 religado"
Captura "captura-25-gateway-balanceamento-failover.png"

# ---------------- 3. JWT ----------------
Passo 7 "Pedido SEM token e rejeitado"
Mostrar $(try { Invoke-RestMethod "$API1/contas" } catch { LerErro $_ })

Passo 8 "Password errada e rejeitada pelo no auth"
Mostrar (Login "lurdes" "errada")

Passo 9 "Login correcto (lurdes) -> token JWT assinado com RS256"
$s = Login "lurdes" "lurdes123"
$partes = $s.token.Split(".")
Write-Host "    cabecalho : $(DecB64Url $partes[0])"
Write-Host "    conteudo  : $(DecB64Url $partes[1])"
Write-Host "    assinatura: $($partes[2].Substring(0,40))...  (RSA, so o auth a consegue gerar)"

Passo 10 "O MESMO token e validado de forma independente por api-1 e api-2"
foreach ($u in $API1, $API2) { $r = Get-Api "$u/eu"; Write-Host ("    {0} validou o token de {1} ({2})" -f $r.validado_por, $r.utilizador.sub, $r.utilizador.papel) }

Passo 11 "Descentralizado: com o no auth EM BAIXO, os tokens continuam validos"
docker stop auth | Out-Null; Write-Host "    auth PARADO" -ForegroundColor Red
$r = Get-Api "$API2/eu"; Ok "api-2 continua a validar: $($r.utilizador.sub)"
$l = Login "ana" "ana123"; Write-Host "    novo login com auth em baixo: $($l.erro)" -ForegroundColor DarkYellow
docker start auth | Out-Null; Start-Sleep 2; Ok "auth religado"
$s = Login "lurdes" "lurdes123"

Passo 12 "Token FORJADO (papel alterado para OPERADOR) e rejeitado"
$falso = DecB64Url $partes[1] | ConvertFrom-Json; $falso.papel = "OPERADOR"
$b64 = [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes(($falso | ConvertTo-Json -Compress))).TrimEnd('=').Replace('+', '-').Replace('/', '_')
Mostrar $(try { Invoke-RestMethod "$API1/transacoes/pendentes" -Headers @{ Authorization = "Bearer $($partes[0]).$b64.$($partes[2])" } } catch { LerErro $_ })
Captura "captura-26-jwt-descentralizado.png"

# ---------------- 4. AUTORIZACAO ----------------
Passo 13 "RBAC: cliente nao acede a funcoes de operador"
Mostrar (Get-Api "$API1/transacoes/pendentes")
Passo 14 "RBAC: cliente nao transfere de uma conta que nao e sua"
Mostrar (Post-Api "$API1/transferir" '{"origem":"EU-001","destino":"AF-001","valor":10}')

Passo "14b" "Privacidade: o cliente so ve a SUA conta (sem fuga de informacao)"
$c = Get-Api "$API1/contas"
Write-Host ("    GET /contas como lurdes -> {0} conta(s): {1}" -f @($c.fragmentos.contas).Count, (@($c.fragmentos.contas) | ForEach-Object { $_.id }) -join ", ")
Mostrar (Get-Api "$API1/contas/EU-001")
Mostrar (Get-Api "$API1/estado")
$d = Get-Api "$API1/destinos"; Write-Host ("    destinos visiveis (sem saldos): " + ((@($d.destinos) | Select-Object -First 3 | ForEach-Object { "$($_.id) $($_.titular)" }) -join " | ") + " ...")

# ---------------- 5. INTEGRIDADE ----------------
Passo 15 "Transferencia ASSINADA (HMAC-SHA256 + nonce + timestamp) -> aceite"
$corpo = '{"origem":"AF-001","destino":"EU-001","valor":639}'
$cab = Assinar $corpo
$r = Post-Api "$API1/transferir" $corpo $cab
Mostrar $r
Write-Host "    SHA-256 do pedido : $($r.integridade.sha256_corpo)"
Write-Host "    hash da transaccao: $($r.hash_tx)"

Passo 16 "REPLAY: o mesmo pedido (mesmo nonce) reenviado para api-2"
Mostrar (Post-Api "$API2/transferir" $corpo $cab)

Passo 17 "ADULTERACAO: assinado com 639, enviado com 63900"
$cab2 = Assinar $corpo
Mostrar (Post-Api "$API1/transferir" '{"origem":"AF-001","destino":"EU-001","valor":63900}' $cab2)

Passo 18 "Pedido ANTIGO (timestamp de ha 2 minutos)"
$velho = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds() - 120000
Mostrar (Post-Api "$API1/transferir" $corpo (Assinar $corpo $velho))

Passo 19 "Pedido SEM assinatura"
Mostrar $(try { Invoke-RestMethod -Method POST -Uri "$API1/transferir" -ContentType "application/json" -Body $corpo -Headers (Cabecalhos) } catch { LerErro $_ })
Captura "captura-27-rbac-integridade-replay.png"

$global:Sessao = $null
