// ============================================================
// Global-Scale System — Consola de Operações (JavaScript puro)
// Fala com o gateway Nginx (mesma origem):  /auth/*  e  /api/*
// ============================================================
"use strict";

const $ = (s, r = document) => r.querySelector(s);
const $$ = (s, r = document) => [...r.querySelectorAll(s)];
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const espera = (ms) => new Promise((r) => setTimeout(r, ms));
const MOEDA = { EU: "EUR", AM: "USD", AF: "MZN" };
const COR = { EU: "var(--eu)", AM: "var(--am)", AF: "var(--af)" };
const NOME_REGIAO = { EU: "Europa", AM: "América", AF: "África" };

// ---------------- sessão (token JWT + chave HMAC) ----------------
let sessao = null;
try { sessao = JSON.parse(sessionStorage.getItem("gsc-sessao")); } catch { sessao = null; }
const guardarSessao = () => { try { sessionStorage.setItem("gsc-sessao", JSON.stringify(sessao)); } catch {} };
const ehOperador = () => sessao?.utilizador?.papel === "OPERADOR";
const papel = () => sessao?.utilizador?.papel;
const tem = (lista) => lista.split(",").includes(papel());          // o papel actual está na lista?
const podeTodasContas = () => tem("OPERADOR,BALCAO");                // pode movimentar qualquer conta
const INICIO = { CLIENTE: "conta", BALCAO: "clientes", TECNICO: "infra", AUDITOR: "auditoria", OPERADOR: "infra" };

