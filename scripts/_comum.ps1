# ============================================================
# Funcoes partilhadas pelos scripts de teste (HTTPS + JWT + assinatura HMAC)
# ============================================================
$ErrorActionPreference = "Continue"
[Console]::OutputEncoding = [Text.Encoding]::UTF8   # acentos correctos no output do docker
$OutputEncoding = [Text.Encoding]::UTF8
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12

$API1 = "https://localhost:3001"
$API2 = "https://localhost:3002"
$AUTH = "https://localhost:3010"
$GW   = "https://localhost:8443"
if (-not $global:Sessao) { $global:Sessao = $null }

function Titulo($txt) { Write-Host ""; Write-Host ("=" * 70) -ForegroundColor DarkGray; Write-Host "  $txt" -ForegroundColor Yellow; Write-Host ("=" * 70) -ForegroundColor DarkGray }
function Passo($n, $txt) { Write-Host ""; Write-Host "[$n] $txt" -ForegroundColor Cyan }
function Ok($txt)   { Write-Host "    OK  $txt" -ForegroundColor Green }
function Falha($txt){ Write-Host "    XX  $txt" -ForegroundColor Red }
function Json($obj) { $obj | ConvertTo-Json -Depth 8 }
function Captura($nome) { Write-Host ""; Write-Host "  >>> CAPTURA: $nome" -ForegroundColor Magenta; Read-Host "      (tire a captura e carregue Enter para continuar)" | Out-Null }
function EsperarSaudavel($nome) {
  for ($i=0; $i -lt 40; $i++) { $s = docker inspect -f "{{.State.Health.Status}}" $nome 2>$null; if ($s -eq "healthy") { return }; Start-Sleep 1 }
}

# Converte a resposta de erro HTTP em objecto (para mostrar o JSON do servidor)
function LerErro($e) {
  if ($e.ErrorDetails -and $e.ErrorDetails.Message) { try { return $e.ErrorDetails.Message | ConvertFrom-Json } catch { return @{ erro = $e.ErrorDetails.Message } } }
  return @{ erro = $e.Exception.Message }
}

function Hex($bytes) { -join ($bytes | ForEach-Object { $_.ToString("x2") }) }
function Sha256Hex($texto) { Hex ([Security.Cryptography.SHA256]::Create().ComputeHash([Text.Encoding]::UTF8.GetBytes($texto))) }

# Login no no auth -> guarda token JWT + chave de sessao
function Login($u = "operador", $p = "op123") {
  $corpo = '{"utilizador":"' + $u + '","password":"' + $p + '"}'
  try { $global:Sessao = Invoke-RestMethod -Method POST -Uri "$AUTH/login" -ContentType "application/json" -Body $corpo }
  catch { $global:Sessao = $null; return (LerErro $_) }
  return $global:Sessao
}

function Cabecalhos() {
  if (-not $global:Sessao) { Login | Out-Null }
  return @{ Authorization = "Bearer $($global:Sessao.token)" }
}

# Assinatura HMAC-SHA256 do pedido: timestamp + nonce + SHA256(corpo)
function Assinar($corpo, $ts = $null, $nonce = $null) {
  if (-not $ts)    { $ts = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds() }
  if (-not $nonce) { $nonce = [guid]::NewGuid().ToString("N") }
  $hmac = [Security.Cryptography.HMACSHA256]::new([Text.Encoding]::UTF8.GetBytes($global:Sessao.chave_sessao))
  $assin = Hex ($hmac.ComputeHash([Text.Encoding]::UTF8.GetBytes("$ts`n$nonce`n$(Sha256Hex $corpo)")))
  return @{ "X-Timestamp" = "$ts"; "X-Nonce" = $nonce; "X-Assinatura" = $assin }
}

function Get-Api($url) {
  try { Invoke-RestMethod -Uri $url -Headers (Cabecalhos) } catch { LerErro $_ }
}

# POST autenticado E assinado (os cabecalhos extra permitem testar adulteracoes)
function Post-Api($url, $corpo, $cabExtra = $null) {
  $h = Cabecalhos
  if ($cabExtra) { $h += $cabExtra } else { $h += (Assinar $corpo) }
  try { Invoke-RestMethod -Method POST -Uri $url -ContentType "application/json" -Body $corpo -Headers $h } catch { LerErro $_ }
}

# DELETE autenticado e assinado (corpo vazio)
function Delete-Api($url) {
  $h = Cabecalhos; $h += (Assinar "")
  try { Invoke-RestMethod -Method DELETE -Uri $url -Headers $h } catch { LerErro $_ }
}

# Abrir conta (publico, sem token)
function Registar($nome, $cidade, $regiao, $utilizador, $password) {
  $corpo = (@{ nome = $nome; cidade = $cidade; regiao = $regiao; utilizador = $utilizador; password = $password } | ConvertTo-Json -Compress)
  try { Invoke-RestMethod -Method POST -Uri "$API1/registar" -ContentType "application/json; charset=utf-8" -Body ([Text.Encoding]::UTF8.GetBytes($corpo)) } catch { LerErro $_ }
}
