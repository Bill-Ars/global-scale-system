# ============================================================
# Diagnostico do login no Portal de Funcionarios (https://localhost:9443)
#   1) reconstroi o no auth e a API (aplica o codigo novo)
#   2) testa o login das 4 contas de demonstracao ATRAVES do gateway 9443
#   3) mostra os registos do no auth
# Uso:  .\scripts\diagnostico-login.ps1
# ============================================================
. "$PSScriptRoot\_comum.ps1"
$PORTAL = "https://localhost:9443"

Titulo "DIAGNOSTICO DO LOGIN - PORTAL DE FUNCIONARIOS"

Passo 1 "Reconstruir auth, api-1, api-2 e recriar o gateway"
cmd /c "docker compose up --build -d auth api-1 api-2 gateway 2>&1"
Write-Host "    a aguardar 8 s pelo arranque..." -ForegroundColor DarkGray
Start-Sleep 8

Passo 2 "Estado dos contentores"
cmd /c "docker ps --format ""table {{.Names}}\t{{.Status}}\t{{.Ports}}"" 2>&1"

Passo 3 "Login das contas de demonstracao via $PORTAL/auth/login"
$contas = @(@("operador","op123"), @("balcao","balcao123"), @("tecnico","tecnico123"), @("auditor","auditor123"))
$todasOk = $true
foreach ($c in $contas) {
  $corpo = '{"utilizador":"' + $c[0] + '","password":"' + $c[1] + '","portal":"FUNCIONARIO","agencia":"Beira"}'
  try {
    $r = Invoke-RestMethod -Method POST -Uri "$PORTAL/auth/login" -ContentType "application/json; charset=utf-8" -Body $corpo
    Ok ("{0,-9} -> papel {1}, agencia {2}" -f $c[0], $r.utilizador.papel, $r.utilizador.agencia)
    # a sessao tem de ser aceite tambem pela API (rota /eu valida o JWT)
    try { $e = Invoke-RestMethod -Uri "$PORTAL/api/eu" -Headers @{ Authorization = "Bearer $($r.token)" }; Ok ("          API aceitou o token ({0})" -f $e.validado_por) }
    catch { $todasOk = $false; Falha ("          API recusou o token: " + (LerErro $_).erro) }
  } catch { $todasOk = $false; Falha ("{0,-9} -> {1}" -f $c[0], (LerErro $_).erro) }
}

Passo 4 "Ultimas linhas do no auth"
cmd /c "docker logs auth --tail 15 2>&1"

Write-Host ""
if ($todasOk) {
  Write-Host "  Backend OK. No browser: abra https://localhost:9443 e carregue Ctrl+F5." -ForegroundColor Green
  Write-Host "  Se ainda falhar, envie a mensagem vermelha que aparece por baixo do botao Entrar." -ForegroundColor Green
} else {
  Write-Host "  Ha falhas acima. Envie este output completo." -ForegroundColor Red
}