// ---------------- criptografia no browser (Web Crypto API) ----------------
const enc = new TextEncoder();
const hex = (buf) => [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
async function sha256Hex(texto) { return hex(await crypto.subtle.digest("SHA-256", enc.encode(texto))); }
async function assinar(corpo, ts = Date.now(), nonce = crypto.randomUUID().replace(/-/g, "")) {
  const chave = await crypto.subtle.importKey("raw", enc.encode(sessao.chave_sessao), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const assinatura = hex(await crypto.subtle.sign("HMAC", chave, enc.encode(`${ts}\n${nonce}\n${await sha256Hex(corpo)}`)));
  return { "X-Timestamp": String(ts), "X-Nonce": nonce, "X-Assinatura": assinatura };
}

// ---------------- nó de entrada (automático / forçado) ----------------
let prefixoNo = "api";
try { prefixoNo = sessionStorage.getItem("gsc-no") || "api"; } catch {}
function aplicarNo() {
  $("#seletor-no").value = prefixoNo;
  const forcado = prefixoNo !== "api";
  $(".lateral-rodape").classList.toggle("forcado", forcado);
  $("#via-no").textContent = forcado ? `forçado: só ${prefixoNo === "n1" ? "api-1" : "api-2"} (sem failover)` : "via gateway Nginx · balanceamento";
}
$("#seletor-no").addEventListener("change", (e) => {
  prefixoNo = e.target.value;
  try { sessionStorage.setItem("gsc-no", prefixoNo); } catch {}
  aplicarNo();
  toast(prefixoNo === "api" ? "Pedidos distribuídos pelo gateway entre api-1 e api-2" : `Todos os pedidos vão agora para ${prefixoNo === "n1" ? "api-1" : "api-2"} — o mesmo token e os mesmos dados`);
  if (sessao) mostrar(vistaActual);
});
aplicarNo();

// ---------------- cliente HTTP ----------------
async function pedir(caminho, { metodo = "GET", corpo = null, assinado = false, cabecalhos = {}, semToken = false } = {}) {
  const h = { ...cabecalhos };
  if (!semToken && sessao?.token) h.Authorization = `Bearer ${sessao.token}`;
  let texto = null;
  if (corpo !== null) { texto = typeof corpo === "string" ? corpo : JSON.stringify(corpo); h["Content-Type"] = "application/json"; }
  if (assinado && !h["X-Assinatura"]) Object.assign(h, await assinar(texto ?? ""));
  if (caminho.startsWith("/api/")) caminho = `/${prefixoNo}/` + caminho.slice(5);   // escolhe o nó
  let r;
  try { r = await fetch(caminho, { method: metodo, headers: h, body: texto }); }
  catch (ex) { throw ex; }
  if (r.status === 502 || r.status === 504) {
    $("#servido-por").textContent = "nó em baixo";
    return { status: r.status, ok: false, dados: { erro: `O nó ${prefixoNo === "n1" ? "api-1" : prefixoNo === "n2" ? "api-2" : ""} não responde (HTTP ${r.status}). Mude para "Automático" ou para o outro nó.` } };
  }
  let dados; try { dados = await r.json(); } catch { dados = {}; }
  if (dados?.servido_por || dados?.coordenador || dados?.validado_por) $("#servido-por").textContent = dados.servido_por || dados.coordenador || dados.validado_por;
  if (r.status === 401 && caminho.endsWith("/estado")) { sair(); const e = $("#login-erro"); e.textContent = "Sessão recusada pela API: " + (dados.erro || "token inválido") + ". Volte a entrar."; e.hidden = false; }
  return { status: r.status, ok: r.ok, dados };
}

function toast(msg, erro = false) {
  const t = $("#toast"); t.textContent = msg; t.className = "toast" + (erro ? " erro" : ""); t.hidden = false;
  clearTimeout(toast._t); toast._t = setTimeout(() => (t.hidden = true), 4500);
}
const dinheiro = (v, moeda) => new Intl.NumberFormat("pt-PT", { style: "currency", currency: moeda, minimumFractionDigits: 2 }).format(Number(v));
const hora = (iso) => new Date(iso).toLocaleTimeString("pt-PT", { hour12: false }) + "." + String(new Date(iso).getMilliseconds()).padStart(3, "0");

// ============================================================
// LOGIN
// ============================================================
// ---------- Dois portais em ENDEREÇOS DIFERENTES, como num banco real ----------
//   https://localhost:8443 -> Internet Banking (clientes)
//   https://localhost:9443 -> Portal de Funcionários (intranet)
// Cada um só mostra o que é seu: o cliente nunca vê o portal interno, e vice-versa.
const MODO = location.port === "9443" ? "FUNCIONARIO" : "CLIENTE";
function escolherPortal(portal) {
  const func = portal === "FUNCIONARIO";
  document.body.classList.toggle("modo-interno", func);
  $("#form-login").portal.value = portal;
  document.title = func ? "Global-Scale-System · Portal de Funcionários" : "Global-Scale-System · Internet Banking";
  $("#login-titulo").textContent = func ? "Portal de Funcionários" : "Bem-vindo ao seu banco";
  $("#login-sub").textContent = func ? "Acesso reservado a colaboradores do Global-Scale-System. Entre com as credenciais atribuídas pelo administrador."
                                     : "Aceda à sua conta com o utilizador e a palavra-passe que escolheu ao abrir conta.";
  $("#login-painel-marca").textContent = func ? "Portal interno · uso exclusivo de colaboradores" : "Internet Banking";
  $("#lema-titulo").innerHTML = func ? "Operações, atendimento<br>e auditoria." : "O seu banco em três continentes.<br>Sempre disponível.";
  $("#lema-texto").textContent = func ? "Rede interna · acesso registado na auditoria · papéis atribuídos pelo administrador"
                                      : "Transferências internacionais · pagamentos de serviços · extractos em PDF · segurança TLS";
  $("#lbl-agencia").hidden = !func; $("#nota-funcionario").hidden = !func;
  $("#troca-registo").hidden = func;
  // as contas de demonstração só mostram as do próprio portal
  $$(".demo-lista button").forEach((b) => (b.hidden = b.dataset.portal !== portal));
  $(".lateral .marca small").textContent = func ? "Portal de Funcionários" : "Internet Banking";
}
escolherPortal(MODO);
$$(".demo-lista button").forEach((b) => b.addEventListener("click", () => {
  $("#form-login").utilizador.value = b.dataset.u; $("#form-login").password.value = b.dataset.p;
  $("#form-login").requestSubmit();
}));
$("#form-login").addEventListener("submit", async (e) => {
  e.preventDefault();
  const f = e.target, err = $("#login-erro"); err.hidden = true;
  const r = await pedir("/auth/login", { metodo: "POST", corpo: { utilizador: f.utilizador.value.trim(), password: f.password.value, portal: f.portal.value, agencia: f.agencia.value }, semToken: true })
    .catch((ex) => ({ ok: false, dados: { erro: "Nó auth inacessível: " + ex.message } }));
  if (!r.ok) { err.textContent = r.dados.erro || "Falha no login"; err.hidden = false; return; }
  sessao = r.dados; guardarSessao(); entrar();
});
$("#ir-registo").addEventListener("click", () => { $("#form-login").hidden = true; $("#form-registo").hidden = false; $(".demo").hidden = true; $("#ir-registo").parentElement.hidden = true; });
$("#ir-login").addEventListener("click", () => { $("#form-login").hidden = false; $("#form-registo").hidden = true; $(".demo").hidden = false; $("#ir-registo").parentElement.hidden = MODO === "FUNCIONARIO"; });
$("#form-registo").addEventListener("submit", async (e) => {
  e.preventDefault();
  const f = e.target, err = $("#registo-erro"); err.hidden = true;
  const dados = Object.fromEntries(new FormData(f));
  const r = await pedir("/api/registar", { metodo: "POST", corpo: dados, semToken: true });
  if (!r.ok) { err.textContent = r.dados.erro || "Falha ao abrir conta"; err.hidden = false; return; }
  toast(`Conta ${r.dados.conta.id} aberta no fragmento db-${r.dados.conta.regiao.toLowerCase()}. A entrar…`);
  const l = await pedir("/auth/login", { metodo: "POST", corpo: { utilizador: dados.utilizador, password: dados.password, portal: "CLIENTE" }, semToken: true });
  if (l.ok) { sessao = l.dados; guardarSessao(); f.reset(); $("#ir-login").click(); entrar(); }
});
$("#btn-sair").addEventListener("click", sair);
function sair() { sessao = null; try { sessionStorage.removeItem("gsc-sessao"); } catch {} clearInterval(entrar._t); $("#ecra-app").hidden = true; $("#ecra-login").hidden = false; document.body.classList.remove("na-app"); }

function entrar() {
  $("#ecra-login").hidden = true; $("#ecra-app").hidden = false; document.body.classList.add("na-app");
  const u = sessao.utilizador;
  $("#u-nome").textContent = u.nome; $("#u-papel").textContent = u.papel + (u.conta ? " · " + u.conta : "") + (u.agencia ? " · " + u.agencia : "");
  $("#avatar").textContent = u.nome.split(" ").filter((p) => /^\p{L}/u.test(p)).map((p) => p[0].toUpperCase()).slice(0, 2).join("");
  // cada papel só vê os menus e painéis da sua função
  $$("[data-papeis]").forEach((el) => (el.hidden = !tem(el.dataset.papeis)));
  mostrar(INICIO[u.papel] || "seguranca");
  clearInterval(entrar._t);
  entrar._t = setInterval(() => { if (vistaActual === "infra") carregarInfra(); if (vistaActual === "fila") carregarFila(); if (vistaActual === "transferir" && ehOperador()) carregarPendentes("#pendentes"); }, 3000);
}

// ============================================================
// NAVEGAÇÃO
// ============================================================
const VISTAS = {
  conta:      ["A minha conta", "Saldo e movimentos da sua conta", carregarMinhaConta],
  infra:      ["Infraestrutura", "Estado em tempo real dos 12 nós do sistema distribuído (+ esta consola)", carregarInfra],
  contas:     ["Contas", "Base de dados fragmentada horizontalmente por região (sharding)", carregarContas],
  transferir: ["Transferência 2PC", "Transacção distribuída entre fragmentos com Two-Phase Commit", prepararTransferir],
  parceiro:   ["Banco parceiro", "Interoperabilidade com o sistema legado Java (XML) e padrão Saga", carregarParceiro],
  clientes:   ["Clientes", "Abertura de contas, depósitos, levantamentos e gestão de clientes", carregarClientes],
  levantar:   ["Levantar dinheiro", "Códigos de levantamento para usar ao balcão, sem cartão", carregarCodigos],
  pagamentos: ["Pagamentos", "Pagamento de serviços: energia, água, televisão, recargas e impostos", carregarPagamentos],
  extrato:    ["Extracto", "Extracto de conta por período, com exportação para PDF", carregarExtratoVista],
  funcionarios: ["Funcionários", "Registo de funcionários e atribuição de papéis (só o administrador)", carregarFuncionarios],
  fila:       ["Fila de operações", "Operações aceites enquanto um fragmento estava indisponível", carregarFila],
  auditoria:  ["Auditoria", "Registos partilhados no sistema de ficheiros distribuído (NFS)", carregarAuditoria],
  seguranca:  ["Segurança", "JWT RS256 descentralizado · HMAC-SHA256 · anti-replay · TLS", carregarSeguranca],
};
let vistaActual = "infra";
$$("#nav a").forEach((a) => a.addEventListener("click", () => mostrar(a.dataset.vista)));
function mostrar(v) {
  vistaActual = v;
  $$("#nav a").forEach((a) => a.classList.toggle("activo", a.dataset.vista === v));
  $$(".vista").forEach((el) => (el.hidden = el.id !== "v-" + v));
  $("#titulo-vista").textContent = VISTAS[v][0]; $("#sub-vista").textContent = VISTAS[v][1];
  VISTAS[v][2]();
}


// ============================================================
// A MINHA CONTA (cliente)
// ============================================================
async function carregarMinhaConta() {
  const r = await pedir("/api/minha-conta");
  if (!r.ok) { $("#conta-resumo").innerHTML = `<div class="veredicto mau">${esc(r.dados.erro)} ${esc(r.dados.detalhe || "")}</div>`; return; }
  const { conta, movimentos } = r.dados;
  $("#conta-resumo").innerHTML = (r.dados.desactualizado ? `<div class="aviso-cache">⚠ ${esc(r.dados.aviso)}<br><small>Último estado conhecido: ${new Date(r.dados.cache_de).toLocaleString("pt-PT")}</small></div>` : "") + `<span class="subtle">Saldo ${r.dados.desactualizado ? "(último conhecido)" : "disponível"}</span>
    <div class="saldo-grande">${dinheiro(conta.saldo, conta.moeda)}</div>
    <dl class="saldo-meta"><dt>Titular</dt><dd>${esc(conta.titular)}</dd><dt>Conta</dt><dd>${conta.id}</dd><dt>Moeda</dt><dd>${conta.moeda}</dd>
      <dt>Região</dt><dd>${NOME_REGIAO[r.dados.fragmento]}</dd></dl>
    <div class="acoes-saldo"><button class="btn btn-primario" onclick="mostrar('transferir')">Transferir</button><button class="btn" onclick="mostrar('parceiro')">Banco parceiro</button><button class="btn" onclick="mostrar('pagamentos')">Pagar serviços</button><button class="btn" onclick="mostrar('extrato')">Extracto</button></div>`;
  $("#conta-movimentos").innerHTML = movimentos.length ? `<table class="tabela"><tr><th>Data</th><th>Descrição</th><th style="text-align:right">Valor</th><th style="text-align:right">Saldo</th><th></th></tr>${movimentos.map((m) =>
    `<tr><td>${new Date(m.criado_em).toLocaleString("pt-PT")}</td><td>${esc(m.descricao || (m.tipo === "DEBITO" ? "Débito" : "Crédito"))}</td><td style="text-align:right" class="${m.tipo === "DEBITO" ? "mov-debito" : "mov-credito"}">${m.tipo === "DEBITO" ? "−" : "+"}${dinheiro(m.valor, conta.moeda)}</td><td style="text-align:right">${m.saldo_apos != null ? dinheiro(m.saldo_apos, conta.moeda) : "—"}</td><td><button class="btn-icone" title="Comprovativo em PDF" data-comprovativo="${esc(m.tx_id)}" data-conta="${conta.id}"><svg class="ic" aria-hidden="true"><use href="icones.svg#i-download"/></svg></button></td></tr>`).join("")}</table>`
    : '<div class="subtle">Ainda sem movimentos.</div>';
  const fila = (r.dados.fila || []).filter((i) => i.estado === "PENDENTE" || i.estado === "EM_CURSO");
  $("#conta-fila").innerHTML = fila.length ? `<h3 style="margin-top:18px">Operações em fila <span class="etiqueta">serão executadas quando a região voltar</span></h3>${tabelaFila(fila)}` : "";
}

// ============================================================
// INFRAESTRUTURA
// ============================================================
const PAPEL_NO = {
  gateway: ["Entrada HTTPS · balanceamento", "172.28.0.10"], "api-1": ["API REST · coordenador 2PC", "172.28.0.11"],
  "api-2": ["API REST · coordenador 2PC", "172.28.0.12"], auth: ["Emissor JWT (RS256)", "172.28.0.20"],
  "db-eu": ["fragmento Europa · datacenter Lisboa", "172.28.0.31"], "db-am": ["fragmento América · datacenter Nova Iorque", "172.28.0.32"],
  "db-af": ["fragmento África · datacenter Maputo", "172.28.0.33"],
  "db-eu-rep": ["fragmento Europa · datacenter Nova Iorque", "172.28.0.34"], "db-am-rep": ["fragmento América · datacenter Maputo", "172.28.0.35"],
  "db-af-rep": ["fragmento África · datacenter Lisboa", "172.28.0.36"], "legacy-bank": ["Banco parceiro · Java + XML", "172.28.0.40"],
  "nfs-server": ["NFSv4 · auditoria e log 2PC", "172.28.0.50"],
};
const CAMADAS = [
  ["Entrada", "TLS + load balancing", ["gateway"]],
  ["Aplicação", "Node.js + Express", ["api-1", "api-2", "auth"]],
  ["Dados", "3 fragmentos × 2 cópias, cada cópia noutro datacenter (anel Lisboa → Nova Iorque → Maputo)", ["db-eu", "db-eu-rep", "db-am", "db-am-rep", "db-af", "db-af-rep"]],
  ["Partilhado / externo", "DFS e sistema legado", ["nfs-server", "legacy-bank"]],
];
async function carregarInfra() {
  carregarPendentes("#pendentes-infra");
  desenharSimulador();
  let r;
  try { r = await pedir("/api/estado"); } catch { r = { ok: false, dados: {} }; }
  if (!r.ok && (r.status === 502 || r.status === 504)) {
    $("#kpis").innerHTML = ""; $("#mapa").innerHTML = `<div class="veredicto mau">${esc(r.dados.erro)}</div>`; return;
  }
  const nos = Object.fromEntries((r.dados.nos || []).map((n) => [n.id, n]));
  nos.gateway = { estado: r.ok ? "ONLINE" : "OFFLINE", latencia_ms: null };
  const lista = Object.values(nos);
  const online = lista.filter((n) => n.estado === "ONLINE").length;
  const prep = lista.reduce((s, n) => s + (n.preparadas || 0), 0);
  const contas = lista.reduce((s, n) => s + (n.contas || 0), 0);
  $("#kpis").innerHTML = `
    <div class="kpi"><i class="chip c-verde"><svg class="ic" aria-hidden="true"><use href="icones.svg#i-server"/></svg></i><span>Nós online</span><b style="color:${online === lista.length ? "var(--ok)" : "var(--aviso)"}">${online}/${lista.length}</b><small>+ consola web</small></div>
    <div class="kpi"><i class="chip c-azul"><svg class="ic" aria-hidden="true"><use href="icones.svg#i-database"/></svg></i><span>Fragmentos de dados</span><b>3</b><small>EU · AM · AF · cada um com réplica</small></div>
    <div class="kpi"><i class="chip c-violeta"><svg class="ic" aria-hidden="true"><use href="icones.svg#i-users"/></svg></i><span>Contas distribuídas</span><b>${contas}</b><small>em todos os fragmentos online</small></div>
    <div class="kpi"><i class="chip c-laranja"><svg class="ic" aria-hidden="true"><use href="icones.svg#i-hourglass"/></svg></i><span>Transacções preparadas</span><b style="color:${prep ? "var(--aviso)" : "inherit"}">${prep}</b><small>${prep ? "à espera da fase 2 / recuperação" : "nenhuma pendente"}</small></div>`;
  $("#mapa").innerHTML = CAMADAS.map(([nome, sub, ids]) => `
    <div class="camada">
      <div class="camada-nome"><b>${nome}</b><small>${sub}</small></div>
      <div class="nos ${ids.length === 6 ? "nos-pares" : ""}">${ids.map((id) => cartaoNo(id, nos[id])).join("")}</div>
    </div>`).join("");
}
const ICONE_NO = { gateway: "globe", "api-1": "server", "api-2": "server", auth: "key-round", "db-eu": "database", "db-am": "database", "db-af": "database", "db-eu-rep": "database", "db-am-rep": "database", "db-af-rep": "database", "nfs-server": "network", "legacy-bank": "building-2" };
function cartaoNo(id, n = { estado: "OFFLINE" }) {
  const off = n.estado !== "ONLINE";
  const dados = [];
  if (n.latencia_ms != null) dados.push(`<span>latência <b>${n.latencia_ms} ms</b></span>`);
  if (n.contas != null) dados.push(`<span>contas <b>${n.contas}</b></span>`);
  if (n.preparadas) dados.push(`<span style="color:var(--aviso)">preparadas <b>${n.preparadas}</b></span>`);
  if (n.auditoria_bytes != null) dados.push(`<span>auditoria <b>${(n.auditoria_bytes / 1024).toFixed(1)} KB</b></span>`);
  if (off && n.erro) dados.push(`<span style="color:var(--erro)">${esc(n.erro)}</span>`);
  const FUNCAO = { PRIMARIA: ["Primária", "activa: recebe leituras e escritas"], REPLICA: ["Réplica", "em sincronização (streaming do WAL)"], VEDADO: ["Vedado", "dados antigos após failover: repor-replica.ps1"] };
  const fn = n.funcao && FUNCAO[n.funcao];
  if (fn) dados.unshift(`<span class="funcao-nota">${fn[1]}</span>`);
  return `<div class="no ${off ? "off" : ""} ${n.funcao === "VEDADO" ? "vedado" : ""}">
    <div class="no-topo"><span class="no-nome"><svg class="ic"><use href="icones.svg#i-${ICONE_NO[id] || "server"}"/></svg>${id}</span><span class="estado">${off ? "OFFLINE" : "ONLINE"}</span></div>
    <div class="no-papel">${PAPEL_NO[id]?.[0] || ""}${fn ? ` <span class="funcao f-${n.funcao.toLowerCase()}">${fn[0]}</span>` : ""}</div>
    <div class="no-dados"><span>${PAPEL_NO[id]?.[1] || ""}</span>${dados.join("")}</div>
    ${n.eu_mesmo ? '<span class="eu-mesmo">◂ respondeu a este pedido</span>' : ""}
    ${CONTROLAVEIS.has(id) && podeSimular() ? `<div class="no-accoes">
      <button type="button" class="btn-mini ${off ? "ligar" : "desligar"}" data-sim-no="${id}" data-accao="${off ? "ligar" : "parar"}">${off ? "Ligar" : "Desligar"}</button>
      ${n.funcao === "VEDADO" && n.regiao ? `<button type="button" class="btn-mini repor" data-sim-repor="${n.regiao}">Repor como réplica</button>` : ""}
    </div>` : ""}
  </div>`;
}

// ============================================================
// CONTAS
// ============================================================
let cacheContas = [];
async function obterContas() {
  const r = await pedir("/api/contas");
  cacheContas = (r.dados.fragmentos || []).flatMap((f) => (f.contas || []).map((c) => ({ ...c, regiao: f.regiao })));
  return r.dados.fragmentos || [];
}
// ---------- Tesouraria: valor total do banco, consolidado em USD ----------
// Numa transferência entre regiões o dinheiro só muda de sítio (com câmbio), por isso este total NÃO muda;
// só os depósitos, levantamentos, pagamentos e envios ao banco parceiro o alteram.
let tesourariaAnterior = null;
function desenharTesouraria(frags) {
  if (!moedasInfo) return;
  const linhas = frags.map((f) => {
    const contas = f.contas || [];
    const local = contas.reduce((s, c) => s + Number(c.saldo), 0);
    return { regiao: f.regiao, moeda: MOEDA[f.regiao], local, usd: local * (taxaUSD(MOEDA[f.regiao]) || 0), n: contas.length,
             incompleto: f.estado !== "ONLINE", cache: !!f.desactualizado };
  });
  const total = linhas.reduce((s, l) => s + l.usd, 0);
  const parcial = linhas.some((l) => l.incompleto);
  const delta = tesourariaAnterior == null ? null : total - tesourariaAnterior;
  tesourariaAnterior = total;
  const emMZN = total / taxaUSD("MZN"), emEUR = total / taxaUSD("EUR");
  const nContas = linhas.reduce((s, l) => s + l.n, 0);
  $("#tesouraria").innerHTML = `
    <div class="tes-topo">
      <div>
        <h3>Tesouraria · valor total do banco</h3>
        <div class="tes-total">${dinheiro(total, "USD")}</div>
        <div class="tes-equiv">${dinheiro(emMZN, "MZN")} · ${dinheiro(emEUR, "EUR")} · ${nContas} contas em 3 regiões</div>
      </div>
      <div class="tes-delta ${delta == null ? "" : Math.abs(delta) < 0.01 ? "igual" : delta > 0 ? "sobe" : "desce"}">
        <span>Variação desde a última leitura</span>
        <b>${delta == null ? "—" : (delta > 0 ? "+" : delta < 0 ? "−" : "") + dinheiro(Math.abs(delta), "USD")}</b>
        <small>${delta != null && Math.abs(delta) < 0.01 ? "inalterado: transferências entre regiões não criam nem destroem dinheiro" : "actualize depois de uma operação"}</small>
      </div>
    </div>
    <div class="tes-barra" role="img" aria-label="Peso de cada região no total">${linhas.map((l) => `<span style="width:${total ? (l.usd / total * 100).toFixed(2) : 0}%;background:${COR[l.regiao]}"></span>`).join("")}</div>
    <div class="tes-linhas">${linhas.map((l) => `
      <div class="tes-linha">
        <i style="background:${COR[l.regiao]}"></i>
        <span>${NOME_REGIAO[l.regiao]}</span>
        <b>${dinheiro(l.local, l.moeda)}</b>
        <span class="tes-usd">${dinheiro(l.usd, "USD")} · ${total ? (l.usd / total * 100).toFixed(1) : "0"}%</span>
        ${l.incompleto ? `<small class="tes-aviso">${l.cache ? "último estado conhecido" : "fragmento indisponível"}</small>` : ""}
      </div>`).join("")}</div>
    <p class="subtle nota-campo">Câmbio de referência: 1 EUR = ${taxaUSD("EUR")} USD · 1 USD = ${(1 / taxaUSD("MZN")).toFixed(1)} MZN${parcial ? " · total parcial: há uma região indisponível" : ""}</p>`;
}

async function carregarContas() {
  await obterMoedas();
  const frags = await obterContas();
  desenharTesouraria(frags);
  $("#fragmentos").innerHTML = frags.map((f) => {
    const off = f.estado !== "ONLINE";
    const total = (f.contas || []).reduce((s, c) => s + Number(c.saldo), 0);
    return `<div class="frag ${off ? "off" : ""}" style="--cor:${COR[f.regiao]}">
      <div class="frag-topo"><div><b>${NOME_REGIAO[f.regiao]}</b><small>${f.no_bd} · ${off ? "OFFLINE" : "ONLINE"}</small></div><span class="frag-regiao">${f.regiao} · ${MOEDA[f.regiao]}</span></div>
      ${off && f.desactualizado ? `<div class="aviso-cache" style="margin:12px">Fragmento indisponível — último estado conhecido (${new Date(f.cache_de).toLocaleTimeString("pt-PT")})</div>` +
          f.contas.map((c) => `<div class="conta" style="opacity:.7"><div>${esc(c.titular)}<small>${c.id}</small></div><span class="saldo">${dinheiro(c.saldo, c.moeda)}</span></div>`).join("") :
        off ? `<div class="frag-erro">Fragmento indisponível<br>${esc(f.erro)}</div>` :
        f.contas.map((c) => `<div class="conta"><div>${esc(c.titular)}<small>${c.id}</small></div><span class="saldo">${dinheiro(c.saldo, c.moeda)}</span></div>`).join("") +
        `<div class="conta" style="background:#ffffff05"><div><small>TOTAL DO FRAGMENTO</small></div><span class="saldo">${dinheiro(total, MOEDA[f.regiao])}</span></div>`}
    </div>`;
  }).join("");
}

// ============================================================
// TRANSFERÊNCIA 2PC
// ============================================================
let cambio = null, cacheDestinos = [];
async function prepararTransferir() {
  await obterContas();
  if (!cambio) cambio = (await pedir("/api/cambio")).dados;
  cacheDestinos = (await pedir("/api/destinos")).dados.destinos || [];
  const so = sessao.utilizador.conta;
  const sel = $("#tx-origem"), atual = sel.value, dest = $("#tx-destino").value;
  sel.innerHTML = cacheContas.filter((c) => podeTodasContas() || c.id === so).map((c) => `<option value="${c.id}">${c.id} · ${esc(c.titular)} — ${dinheiro(c.saldo, c.moeda)}</option>`).join("");
  // destinos: sem saldos e com nome abreviado (o cliente não vê os saldos dos outros)
  $("#tx-destino").innerHTML = cacheDestinos.map((c) => `<option value="${c.id}">${c.id} · ${esc(c.titular)} (${esc(c.cidade)}) · ${c.moeda}</option>`).join("");
  if (dest) $("#tx-destino").value = dest;
  if (atual) sel.value = atual;
  if (!dest || $("#tx-destino").value === sel.value) $("#tx-destino").value = cacheDestinos.find((c) => c.regiao !== (sel.value || "").slice(0, 2))?.id || "";
  actualizarConversao();
  if (ehOperador()) carregarPendentes("#pendentes");
}
function actualizarConversao() {
  const f = $("#form-tx"); if (!cambio) return;
  const a = f.origem.value.slice(0, 2), b = f.destino.value.slice(0, 2), v = Number(f.valor.value || 0);
  const ma = MOEDA[a], mb = MOEDA[b]; if (!ma || !mb) return;
  $("#tx-moeda").textContent = `(${ma})`;
  const conv = Math.round(((v * cambio.valor_em_usd[ma]) / cambio.valor_em_usd[mb]) * 100) / 100;
  $("#tx-conversao").innerHTML = a === b
    ? `Mesmo fragmento (db-${a.toLowerCase()}) → transacção <b>local</b>, sem 2PC`
    : `${dinheiro(v, ma)} → <b>${dinheiro(conv, mb)}</b> · participantes: <b>db-${a.toLowerCase()}</b> e <b>db-${b.toLowerCase()}</b>`;
}
["change", "input"].forEach((ev) => $("#form-tx").addEventListener(ev, (e) => {
  if (e.target.name === "pausa_ms") $("#pausa-val").textContent = e.target.value / 1000 + " s";
  actualizarConversao();
}));

const COR_FASE = { INICIO: "var(--info)", FASE1_PREPARE: "var(--info)", VOTOS: "var(--eu)", PAUSA: "var(--aviso)", DECISAO: "var(--acento)",
  FASE2_COMMIT: "var(--ok)", FASE2_ROLLBACK: "var(--erro)", CONCLUIDA: "var(--ok)", FALHA_SIMULADA: "var(--erro)" };
const DESC_FASE = { INICIO: "Coordenador regista o início no log (NFS)", FASE1_PREPARE: "Fase 1 — pede a cada nó que prepare (PREPARE TRANSACTION)",
  VOTOS: "Votos recebidos dos participantes", PAUSA: "Janela de falha entre as fases", DECISAO: "Decisão gravada no log — ponto sem retorno",
  FASE2_COMMIT: "Fase 2 — COMMIT PREPARED", FASE2_ROLLBACK: "Fase 2 — ROLLBACK PREPARED", CONCLUIDA: "Transacção concluída", FALHA_SIMULADA: "Coordenador interrompido" };

$("#form-tx").addEventListener("submit", async (e) => {
  e.preventDefault();
  const f = e.target, btn = f.querySelector("button[type=submit]");
  const corpo = { origem: f.origem.value, destino: f.destino.value, valor: Number(f.valor.value) };
  if (ehOperador() && f.falha.value) corpo.falha = f.falha.value;
  if (ehOperador() && Number(f.pausa_ms.value)) corpo.pausa_ms = Number(f.pausa_ms.value);
  const caixa = $("#tx-resultado");
  const [a, b] = [corpo.origem.slice(0, 2), corpo.destino.slice(0, 2)];
  caixa.innerHTML = `<h3>Protocolo Two-Phase Commit</h3>${participantes(a, b)}
    <div class="espera"><div class="roda"></div><div>A executar… ${corpo.pausa_ms ? `pausa de ${corpo.pausa_ms / 1000} s entre as fases — pode derrubar um nó agora` : "pedido assinado (HMAC) enviado ao coordenador"}</div></div>`;
  btn.disabled = true;
  try {
    const r = await pedir("/api/transferir", { metodo: "POST", corpo, assinado: true });
    await desenharTx(r.dados, a, b);
  } catch (ex) { caixa.innerHTML += `<div class="veredicto mau">Erro de rede: ${esc(ex.message)}</div>`; }
  btn.disabled = false;
  obterContas().then(prepararTransferir);
});
function participantes(a, b, votos = {}) {
  const p = (r) => { const id = `db-${r.toLowerCase()}`; const v = votos[id]?.voto;
    return `<div class="part"><b>${id}</b><small>${NOME_REGIAO[r]} · ${MOEDA[r]}</small><br><span class="voto ${v === "SIM" ? "sim" : v === "NAO" ? "nao" : ""}">${v ? "voto " + v : "aguarda"}</span></div>`; };
  return `<div class="participantes">${p(a)}<div class="coord">⇄<span>coordenador</span></div>${a === b ? '<div class="part"><b>mesmo nó</b><small>transacção local</small></div>' : p(b)}</div>`;
}
async function desenharTx(d, a, b) {
  const caixa = $("#tx-resultado");
  if (d.resultado === "EM_FILA") { caixa.innerHTML = `<h3>Transferência aceite em fila</h3>${blocoFila(d)}`; return; }
  if (d.erro) { caixa.innerHTML = `<h3>Protocolo Two-Phase Commit</h3><div class="veredicto mau">${esc(d.erro)}</div>`; return; }
  const votos = d.etapas?.find((e) => e.fase === "VOTOS")?.votos || {};
  const tecnico = `${participantes(a, b, votos)}<ol class="linha-tempo" id="lt"></ol>`;
  caixa.innerHTML = ehOperador()
    ? `<h3>Protocolo Two-Phase Commit <span class="etiqueta">${d.txId}</span> <span class="etiqueta">coordenador ${d.coordenador}</span></h3>${tecnico}<div id="tx-fim"></div>`
    : `<h3>Comprovativo de transferência</h3>${recibo(d)}<div id="tx-fim"></div><details class="tecnico"><summary>Ver detalhes técnicos (Two-Phase Commit)</summary>${tecnico}</details>`;
  for (const e of d.etapas || []) {
    $("#lt").insertAdjacentHTML("beforeend", `<li style="--c:${COR_FASE[e.fase] || "var(--info)"}"><time>${hora(e.hora)}</time><b>${e.fase}</b><p>${esc(DESC_FASE[e.fase] || "")}${e.detalhe ? " · " + esc(e.detalhe) : ""}</p></li>`);
    await espera(320);
  }
  let v;
  if (d.resultado === "COMMIT" && !d.pendente_recuperacao) v = `<div class="veredicto ok">✔ COMMIT em todos os participantes<small>${d.origem ? `−${dinheiro(d.origem.debito, d.origem.moeda)} · +${dinheiro(d.destino.credito, d.destino.moeda)}` : d.tipo}</small></div>`;
  else if (d.pendente_recuperacao) v = `<div class="veredicto aviso">⚠ COMMIT decidido — um participante não respondeu<small>a recuperação conclui quando o nó voltar</small></div>`;
  else if (d.resultado === "COORDENADOR_CAIU") v = `<div class="veredicto aviso">⚠ Coordenador interrompido (${d.decisao ? "depois" : "antes"} da decisão)<small>${d.decisao ? "o outro nó de API vai concluir com COMMIT" : "presumed abort: ROLLBACK após 40 s"}</small></div>`;
  else v = `<div class="veredicto mau">✖ ROLLBACK — nenhum saldo foi alterado<small>${esc(d.motivo || "")}</small></div>`;
  $("#tx-fim").innerHTML = v + (d.integridade ? `<div class="hashes"><div><b>SHA-256 do pedido</b> ${d.integridade.sha256_corpo}</div><div><b>nonce</b> ${d.integridade.nonce}</div>${d.hash_tx ? `<div><b>hash da transacção</b> ${d.hash_tx}</div>` : ""}</div>` : "");
}
function recibo(d) {
  const ok = d.resultado === "COMMIT";
  const l = (k, v) => `<div class="recibo-linha"><span>${k}</span><b>${v}</b></div>`;
  return `<div class="recibo">${l("Estado", ok ? '<span style="color:var(--ok)">Concluída</span>' : '<span style="color:var(--erro)">Recusada</span>')}
    ${d.origem ? l("De", d.origem.conta) + l("Para", d.destino.conta) + l("Valor debitado", dinheiro(d.origem.debito, d.origem.moeda)) + l("Valor creditado", dinheiro(d.destino.credito, d.destino.moeda)) : ""}
    ${l("Referência", d.txId)}${l("Data", new Date().toLocaleString("pt-PT"))}</div>`;
}
async function carregarPendentes(alvo = "#pendentes") {
  const r = await pedir("/api/transacoes/pendentes");
  const linhas = Object.entries(r.dados.pendentes || {}).flatMap(([no, l]) => Array.isArray(l) ? l.map((x) => ({ no, ...x })) : [{ no, gid: "—", prepared: null, offline: true }]);
  $(alvo).innerHTML = `<h3>Transacções preparadas (pg_prepared_xacts) <span class="etiqueta">actualiza a cada 3 s</span></h3>` +
    (linhas.length ? `<table class="tabela"><tr><th>Nó</th><th>GID</th><th>Preparada às</th></tr>${linhas.map((l) => `<tr><td>${l.no}</td><td>${l.offline ? '<span style="color:var(--erro)">nó offline</span>' : l.gid}</td><td>${l.prepared ? hora(l.prepared) : "—"}</td></tr>`).join("")}</table>`
      : `<div class="subtle">Nenhuma transacção à espera da fase 2.</div>`);
}

// ============================================================
// BANCO PARCEIRO (Saga + XML)
// ============================================================
function realcarXml(x) {
  if (!x) return "";
  const bonito = x.replace(/></g, ">\n<").replace(/(<\/?[A-Za-z][^>]*>)\n(?=[^<\n])/g, "$1");
  let nivel = 0;
  const linhas = bonito.split("\n").map((l) => {
    if (/^<\//.test(l)) nivel--;
    const out = "  ".repeat(Math.max(nivel, 0)) + l;
    if (/^<[A-Za-z][^>]*[^/]>$/.test(l) && !/<\//.test(l) && !/^<\?/.test(l)) nivel++;
    return out;
  }).join("\n");
  return esc(linhas).replace(/(&lt;\/?)([\w:]+)/g, '$1<span class="tag">$2</span>').replace(/([\w:]+)=(&quot;[^&]*&quot;)/g, '<span class="attr">$1</span>=$2').replace(/&gt;([^&<]+)&lt;/g, '&gt;<span class="txt">$1</span>&lt;');
}
async function carregarParceiro() {
  await obterContas();
  const so = sessao.utilizador.conta;
  $("#saga-origem").innerHTML = cacheContas.filter((c) => podeTodasContas() || c.id === so).map((c) => `<option value="${c.id}">${c.id} · ${esc(c.titular)} — ${dinheiro(c.saldo, c.moeda)}</option>`).join("");
  if (!ehOperador()) return;   // os saldos do banco parceiro são informação interna
  const r = await pedir("/api/parceiro/contas");
  const caixa = $("#parceiro-contas");
  if (!r.ok) { caixa.innerHTML = `<h3>Contas no banco parceiro</h3><div class="veredicto mau">${esc(r.dados.erro)} ${esc(r.dados.detalhe || "")}</div>`; return; }
  caixa.innerHTML = `<h3>Contas no banco parceiro <span class="etiqueta">legacy-bank · Java 21</span> <span class="etiqueta">HMAC ${r.dados.integridade_resposta ? "✔" : "✖"}</span></h3>
    ${r.dados.contas.map((c) => `<div class="conta"><div>${esc(c.Titular)}<small>${c.Id}</small></div><span class="saldo">${dinheiro(c.Saldo, c.Moeda)}</span></div>`).join("")}`;
}
$("#form-saga").addEventListener("submit", async (e) => {
  e.preventDefault();
  const f = e.target, btn = f.querySelector("button[type=submit]");
  const corpo = { origem: f.origem.value, conta_parceiro: f.conta_parceiro.value, valor: Number(f.valor.value) };
  if (ehOperador() && f.simular_falha.checked) corpo.simular_falha = true;
  const caixa = $("#saga-resultado");
  caixa.innerHTML = `<h3>Execução da Saga</h3><div class="espera"><div class="roda"></div>A executar T1 (débito local) e T2 (pedido XML ao Java)…</div>`;
  btn.disabled = true;
  const r = await pedir("/api/parceiro/transferir", { metodo: "POST", corpo, assinado: true });
  btn.disabled = false;
  const d = r.dados;
  if (d.erro) { caixa.innerHTML = `<h3>Execução da Saga</h3><div class="veredicto mau">${esc(d.erro)}</div>`; return; }
  if (d.resultado === "EM_FILA") { caixa.innerHTML = `<h3>Envio aceite em fila</h3>${blocoFila(d)}`; return; }
  const corPasso = (p) => p.estado === "FALHOU" ? "var(--erro)" : p.passo.startsWith("C1") ? "var(--aviso)" : p.passo === "FIM" ? "var(--acento)" : "var(--ok)";
  caixa.innerHTML = ehOperador()
    ? `<h3>Execução da Saga <span class="etiqueta">${d.saga}</span></h3><ol class="linha-tempo" id="lts"></ol><div id="saga-fim"></div>`
    : `<h3>Comprovativo · banco parceiro</h3><div class="recibo"><div class="recibo-linha"><span>Estado</span><b style="color:${d.resultado === "CONCLUIDA" ? "var(--ok)" : "var(--aviso)"}">${d.resultado === "CONCLUIDA" ? "Concluída" : d.resultado === "COMPENSADA" ? "Não executada — valor devolvido" : "Recusada"}</b></div><div class="recibo-linha"><span>Para</span><b>${esc(corpo.conta_parceiro)}</b></div><div class="recibo-linha"><span>Referência</span><b>${d.saga}</b></div></div><div id="saga-fim"></div><details class="tecnico"><summary>Ver detalhes técnicos (Saga + XML)</summary><ol class="linha-tempo" id="lts"></ol><div id="saga-xml"></div></details>`;
  for (const p of d.passos) {
    $("#lts").insertAdjacentHTML("beforeend", `<li style="--c:${corPasso(p)}"><time>${hora(p.hora)}</time><b>${p.passo}</b><p>${esc(p.detalhe || p.resultado || "")}</p></li>`);
    await espera(320);
  }
  const v = d.resultado === "CONCLUIDA" ? `<div class="veredicto ok">✔ Saga concluída<small>${d.resposta_parceiro?.ReferenciaParceiro || ""}</small></div>`
    : d.resultado === "COMPENSADA" ? `<div class="veredicto aviso">↺ Saga compensada — débito estornado<small>${esc(d.motivo || "")}</small></div>`
    : `<div class="veredicto mau">✖ Saga abortada no T1<small>${esc(d.motivo || "")}</small></div>`;
  const xmlHtml = (d.xml_enviado ? `<div class="xml-par"><div><h4>XML enviado · Node.js → Java</h4><pre class="xml">${realcarXml(d.xml_enviado)}</pre></div>
    <div><h4>XML recebido · Java → Node.js</h4><pre class="xml">${realcarXml(d.xml_recebido || "(sem resposta)")}</pre></div></div>` : "");
  if (ehOperador()) $("#saga-fim").innerHTML = v + xmlHtml;
  else { $("#saga-fim").innerHTML = v; $("#saga-xml").innerHTML = xmlHtml; }
  carregarParceiro();
});


// ============================================================
// CLIENTES (operador)
// ============================================================
async function carregarClientes() {
  const r = await pedir("/api/clientes");
  if (!r.ok) { $("#lista-clientes").innerHTML = `<div class="veredicto mau">${esc(r.dados.erro)}</div>`; return; }
  const cl = r.dados.clientes.filter((c) => c.papel === "CLIENTE");
  $("#n-clientes").textContent = `${cl.length} cliente(s)`;
  const opc = cl.map((c) => `<option value="${c.conta}">${c.conta} · ${esc(c.nome)} (${c.moeda})</option>`).join("");
  ["#dep-conta", "#lev-conta"].forEach((sel) => { const v = $(sel).value; $(sel).innerHTML = opc; if (v) $(sel).value = v; });
  obterMoedas().then(previewConversoes);
  $("#lista-clientes").innerHTML = cl.length ? `<table class="tabela"><tr><th>Utilizador</th><th>Nome</th><th>Conta</th><th>Fragmento</th><th style="text-align:right">Saldo</th><th></th></tr>${cl.map((c) =>
    `<tr><td>${esc(c.utilizador)}</td><td>${esc(c.nome)}</td><td>${c.conta}</td><td>db-${c.conta.slice(0, 2).toLowerCase()}</td><td style="text-align:right">${c.saldo == null ? '<span style="color:var(--erro)">offline</span>' : dinheiro(c.saldo, c.moeda)}</td>
     <td>${tem("OPERADOR,BALCAO") ? `<button class="btn btn-perigo" data-remover="${esc(c.utilizador)}">Remover</button>` : ""}</td></tr>`).join("")}</table>`
    : '<div class="vazio">Ainda não há clientes. Abra a primeira conta no formulário ao lado, ou use "Abrir conta online" no ecrã de login.</div>';
  $$("[data-remover]").forEach((b) => b.addEventListener("click", async () => {
    if (!confirm(`Remover o cliente '${b.dataset.remover}', a sua conta e todos os movimentos?`)) return;
    const x = await pedir(`/api/clientes/${encodeURIComponent(b.dataset.remover)}`, { metodo: "DELETE", assinado: true, cabecalhos: await assinar("") });
    x.ok ? toast(`Cliente ${x.dados.utilizador} removido (conta ${x.dados.conta?.id || "—"})`) : toast(x.dados.erro, true);
    carregarClientes();
  }));
}
$("#form-balcao").addEventListener("submit", async (e) => {
  e.preventDefault();
  const f = e.target, dados = Object.fromEntries(new FormData(f));
  const r = await pedir("/api/registar", { metodo: "POST", corpo: dados });
  const passos = (r.dados.passos || []).map((p) => `<div class="${p.estado === "OK" ? "ok" : "falhou"}">${p.estado === "OK" ? "✔" : "✖"} ${p.passo} — ${esc(p.detalhe)}</div>`).join("");
  const dep = r.dados.deposito_inicial;
  const depTxt = !dep ? "" : dep.erro ? `<div class="veredicto mau" style="margin-top:8px">Depósito inicial falhou: ${esc(dep.erro)}</div>`
    : dep.resultado === "EM_FILA" ? `<div class="veredicto aviso" style="margin-top:8px">Depósito inicial em fila (${esc(dep.aguarda.join(", "))} indisponível)</div>`
    : `<div class="passos-saga"><div class="ok">✔ DEPOSITO_INICIAL — ${esc(dep.cambio)} · saldo ${dinheiro(dep.saldo, dep.moeda)}</div></div>`;
  $("#balcao-res").innerHTML = (r.ok ? `<div class="veredicto ok" style="margin-top:14px">Conta ${r.dados.conta.id} aberta para ${esc(r.dados.utilizador)}</div>` : `<div class="veredicto mau" style="margin-top:14px">${esc(r.dados.erro)}</div>`) + `<div class="passos-saga">${passos}</div>` + depTxt;
  if (r.ok) { f.nome.value = ""; f.cidade.value = ""; f.utilizador.value = ""; }
  carregarClientes();
});



// ============================================================
// MOEDAS, CONVERSÃO, DEPÓSITO E LEVANTAMENTO
// ============================================================
let moedasInfo = null;
async function obterMoedas() { if (!moedasInfo) moedasInfo = (await pedir("/api/moedas")).dados; return moedasInfo; }
const taxaUSD = (m) => moedasInfo?.moedas.find((x) => x.codigo === m)?.valor_em_usd;
function previewConversoes() {
  if (!moedasInfo) return;
  $$("form").forEach((f) => {
    const saida = f.querySelector(".conv-saida"); if (!saida) return;
    const valor = Number(f.querySelector(".conv-valor")?.value || 0), moeda = f.querySelector(".conv-moeda")?.value;
    const conta = f.querySelector(".conv-conta")?.value;
    const regiao = conta ? conta.slice(0, 2) : f.querySelector("[name=regiao]")?.value;
    const destino = moedasInfo.moeda_por_regiao[regiao];
    if (!destino || !moeda || !(valor > 0)) { saida.innerHTML = "A conta guarda o valor na moeda da sua região."; return; }
    const conv = Math.round(valor * taxaUSD(moeda) / taxaUSD(destino) * 100) / 100;
    const verbo = f.dataset.tipo === "levantar" ? "debitado na conta" : "creditado na conta";
    saida.innerHTML = moeda === destino ? `${dinheiro(valor, moeda)} — mesma moeda da conta (${destino})`
      : `${dinheiro(valor, moeda)} → <b>${dinheiro(conv, destino)}</b> ${verbo} · 1 ${moeda} = ${(taxaUSD(moeda) / taxaUSD(destino)).toPrecision(5)} ${destino}`;
  });
}
document.addEventListener("input", (e) => { if (e.target.closest("form") && e.target.matches(".conv-valor,.conv-moeda,.conv-conta,[name=regiao]")) previewConversoes(); });
document.addEventListener("change", (e) => { if (e.target.closest("form") && e.target.matches(".conv-valor,.conv-moeda,.conv-conta,[name=regiao]")) previewConversoes(); });

function blocoFila(d) {
  return `<div class="veredicto aviso">⧗ Operação aceite e em fila<small>${esc(d.id)}</small></div>
    <p class="subtle" style="margin-top:10px">${esc(d.mensagem || "")}</p>
    <p class="subtle">Acompanhe em <a style="color:var(--acento);cursor:pointer" onclick="mostrar('${tem("CLIENTE") ? "conta" : "fila"}')">${tem("CLIENTE") ? "A minha conta" : "Fila de operações"}</a>.</p>`;
}
function resultadoOp(r) {
  if (r.status === 202) return blocoFila(r.dados);
  if (!r.ok) return `<div class="veredicto mau">${esc(r.dados.erro)}</div>`;
  const d = r.dados;
  return `<div class="veredicto ok">✔ ${d.operacao === "LEVANTAMENTO" ? "Levantamento" : "Depósito"} efectuado<small>${esc(d.txId)}</small></div>
    <div class="recibo" style="margin-top:10px"><div class="recibo-linha"><span>Conta</span><b>${d.conta} (${d.fragmento})</b></div>
    <div class="recibo-linha"><span>${d.operacao === "LEVANTAMENTO" ? "Entregue ao cliente" : "Entregue pelo cliente"}</span><b>${esc(d.entregue)}</b></div>
    <div class="recibo-linha"><span>Câmbio</span><b>${esc(d.cambio)}</b></div>
    ${d.depositante ? `<div class="recibo-linha"><span>Depositante</span><b>${esc(d.depositante)}</b></div>` : ""}
    ${d.metodo ? `<div class="recibo-linha"><span>Forma</span><b>${d.metodo === "CODIGO" ? "Código de levantamento" : "Titular presente · PIN confirmado"}</b></div>` : ""}
    <div class="recibo-linha"><span>Novo saldo</span><b>${dinheiro(d.saldo, d.moeda)}</b></div></div>
    <button type="button" class="btn" style="margin-top:12px" data-comprovativo="${esc(d.txId)}" data-conta="${esc(d.conta)}"><svg class="ic" aria-hidden="true"><use href="icones.svg#i-download"/></svg>Comprovativo (PDF)</button>`;
}
// ---------- Balcão: depósito e levantamento em 2 passos (verificar -> confirmar) ----------
const contaTexto = (f) => f.conta.selectedOptions[0]?.textContent || f.conta.value;
function alternarCampos(f) {
  if (f.id === "form-deposito") {
    const terceiro = f.quem.value === "terceiro";
    f.querySelector(".so-terceiro").hidden = !terceiro;
    f.depositante.required = terceiro; f.documento.required = terceiro;
    const usd = Number(f.valor.value || 0) * (taxaUSD(f.moeda.value) || 0);
    const precisa = usd >= 1000;
    f.querySelector(".so-origem").hidden = !precisa; f.origem.required = precisa;
  } else {
    const cod = f.metodo.value === "CODIGO";
    f.querySelector(".so-pin").hidden = cod; f.querySelector(".so-codigo").hidden = !cod;
    f.valor.required = !cod; f.codigo.required = cod; f.documento_conferido.required = !cod;
  }
  cancelarConfirmacao(f);
}
function cancelarConfirmacao(f) {
  const c = f.querySelector(".op-confirmar"); c.hidden = true; c.innerHTML = "";
  f.querySelector("button[type=submit]").hidden = false;
}
["#form-deposito", "#form-levantamento"].forEach((sel) => {
  const f = $(sel);
  f.addEventListener("change", (e) => { if (e.target.name !== "pin") alternarCampos(f); });
  f.addEventListener("input", (e) => { if (["valor", "moeda", "codigo", "depositante", "documento"].includes(e.target.name)) alternarCampos(f); });
  f.addEventListener("submit", (e) => { e.preventDefault(); pedirConfirmacao(f); });
});
function linhaRecibo(rot, val) { return `<div class="recibo-linha"><span>${rot}</span><b>${val}</b></div>`; }
function pedirConfirmacao(f) {
  const dep = f.id === "form-deposito", c = f.querySelector(".op-confirmar");
  f.querySelector(".op-res").innerHTML = "";
  let corpo = "", extra = "";
  if (dep) {
    corpo = linhaRecibo("Conta", esc(contaTexto(f))) + linhaRecibo("Valor entregue", dinheiro(Number(f.valor.value), f.moeda.value))
      + linhaRecibo("Depositante", f.quem.value === "terceiro" ? `${esc(f.depositante.value)} · ${esc(f.documento.value)}` : "O próprio titular")
      + (f.origem.value ? linhaRecibo("Origem dos fundos", esc(f.origem.value)) : "");
    extra = `<p class="subtle nota-campo">Conte as notas na presença do cliente antes de confirmar.</p>`;
  } else if (f.metodo.value === "CODIGO") {
    corpo = linhaRecibo("Conta", esc(contaTexto(f))) + linhaRecibo("Código", esc(f.codigo.value.replace(/\D/g, "")));
    extra = `<p class="subtle nota-campo">O valor a entregar é o reservado no código. Só funciona uma vez.</p>`;
  } else {
    corpo = linhaRecibo("Conta", esc(contaTexto(f))) + linhaRecibo("Valor a entregar", dinheiro(Number(f.valor.value), f.moeda.value)) + linhaRecibo("Documento", "conferido ✔");
    extra = `<div class="terminal-pin">
        <div class="terminal-topo"><svg class="ic" aria-hidden="true"><use href="icones.svg#i-smartphone"/></svg> Terminal do cliente</div>
        <p>Vire o terminal para o cliente. Ele confirma o levantamento com a <b>sua palavra-passe</b> do Internet Banking.</p>
        <input type="password" name="pin" placeholder="palavra-passe do cliente" autocomplete="off">
      </div>`;
  }
  c.innerHTML = `<div class="confirmacao"><div class="confirmacao-titulo">Confirme os dados</div><div class="recibo">${corpo}</div>${extra}
    <div class="confirmacao-acoes"><button type="button" class="btn btn-primario" data-acao="confirmar">${dep ? "Confirmar depósito" : "Confirmar levantamento"}</button><button type="button" class="btn" data-acao="corrigir">Corrigir</button></div></div>`;
  c.hidden = false; f.querySelector("button[type=submit]").hidden = true;
  c.querySelector('[data-acao="corrigir"]').onclick = () => cancelarConfirmacao(f);
  c.querySelector('[data-acao="confirmar"]').onclick = () => executarBalcao(f);
  c.querySelector("[name=pin]")?.focus();
}
async function executarBalcao(f) {
  const dep = f.id === "form-deposito", btn = f.querySelector('[data-acao="confirmar"]');
  let corpo;
  if (dep) corpo = { conta: f.conta.value, valor: Number(f.valor.value), moeda: f.moeda.value, origem: f.origem.value || undefined,
    ...(f.quem.value === "terceiro" ? { depositante: f.depositante.value, documento: f.documento.value } : {}) };
  else if (f.metodo.value === "CODIGO") corpo = { conta: f.conta.value, metodo: "CODIGO", codigo: f.codigo.value };
  else {
    const pin = f.querySelector("[name=pin]").value;
    if (!pin) { toast("O cliente tem de introduzir a palavra-passe no terminal", true); return; }
    corpo = { conta: f.conta.value, metodo: "PIN", valor: Number(f.valor.value), moeda: f.moeda.value, documento_conferido: true, password_cliente: pin };
  }
  btn.disabled = true;
  const r = await pedir(`/api/${f.dataset.tipo}`, { metodo: "POST", corpo, assinado: true });
  btn.disabled = false;
  if (!r.ok && r.status !== 202 && /palavra-passe|PIN/i.test(r.dados.erro || "")) {   // PIN errado: fica no terminal para nova tentativa
    toast(r.dados.erro, true); const i = f.querySelector("[name=pin]"); if (i) { i.value = ""; i.focus(); } return;
  }
  cancelarConfirmacao(f);
  f.querySelector(".op-res").innerHTML = resultadoOp(r);
  if (r.ok) { if (dep) { f.depositante.value = ""; f.documento.value = ""; f.origem.value = ""; } else { f.codigo.value = ""; f.documento_conferido.checked = false; } }
  carregarClientes();
}

// ---------- Comprovativo PDF (qualquer movimento) ----------
async function abrirComprovativo(tx, conta) {
  const prefixo = typeof prefixoNo !== "undefined" ? prefixoNo : "api";
  const r = await fetch(`/${prefixo}/comprovativo.pdf?tx=${encodeURIComponent(tx)}&conta=${encodeURIComponent(conta)}`, { headers: { Authorization: `Bearer ${sessao.token}` } });
  if (!r.ok) { const j = await r.json().catch(() => ({})); toast(j.erro || "Não foi possível gerar o comprovativo", true); return; }
  const url = URL.createObjectURL(await r.blob());
  const a = document.createElement("a"); a.href = url; a.download = `comprovativo-${tx}.pdf`; document.body.appendChild(a); a.click(); a.remove();
  window.open(url, "_blank"); setTimeout(() => URL.revokeObjectURL(url), 60000);
}
document.addEventListener("click", (e) => { const b = e.target.closest("[data-comprovativo]"); if (b) abrirComprovativo(b.dataset.comprovativo, b.dataset.conta); });

// ---------- Cliente: códigos de levantamento ----------
async function carregarCodigos() {
  const [c, l] = await Promise.all([pedir("/api/minha-conta"), pedir("/api/codigos")]);
  const moeda = c.dados?.conta?.moeda || "";
  $("#cod-moeda").textContent = moeda ? `(${moeda})` : "";
  const lista = l.dados?.codigos || [];
  $("#cod-lista").innerHTML = lista.length ? lista.map((k) => `<div class="codigo-activo">
      <div><b>${dinheiro(k.valor, k.moeda)}</b><small>código ••••${esc(k.final)} · expira às ${new Date(k.expira_em).toLocaleTimeString("pt-PT", { hour: "2-digit", minute: "2-digit" })}</small></div>
      <button class="btn btn-perigo" data-cancelar-codigo="${esc(k.ref)}">Cancelar</button></div>`).join("")
    : '<div class="vazio">Não tem códigos activos.</div>';
}
$("#form-codigo").addEventListener("submit", async (e) => {
  e.preventDefault();
  const f = e.target, btn = f.querySelector("button[type=submit]"); btn.disabled = true;
  const r = await pedir("/api/codigos", { metodo: "POST", corpo: { valor: Number(f.valor.value) }, assinado: true });
  btn.disabled = false;
  $("#cod-res").innerHTML = r.ok ? `<div class="codigo-gerado">
      <span>Código de levantamento</span>
      <div class="codigo-digitos">${r.dados.codigo.replace(/(\d{3})(\d{3})/, "$1 $2")}</div>
      <small>${dinheiro(r.dados.valor, r.dados.moeda)} · conta ${esc(r.dados.conta)} · válido até às ${new Date(r.dados.expira_em).toLocaleTimeString("pt-PT", { hour: "2-digit", minute: "2-digit" })}</small>
      <p>Guarde este código: por segurança, não volta a ser mostrado. Partilhe-o apenas com quem vai levantar.</p></div>`
    : `<div class="veredicto mau">${esc(r.dados.erro)}</div>`;
  carregarCodigos();
});
document.addEventListener("click", async (e) => {
  const b = e.target.closest("[data-cancelar-codigo]"); if (!b) return;
  const r = await pedir(`/api/codigos/${b.dataset.cancelarCodigo}`, { metodo: "DELETE", assinado: true });
  toast(r.ok ? "Código cancelado: o valor deixou de estar reservado" : r.dados.erro, !r.ok);
  carregarCodigos();
});


// ============================================================
// PAGAMENTOS (campo adaptado à entidade + confirmação + comprovativo)
// ============================================================
let saldoPag = null;
// Serviços disponíveis = os da REGIÃO da conta escolhida
const regiaoPag = () => ($("#pag-conta").value || "").slice(0, 2);
function servicosDaRegiao() {
  const lista = moedasInfo?.servicos_por_regiao?.[regiaoPag()] || {};
  const atual = $("#pag-entidade").value;
  $("#pag-entidade").innerHTML = Object.entries(lista).map(([k, v]) => `<option value="${k}">${esc(v.nome)}</option>`).join("");
  if (lista[atual]) $("#pag-entidade").value = atual;
  campoEntidade();
}
function campoEntidade() {
  const c = moedasInfo?.servicos_por_regiao?.[regiaoPag()]?.[$("#pag-entidade").value]; if (!c) return;
  const moeda = $("#pag-conta").selectedOptions[0]?.dataset.moeda || "";
  $("#pag-rotulo").textContent = c.rotulo;
  $("#pag-ref").placeholder = "ex.: " + c.exemplo;
  $("#pag-ref").pattern = c.regra.replace(/^\^|\$$/g, "");
  $("#pag-ref").title = c.ajuda;
  $("#pag-ajuda").textContent = `${c.ajuda} · mínimo ${c.minimo} ${moeda}`;
}
async function carregarPagamentos() {
  const m = await obterMoedas();
  if (tem("CLIENTE")) {
    const c = (await pedir("/api/minha-conta")).dados.conta;
    $("#pag-conta").innerHTML = `<option value="${c.id}" data-saldo="${c.saldo}" data-moeda="${c.moeda}">${c.id} · a minha conta — ${dinheiro(c.saldo, c.moeda)}</option>`;
  } else {
    await obterContas();
    $("#pag-conta").innerHTML = cacheContas.map((c) => `<option value="${c.id}" data-saldo="${c.saldo}" data-moeda="${c.moeda}">${c.id} · ${esc(c.titular)} — ${dinheiro(c.saldo, c.moeda)}</option>`).join("");
  }
  $("#pag-moeda").textContent = `(${$("#pag-conta").selectedOptions[0]?.dataset.moeda || ""})`;
  servicosDaRegiao();
}
$("#pag-entidade").addEventListener("change", campoEntidade);
$("#pag-conta").addEventListener("change", () => { $("#pag-moeda").textContent = `(${$("#pag-conta").selectedOptions[0]?.dataset.moeda || ""})`; servicosDaRegiao(); });

// Passo 1: "Continuar" -> resumo para confirmar
$("#form-pagamento").addEventListener("submit", (e) => {
  e.preventDefault();
  const f = e.target, corpo = Object.fromEntries(new FormData(f)); corpo.valor = Number(corpo.valor);
  const op = f.conta.selectedOptions[0], moeda = op.dataset.moeda, saldo = Number(op.dataset.saldo);
  const l = (k, v) => `<div class="recibo-linha"><span>${k}</span><b>${v}</b></div>`;
  $("#pag-resultado").innerHTML = `<h3>Confirmar pagamento</h3><div class="recibo">
    ${l("Entidade", esc(moedasInfo.servicos_por_regiao[corpo.conta.slice(0, 2)][corpo.entidade].nome))}${l(esc($("#pag-rotulo").textContent), esc(corpo.referencia))}
    ${l("Conta a debitar", corpo.conta)}${l("Valor", dinheiro(corpo.valor, moeda))}${l("Saldo após o pagamento", dinheiro(saldo - corpo.valor, moeda))}</div>
    ${saldo - corpo.valor < 0 ? '<div class="veredicto mau">Saldo insuficiente para este pagamento</div>' : ""}
    <div style="display:flex;gap:8px;margin-top:6px"><button class="btn btn-primario" id="pag-confirmar" ${saldo - corpo.valor < 0 ? "disabled" : ""}>Confirmar pagamento</button><button class="btn" id="pag-cancelar">Cancelar</button></div>`;
  $("#pag-cancelar").onclick = () => ($("#pag-resultado").innerHTML = '<h3>Comprovativo</h3><div class="vazio">Pagamento cancelado.</div>');
  // Passo 2: pedido real, assinado (HMAC)
  $("#pag-confirmar").onclick = async () => {
    $("#pag-confirmar").disabled = true;
    const r = await pedir("/api/pagar", { metodo: "POST", corpo, assinado: true });
    const d = r.dados;
    $("#pag-resultado").innerHTML = `<h3>Comprovativo de pagamento</h3>` + (r.status === 202 ? blocoFila(d) : !r.ok ? `<div class="veredicto mau">${esc(d.erro)}</div>` :
      `<div class="veredicto ok">✔ Pagamento efectuado</div>
       ${d.codigo_recarga ? `<div class="codigo-recarga"><span>Código Credelec — introduza no contador</span><b>${d.codigo_recarga}</b><small>≈ ${d.kwh_estimados} kWh</small></div>` : ""}
       ${d.recarga ? `<div class="aviso-cache" style="color:var(--ok);border-color:#34d39955;background:#34d39914">✔ ${esc(d.recarga)}</div>` : ""}
       <div class="recibo" style="margin-top:12px">${l("Entidade", esc(d.entidade))}${l(esc(d.campo), esc(d.referencia))}${l("Conta", d.conta)}${l("Valor", dinheiro(d.debitado, d.moeda))}
       ${l("Saldo após", dinheiro(d.saldo, d.moeda))}${l("Comprovativo da entidade", d.comprovativo_entidade)}${l("Transacção", d.txId)}${l("Data", new Date().toLocaleString("pt-PT"))}</div>`);
    if (r.ok) { f.referencia.value = ""; carregarPagamentos(); }
  };
});

// ============================================================
// EXTRACTO (+ PDF)
// ============================================================
async function carregarExtratoVista() {
  const f = $("#form-extrato");
  if (!f.de.value) { const h = new Date(); f.ate.value = h.toISOString().slice(0, 10); f.de.value = new Date(h.getFullYear(), h.getMonth(), 1, 12).toISOString().slice(0, 10); }
  $("#ext-conta-lbl").hidden = tem("CLIENTE");
  if (!tem("CLIENTE")) { await obterContas(); const v = f.conta.value; f.conta.innerHTML = cacheContas.map((c) => `<option value="${c.id}">${c.id} · ${esc(c.titular)}</option>`).join(""); if (v) f.conta.value = v; }
}
const qsExtrato = () => { const f = $("#form-extrato"); const p = new URLSearchParams({ de: f.de.value, ate: f.ate.value }); if (!tem("CLIENTE")) p.set("conta", f.conta.value); return p.toString(); };
$("#form-extrato").addEventListener("submit", async (e) => {
  e.preventDefault();
  const r = await pedir(`/api/extrato?${qsExtrato()}`);
  const d = r.dados, caixa = $("#ext-resultado");
  if (!r.ok) { caixa.innerHTML = `<div class="veredicto mau">${esc(d.erro)}</div>`; return; }
  const m = (v) => dinheiro(v, d.moeda);
  caixa.innerHTML = `<h3>${esc(d.titular)} <span class="etiqueta">${d.conta}</span> <span class="etiqueta">${d.fragmento}</span> <span class="etiqueta">${d.periodo.de} a ${d.periodo.ate}</span></h3>
    <div class="resumo-extrato"><div><span>Saldo inicial</span><b>${m(d.saldo_inicial)}</b></div><div><span>Créditos</span><b class="mov-credito">${m(d.total_creditos)}</b></div><div><span>Débitos</span><b class="mov-debito">${m(d.total_debitos)}</b></div><div><span>Saldo final</span><b>${m(d.saldo_final)}</b></div></div>
    ${d.movimentos.length ? `<table class="tabela"><tr><th>Data</th><th>Descrição</th><th style="text-align:right">Débito</th><th style="text-align:right">Crédito</th><th style="text-align:right">Saldo</th></tr>
      ${d.movimentos.map((x) => `<tr><td>${new Date(x.data).toLocaleString("pt-PT")}</td><td>${esc(x.descricao)}</td><td style="text-align:right" class="mov-debito">${x.debito != null ? m(x.debito) : ""}</td><td style="text-align:right" class="mov-credito">${x.credito != null ? m(x.credito) : ""}</td><td style="text-align:right">${m(x.saldo)}</td></tr>`).join("")}</table>`
      : '<div class="subtle">Sem movimentos no período.</div>'}
    <div class="hashes"><div><b>código de verificação</b> ${d.codigo_verificacao}</div></div>`;
});
$("#btn-pdf").addEventListener("click", async () => {
  const b = $("#btn-pdf"); b.disabled = true;
  try {
    const prefixo = typeof prefixoNo !== "undefined" ? prefixoNo : "api";
    const r = await fetch(`/${prefixo}/extrato.pdf?${qsExtrato()}`, { headers: { Authorization: `Bearer ${sessao.token}` } });
    if (!r.ok) { const j = await r.json().catch(() => ({})); toast(j.erro || "Falha ao gerar o PDF", true); return; }
    const url = URL.createObjectURL(await r.blob());
    const a = document.createElement("a"); a.href = url;
    a.download = (r.headers.get("Content-Disposition") || "").match(/filename="([^"]+)"/)?.[1] || "extracto.pdf";
    document.body.appendChild(a); a.click(); a.remove();
    window.open(url, "_blank");                       // abre também para imprimir
    setTimeout(() => URL.revokeObjectURL(url), 60000);
  } finally { b.disabled = false; }
});

// ============================================================
// FILA DE OPERAÇÕES
// ============================================================
function descreverOp(i) {
  const d = i.dados || {};
  if (i.tipo === "TRANSFERENCIA") return `${d.origem} → ${d.destino} · ${d.valor}`;
  if (i.tipo === "PARCEIRO") return `${d.origem} → ${d.conta_parceiro} (parceiro) · ${d.valor}`;
  if (i.tipo === "PAGAMENTO") return `${d.conta} · ${d.entidade} ref. ${d.referencia} · ${d.valor}`;
  return `${d.conta} · ${d.valor} ${d.moeda || ""}`;
}
function tabelaFila(lista) {
  return `<table class="tabela"><tr><th>Criada</th><th>Operação</th><th>Detalhes</th><th>Aguarda</th><th>Estado</th><th>Executada</th></tr>
    ${lista.map((i) => `<tr><td>${new Date(i.criado_em).toLocaleTimeString("pt-PT")}<br><small style="color:var(--apagado)">aceite por ${esc(i.aceite_por || "")}</small></td><td>${i.tipo}</td><td>${esc(descreverOp(i))}</td>
      <td>${esc((i.aguarda || []).join(", "))}${i.tentativas ? `<br><small style="color:var(--apagado)">${i.tentativas} tentativa(s)</small>` : ""}</td>
      <td><span class="estado-fila ${i.estado}">${i.estado}</span>${i.motivo_falha && i.estado === "FALHADA" ? `<br><small style="color:var(--erro)">${esc(i.motivo_falha)}</small>` : ""}</td>
      <td>${i.executada_em ? new Date(i.executada_em).toLocaleTimeString("pt-PT") + `<br><small style="color:var(--apagado)">por ${esc(i.executada_por)}</small>` : "—"}</td></tr>`).join("")}</table>`;
}
async function carregarFila() {
  const r = await pedir("/api/fila");
  $("#fila-lista").innerHTML = r.ok ? (r.dados.fila.length ? tabelaFila(r.dados.fila) : '<div class="vazio">Fila vazia: todas as regiões estão a processar normalmente.</div>') : `<div class="veredicto mau">${esc(r.dados.erro)}</div>`;
}


// ============================================================
// FUNCIONÁRIOS (administrador)
// ============================================================
const DESC_PAPEL = {
  BALCAO: "Vê: Clientes, Contas, Transferências, Pagamentos, Extracto, Fila. Não vê: Infraestrutura, Auditoria.",
  TECNICO: "Vê: Infraestrutura, transacções preparadas, log do 2PC, Fila. Não vê: saldos, clientes, auditoria. Não movimenta dinheiro.",
  AUDITOR: "Vê (só leitura): Auditoria, log do 2PC, Contas, Clientes, Extracto, Fila. Não deposita, não transfere, não remove.",
  OPERADOR: "Administrador: todos os papéis e simulação de falhas.",
};
const COR_PAPEL = { OPERADOR: "var(--acento)", BALCAO: "var(--info)", TECNICO: "var(--aviso)", AUDITOR: "var(--eu)" };
$("#func-papel").addEventListener("change", () => ($("#func-desc").textContent = DESC_PAPEL[$("#func-papel").value]));
async function carregarFuncionarios() {
  $("#func-desc").textContent = DESC_PAPEL[$("#func-papel").value];
  const r = await pedir("/api/funcionarios");
  if (!r.ok) { $("#lista-func").innerHTML = `<div class="veredicto mau">${esc(r.dados.erro)}</div>`; return; }
  const l = r.dados.funcionarios;
  $("#n-func").textContent = `${l.length} funcionário(s)`;
  $("#lista-func").innerHTML = `<table class="tabela"><tr><th>Utilizador</th><th>Nome</th><th>Papel</th><th>Registado</th><th></th></tr>${l.map((f) =>
    `<tr><td>${esc(f.utilizador)}</td><td>${esc(f.nome)}</td><td><span class="estado-fila" style="background:#ffffff10;color:${COR_PAPEL[f.papel]}">${f.papel}</span></td>
     <td>${f.criado_em ? new Date(f.criado_em).toLocaleDateString("pt-PT") + (f.criado_por ? `<br><small style="color:var(--apagado)">por ${esc(f.criado_por)}</small>` : "") : '<small style="color:var(--apagado)">de origem</small>'}</td>
     <td>${f.papel !== "OPERADOR" && f.utilizador !== sessao.utilizador.utilizador ? `<button class="btn btn-perigo" data-rem-func="${esc(f.utilizador)}">Remover</button>` : ""}</td></tr>`).join("")}</table>`;
  $$("[data-rem-func]").forEach((b) => b.addEventListener("click", async () => {
    if (!confirm(`Remover o funcionário '${b.dataset.remFunc}'? Deixa de conseguir entrar.`)) return;
    const x = await pedir(`/api/funcionarios/${encodeURIComponent(b.dataset.remFunc)}`, { metodo: "DELETE", assinado: true });
    x.ok ? toast(`Funcionário ${x.dados.removido.utilizador} removido`) : toast(x.dados.erro, true);
    carregarFuncionarios();
  }));
}
$("#form-funcionario").addEventListener("submit", async (e) => {
  e.preventDefault();
  const f = e.target, corpo = Object.fromEntries(new FormData(f));
  const r = await pedir("/api/funcionarios", { metodo: "POST", corpo, assinado: true });
  $("#func-res").innerHTML = r.ok
    ? `<div class="veredicto ok">✔ ${esc(r.dados.funcionario.nome)} registado como ${r.dados.funcionario.papel}<small>entra com ${esc(corpo.utilizador)} / ${esc(corpo.password)}</small></div>`
    : `<div class="veredicto mau">${esc(r.dados.erro)}</div>`;
  if (r.ok) { f.nome.value = ""; f.utilizador.value = ""; }
  carregarFuncionarios();
});

// ============================================================
// AUDITORIA
// ============================================================
async function carregarAuditoria() {
  if (tem("OPERADOR,AUDITOR")) {
  const a = await pedir("/api/audit");
  $("#audit-lista").innerHTML = (a.dados.registos || []).slice(-60).reverse().map((l) =>
    `<div class="log-linha"><time>${hora(l.hora)}</time><span class="no-tag">${esc(l.no)}</span><span class="ev">${esc(l.evento)}</span><span class="det">${esc([l.origem && `${l.origem} → ${l.destino}`, l.utilizador, l.conta, l.valor, l.resultado, l.por && `por ${l.por}`, l.tx || l.saga, l.mensagem, l.ip].filter(Boolean).join(" · "))}</span></div>`).join("") || '<div class="subtle">Sem registos.</div>';
  }
  if (tem("OPERADOR,TECNICO,AUDITOR")) {
    const p = await pedir("/api/2pc/log");
    $("#log2pc").innerHTML = (p.dados.ultimas || []).slice().reverse().map((l) =>
      `<div class="log-linha"><time>${hora(l.hora)}</time><span class="no-tag">${esc(l.no)}</span><span class="ev" style="color:${COR_FASE[l.fase] || "var(--info)"}">${esc(l.fase)}</span><span class="det">${esc(l.tx)}${l.detalhe ? " · " + esc(l.detalhe) : ""}</span></div>`).join("");
  }
}

// ============================================================
// SEGURANÇA
// ============================================================
const b64url = (s) => JSON.parse(decodeURIComponent(escape(atob(s.replace(/-/g, "+").replace(/_/g, "/")))));
async function carregarSeguranca() {
  const [h, p, s] = sessao.token.split(".");
  const cab = b64url(h), conteudo = b64url(p);
  const v = await pedir("/api/eu");
  $("#jwt").innerHTML = `<div class="jwt-partes"><span class="h">${h}</span>.<span class="p">${p}</span>.<span class="s">${s}</span></div>
    <dl class="jwt-campos">
      <dt>algoritmo</dt><dd>${cab.alg} (RSA + SHA-256, assimétrico)</dd>
      <dt>emissor</dt><dd>${conteudo.iss} → audiência ${conteudo.aud}</dd>
      <dt>utilizador</dt><dd>${conteudo.sub} · ${conteudo.papel}${conteudo.conta ? " · " + conteudo.conta : ""}</dd>
      <dt>emitido</dt><dd>${new Date(conteudo.iat * 1000).toLocaleString("pt-PT")}</dd>
      <dt>expira</dt><dd>${new Date(conteudo.exp * 1000).toLocaleString("pt-PT")}</dd>
      <dt>jti</dt><dd>${conteudo.jti}</dd>
      <dt>validado por</dt><dd style="color:var(--ok)">${v.dados.validado_por || "—"} — localmente, só com a chave pública</dd>
    </dl>`;
}
function registarAtaque(titulo, r, esperadoBloqueado = true) {
  const bloqueado = r.status >= 400;
  $("#ataque-res").insertAdjacentHTML("afterbegin", `<div class="log-linha ${bloqueado ? "bloqueado" : "aceite"}"><span class="ev" style="color:${bloqueado ? "var(--erro)" : "var(--ok)"}">${bloqueado ? "BLOQUEADO" : "ACEITE"} ${r.status}</span><b>${esc(titulo)}</b><br><span class="det">${esc(r.dados.erro || r.dados.resultado || "")} ${esc(r.dados.detalhe || "")}</span></div>`);
}
const contaPropria = () => sessao.utilizador.conta || "AF-001";
const destinoTeste = () => (contaPropria() === "AF-002" ? "AF-001" : "AF-002");
$$("[data-ataque]").forEach((b) => b.addEventListener("click", async () => {
  b.disabled = true;
  const corpo = JSON.stringify({ origem: contaPropria(), destino: destinoTeste(), valor: 1 });
  try {
    switch (b.dataset.ataque) {
      case "semtoken": registarAtaque("Pedido sem token JWT", await pedir("/api/contas", { semToken: true })); break;
      case "forjado": {
        const [h, p, s] = sessao.token.split(".");
        const falso = { ...b64url(p), papel: "OPERADOR" };
        const p2 = btoa(unescape(encodeURIComponent(JSON.stringify(falso)))).replace(/=+$/, "").replace(/\+/g, "-").replace(/\//g, "_");
        registarAtaque("Token com papel alterado para OPERADOR", await pedir("/api/transacoes/pendentes", { semToken: true, cabecalhos: { Authorization: `Bearer ${h}.${p2}.${s}` } }));
        break;
      }
      case "adulterado": {
        const cab = await assinar(corpo);
        registarAtaque("Assinado com valor 1, enviado com valor 1000", await pedir("/api/transferir", { metodo: "POST", corpo: corpo.replace('"valor":1', '"valor":1000'), cabecalhos: cab }));
        break;
      }
      case "replay": {
        const cab = await assinar(corpo);
        registarAtaque("Pedido original (legítimo)", await pedir("/api/transferir", { metodo: "POST", corpo, cabecalhos: cab }));
        registarAtaque("O MESMO pedido reenviado (replay)", await pedir("/api/transferir", { metodo: "POST", corpo, cabecalhos: cab }));
        break;
      }
      case "antigo": registarAtaque("Timestamp de há 2 minutos", await pedir("/api/transferir", { metodo: "POST", corpo, cabecalhos: await assinar(corpo, Date.now() - 120000) })); break;
    }
  } catch (ex) { toast(ex.message, true); }
  b.disabled = false;
}));

// ---------------- arranque ----------------
if (sessao?.token && ((sessao.utilizador.papel === "CLIENTE") === (MODO === "CLIENTE"))) entrar();


/* ---------- Ícones nos títulos dos cartões (aplicado também ao conteúdo dinâmico) ---------- */
const ICONE_TITULO = [
  [/abrir conta/i, "user-plus", "c-verde"], [/depósito/i, "piggy-bank", "c-verde"], [/levantamento/i, "banknote", "c-laranja"],
  [/comprovativo|recibo/i, "receipt", "c-verde"], [/saga|parceiro/i, "building-2", "c-violeta"],
  [/two-phase|2pc|preparadas|coordenador/i, "network", "c-azul"], [/transfer|envio/i, "send", "c-azul"],
  [/pagamento|confirmar pagamento/i, "zap", "c-laranja"], [/movimentos|extracto/i, "chart-line", "c-ciano"],
  [/fila/i, "hourglass", "c-laranja"], [/funcion/i, "id-card", "c-violeta"], [/clientes/i, "users", "c-azul"],
  [/abrir conta/i, "user-plus", "c-verde"], [/depósito/i, "piggy-bank", "c-verde"], [/levantamento/i, "banknote", "c-laranja"],
  [/auditoria/i, "scroll-text", "c-ciano"], [/token|jwt/i, "key-round", "c-laranja"], [/ataques/i, "shield-check", "c-rosa"],
  [/contas/i, "coins", "c-azul"],
];
function decorarTitulos(raiz) {
  raiz.querySelectorAll(".cartao h3:not([data-ic])").forEach((h) => {
    h.dataset.ic = "1";
    const m = ICONE_TITULO.find(([re]) => re.test(h.textContent));
    if (!m) return;
    h.insertAdjacentHTML("afterbegin", `<i class="chip ${m[2]}"><svg class="ic" aria-hidden="true"><use href="icones.svg#i-${m[1]}"/></svg></i>`);
  });
}
const _main = document.querySelector("main");
if (_main) { decorarTitulos(_main); new MutationObserver(() => decorarTitulos(_main)).observe(_main, { childList: true, subtree: true }); }


/* ---------- Nome de utilizador: normalizar enquanto se escreve ----------
   "Lurdes Machava" -> "lurdes.machava" (minúsculas, sem acentos, espaços -> ponto),
   para cumprir a regra 3-20 caracteres [a-z0-9._-] sem o browser recusar o formulário. */
function normalizarUtilizador(v) {
  return v.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase().replace(/\s+/g, ".").replace(/[^a-z0-9._-]/g, "").slice(0, 20);
}
document.querySelectorAll('form:not(#form-login) input[name="utilizador"]').forEach((i) => {
  i.addEventListener("input", () => { const n = normalizarUtilizador(i.value); if (n !== i.value) i.value = n; });
  i.setAttribute("autocapitalize", "none"); i.setAttribute("spellcheck", "false");
});
alternarCampos($("#form-deposito")); alternarCampos($("#form-levantamento"));


// ============================================================
// SIMULAR FALHAS a partir da consola (OPERADOR e TÉCNICO) — via o nó interno "orquestrador"
// ============================================================
const CONTROLAVEIS = new Set(["db-eu", "db-am", "db-af", "db-eu-rep", "db-am-rep", "db-af-rep", "api-1", "api-2", "legacy-bank"]);
const podeSimular = () => ["OPERADOR", "TECNICO"].includes(sessao?.utilizador?.papel);
const NOME_DC = { Lisboa: "Lisboa", NovaIorque: "Nova Iorque", Maputo: "Maputo" };
const NOS_DC = { Lisboa: "db-eu + cópia da África (db-af-rep)", NovaIorque: "db-am + cópia da Europa (db-eu-rep)", Maputo: "db-af + cópia da América (db-am-rep)" };
function desenharSimulador() {
  const el = $("#simulador");
  if (!el || el.dataset.feito || !podeSimular()) return;
  el.dataset.feito = "1";
  el.innerHTML = `<h3>Simular falhas</h3>
    <p class="subtle nota-campo">Derrube um datacenter inteiro (os 2 nós de base de dados que lá estão) e continue a fazer operações: cada região passa a ser servida pela sua cópia noutro datacenter. Para um nó só, use os botões em cada cartão.</p>
    <div class="sim-dcs">${Object.keys(NOME_DC).map((dc) => `
      <div class="sim-dc"><b>${NOME_DC[dc]}</b><small>${NOS_DC[dc]}</small>
        <div class="sim-dc-accoes"><button type="button" class="btn btn-perigo" data-sim-dc="${dc}" data-accao="parar">Derrubar</button><button type="button" class="btn" data-sim-dc="${dc}" data-accao="ligar">Ligar</button></div></div>`).join("")}
    </div>
    <div class="sim-rodape"><button type="button" class="btn btn-primario" data-sim-restabelecer>Restabelecer tudo</button><span class="subtle" id="sim-res">Liga os nós desligados e repõe as réplicas das regiões que tiveram failover.</span></div>`;
}
function confirmar(titulo, texto, rotulo = "Confirmar") {
  return new Promise((ok) => {
    const m = $("#modal"); $("#modal-titulo").textContent = titulo; $("#modal-texto").textContent = texto; $("#modal-sim").textContent = rotulo;
    m.hidden = false; $("#modal-nao").focus();
    const fim = (v) => { m.hidden = true; $("#modal-sim").onclick = $("#modal-nao").onclick = null; document.removeEventListener("keydown", tecla); ok(v); };
    const tecla = (e) => { if (e.key === "Escape") fim(false); };
    $("#modal-sim").onclick = () => fim(true); $("#modal-nao").onclick = () => fim(false);
    document.addEventListener("keydown", tecla);
  });
}
async function accaoSimulacao(caminho, corpo, aviso) {
  $("#sim-res") && ($("#sim-res").textContent = aviso);
  const r = await pedir(caminho, { metodo: "POST", corpo, assinado: true });
  const d = r.dados || {};
  const resumo = d.nos ? d.nos.map((x) => `${x.no} ${x.accao}`).join(" · ") : d.no ? `${d.no}: ${d.accao}` : d.regiao ? `${NOME_REGIAO[d.regiao]}: ${d.accao}` : null;
  const msg = r.ok || r.status === 202 ? (d.mensagem || resumo || "Feito") : d.erro || "Não foi possível";
  toast(msg, !(r.ok || r.status === 202));
  $("#sim-res") && ($("#sim-res").textContent = msg);
  setTimeout(carregarInfra, 1500);
}
document.addEventListener("click", async (e) => {
  const b = e.target.closest("[data-sim-no],[data-sim-repor],[data-sim-dc],[data-sim-restabelecer]");
  if (!b) return;
  if (b.dataset.simNo) {
    const no = b.dataset.simNo, parar = b.dataset.accao === "parar";
    if (parar && !(await confirmar(`Desligar ${no}?`, `O contentor ${no} vai ser parado, como numa falha real. Os outros nós continuam a servir o banco.`, "Desligar"))) return;
    return accaoSimulacao("/api/simulacao/no", { no, accao: b.dataset.accao }, `${parar ? "A desligar" : "A ligar"} ${no}…`);
  }
  if (b.dataset.simDc) {
    const dc = b.dataset.simDc, parar = b.dataset.accao === "parar";
    if (parar && !(await confirmar(`Derrubar o datacenter de ${NOME_DC[dc]}?`, `Param os nós ${NOS_DC[dc]}. As regiões afectadas passam para a cópia noutro datacenter.`, "Derrubar"))) return;
    return accaoSimulacao("/api/simulacao/datacenter", { nome: dc, accao: b.dataset.accao }, `${parar ? "A derrubar" : "A ligar"} ${NOME_DC[dc]}…`);
  }
  if (b.dataset.simRepor) {
    const reg = b.dataset.simRepor;
    if (!(await confirmar(`Repor a réplica de ${NOME_REGIAO[reg]}?`, "O nó vedado perde os dados antigos e volta a copiar tudo da primária actual. Nenhum dado se perde: está tudo na primária.", "Repor"))) return;
    return accaoSimulacao("/api/simulacao/repor", { regiao: reg }, `A repor ${NOME_REGIAO[reg]}…`);
  }
  if (b.dataset.simRestabelecer !== undefined) {
    if (!(await confirmar("Restabelecer tudo?", "Liga todos os nós desligados e repõe as réplicas das regiões que tiveram failover. Demora cerca de 1 minuto.", "Restabelecer"))) return;
    return accaoSimulacao("/api/simulacao/restabelecer", {}, "A restabelecer (cerca de 1 minuto)…");
  }
});
