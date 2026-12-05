# ============================================================
# PAPEIS - separacao de funcoes (RBAC), verificada na API
# Cada utilizador tenta aceder a todas as funcoes: 200 = permitido, 403 = negado
# ============================================================
. "$PSScriptRoot\_comum.ps1"
Titulo "SEPARACAO DE FUNCOES (RBAC) - MATRIZ DE PERMISSOES"

function Codigo($bloco) { try { & $bloco | Out-Null; return 200 } catch { if ($_.Exception.Response) { return [int]$_.Exception.Response.StatusCode } else { return 0 } } }
function Celula($c) { if ($c -eq 200) { "  sim  " } elseif ($c -eq 403) { "  --   " } else { "  $c  " } }

$utilizadores = @(
  @("operador", "op123",      "Administrador"),
  @("balcao",   "balcao123",  "Balcao"),
  @("tecnico",  "tecnico123", "Tecnico TI"),
  @("auditor",  "auditor123", "Auditor"),
  @("lurdes",   "lurdes123",  "Cliente")
)
Write-Host ""
Write-Host ("  {0,-14}{1,-8}{2,-8}{3,-8}{4,-8}{5,-8}{6,-8}{7,-8}{8,-8}" -f "", "contas", "clientes", "estado", "pendent", "audit", "log2PC", "deposit", "transf") -ForegroundColor White
foreach ($u in $utilizadores) {
  $s = Login $u[0] $u[1]
  if ($s.erro) { Write-Host ("  {0,-14} login falhou: {1}" -f $u[2], $s.erro) -ForegroundColor Red; continue }
  $h = Cabecalhos
  $linha = @()
  foreach ($r in "/contas", "/clientes", "/estado", "/transacoes/pendentes", "/audit", "/2pc/log") { $linha += Codigo { Invoke-RestMethod -Uri "$API1$r" -Headers $h } }
  $cd = '{"conta":"AF-001","valor":1}';                          $linha += Codigo { Invoke-RestMethod -Method POST -Uri "$API1/depositar"  -ContentType "application/json" -Body $cd -Headers ($h + (Assinar $cd)) }
  $ct = '{"origem":"AF-001","destino":"AF-002","valor":1}';      $linha += Codigo { Invoke-RestMethod -Method POST -Uri "$API1/transferir" -ContentType "application/json" -Body $ct -Headers ($h + (Assinar $ct)) }
  Write-Host ("  {0,-14}" -f $u[2]) -NoNewline
  foreach ($c in $linha) { Write-Host ("{0,-8}" -f (Celula $c)) -NoNewline -ForegroundColor $(if ($c -eq 200) { "Green" } else { "DarkGray" }) }
  Write-Host ""
}
Write-Host ""
Write-Host "  sim = permitido (200)    -- = negado pela API (403)" -ForegroundColor DarkGray
Write-Host "  - O tecnico opera a infraestrutura mas NAO ve saldos nem movimenta dinheiro"
Write-Host "  - O auditor ve tudo em modo leitura mas NAO deposita nem transfere"
Write-Host "  - O balcao atende clientes mas NAO ve a infraestrutura nem a auditoria"
Write-Host "  - O cliente so ve a sua conta (o /contas devolve apenas AF-001)"

Passo 2 "Rasto de auditoria: cada accao fica registada com QUEM a fez"
Login | Out-Null
(Get-Api "$API1/audit").registos | Select-Object -Last 6 | ForEach-Object { Write-Host ("    {0}  {1,-14} {2,-8} por {3}" -f $_.hora.Substring(11, 8), $_.evento, $_.conta, $_.por) }
$global:Sessao = $null
Captura "captura-44-papeis-rbac.png"
