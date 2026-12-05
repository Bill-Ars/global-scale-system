// ============================================================
// Global-Scale System — Nó de API (Bloco 4: + segurança)
// Node.js + Express
// ============================================================

const express = require("express");
const os = require("os");
const fs = require("fs/promises");
const path = require("path");
const https = require("https");
const http = require("http");
const crypto = require("crypto");
const fsSync = require("fs");
const { shards, shardDaConta } = require("./db");
const coord = require("./coordenador");
const { autenticar, exigirPapel, verificarAssinatura } = require("./seguranca");

// ============================================================
// PAPÉIS (separação de funções, como num banco real)
//   CLIENTE  — só a sua conta
//   BALCAO   — atende clientes: abre contas, deposita, consulta saldos
//   TECNICO  — opera a infraestrutura: estado dos nós, transacções presas. NÃO vê saldos
//   AUDITOR  — só leitura: auditoria, log do 2PC, contas. NÃO movimenta dinheiro
//   OPERADOR — administrador da demonstração (todos os papéis + simulação de falhas)
// ============================================================
const P = {
  verContas:     ["OPERADOR", "BALCAO", "AUDITOR"],
  verFila:       ["OPERADOR", "BALCAO", "TECNICO", "AUDITOR"],
  gerirClientes: ["OPERADOR", "BALCAO"],
  verClientes:   ["OPERADOR", "BALCAO", "AUDITOR"],
  infra:         ["OPERADOR", "TECNICO"],
  log2pc:        ["OPERADOR", "TECNICO", "AUDITOR"],
  auditoria:     ["OPERADOR", "AUDITOR"],
  movimentar:    ["OPERADOR", "BALCAO", "CLIENTE"],
  parceiroInfo:  ["OPERADOR", "AUDITOR"],
};
const legado = require("./legado");
const clientes = require("./clientes");
const ops = require("./operacoes");
const { ehIndisponivel, garantirEsquema, vigiarFragmentos, Fragmento } = require("./db");
// Cada failover (réplica promovida) fica no registo de auditoria do NFS
Fragmento.aoMudar = (e) => registarAuditoria("FAILOVER_BD", { regiao: e.regiao, de: e.anterior, para: e.activo, por: NODE_NAME, mensagem: `${e.accao} · ${e.motivo}` }).catch(() => {});

const app = express();
// CONCEITO 1: converte o JSON recebido em req.body
// (guarda também o corpo BRUTO, necessário para verificar a assinatura HMAC)
app.use(express.json({ verify: (req, res, buf) => { req.corpoBruto = buf.toString("utf8"); } }));

const CA = fsSync.readFileSync(process.env.CA_CERT || "/certs/ca.crt");

const PORT = process.env.PORT || 3000;
const NODE_NAME = process.env.NODE_NAME || os.hostname();
const PEERS = (process.env.PEERS || "").split(",").filter(Boolean);
const AUDIT_DIR = process.env.AUDIT_DIR || "/audit";
const AUDIT_FILE = path.join(AUDIT_DIR, "auditoria.log");

function meuIP() {
  for (const lista of Object.values(os.networkInterfaces())) {
    for (const i of lista) if (i.family === "IPv4" && !i.internal) return i.address;
  }
  return "desconhecido";
}

function pedirA(peer, caminho) {
  return new Promise((resolve) => {
    const inicio = Date.now();
    // HTTPS entre nós, validando o certificado do outro nó com a CA do projecto
    const req = https.get(`https://${peer}${caminho}`, { timeout: 2000, ca: CA }, (res) => {
      let dados = "";
      res.on("data", (p) => (dados += p));
      res.on("end", () => resolve({ peer, estado: "ONLINE", latencia_ms: Date.now() - inicio, resposta: JSON.parse(dados) }));
    });
    req.on("error", (e) => resolve({ peer, estado: "OFFLINE", erro: e.code || e.message }));
    req.on("timeout", () => { req.destroy(); resolve({ peer, estado: "OFFLINE", erro: "TIMEOUT" }); });
  });
}

async function registarAuditoria(evento, detalhe = {}) {
  const linha = JSON.stringify({ hora: new Date().toISOString(), no: NODE_NAME, evento, ...detalhe }) + "\n";
  await fs.appendFile(AUDIT_FILE, linha, "utf8");
  return linha.trim();
}

// ================= NÓ E REDE =================
// CONCEITO 2: app.get(caminho, função) define uma rota
// CONCEITO 3: res.json(objecto) responde em JSON
app.get("/info", (req, res) => {
  res.json({
    no: NODE_NAME, hostname: os.hostname(), ip: meuIP(),
    sistema_operativo: `${os.type()} ${os.release()}`, pid: process.pid, hora: new Date().toISOString(),
  });
});

app.get("/peers", async (req, res) => {
  const peers = await Promise.all(PEERS.map((p) => pedirA(p, "/info")));
  res.json({ origem: NODE_NAME, peers });
});

// ================= DFS (NFS) =================
// CONCEITO 4: app.post + req.body
app.post("/audit", autenticar, async (req, res) => {
  try {
    const registo = await registarAuditoria(req.body.evento || "TESTE", { mensagem: req.body.mensagem });
    res.status(201).json({ escrito_por: NODE_NAME, ficheiro: AUDIT_FILE, registo });
  } catch (e) {
    res.status(500).json({ erro: "Falha ao escrever no NFS", detalhe: e.message });
  }
});

app.get("/audit", autenticar, exigirPapel(...P.auditoria), async (req, res) => {
  try {
    const conteudo = await fs.readFile(AUDIT_FILE, "utf8");
    const registos = conteudo.trim().split("\n").filter(Boolean).map((l) => JSON.parse(l));
    res.json({ lido_por: NODE_NAME, ficheiro: AUDIT_FILE, total: registos.length, registos });
  } catch (e) {
    if (e.code === "ENOENT") return res.json({ lido_por: NODE_NAME, total: 0, registos: [] });
    res.status(500).json({ erro: "Falha ao ler o NFS", detalhe: e.message });
  }
});

// ================= BASE DE DADOS DISTRIBUÍDA =================
// req.params lê partes do URL: /contas/EU-001 -> req.params.id = "EU-001"
app.get("/contas/:id", autenticar, exigirPapel(...P.verContas, "CLIENTE"), async (req, res) => {
  if (req.utilizador.papel === "CLIENTE" && req.params.id !== req.utilizador.conta)
    return res.status(403).json({ erro: "Um cliente só pode consultar a sua própria conta" });
  try {
    const { regiao, pool } = shardDaConta(req.params.id);
    const r = await pool.query("SELECT * FROM contas WHERE id = $1", [req.params.id]);
    if (r.rowCount === 0) return res.status(404).json({ erro: "Conta não encontrada" });
    res.json({ servido_por: NODE_NAME, fragmento: regiao, no_bd: `db-${regiao.toLowerCase()}`, conta: r.rows[0] });
  } catch (e) {
    res.status(400).json({ erro: e.message });
  }
});

// Consulta global: os 3 fragmentos em paralelo
app.get("/contas", autenticar, exigirPapel(...P.verContas, "CLIENTE"), async (req, res) => {
  const cliente = req.utilizador.papel === "CLIENTE";
  const alvo = cliente ? Object.entries(shards).filter(([r]) => r === String(req.utilizador.conta).slice(0, 2)) : Object.entries(shards);
  const fragmentos = await Promise.all(
    alvo.map(async ([regiao, pool]) => {
      const no_bd = `db-${regiao.toLowerCase()}`;
      try {
        const r = cliente
          ? await pool.query("SELECT id, titular, regiao, moeda, saldo FROM contas WHERE id = $1", [req.utilizador.conta])
          : await pool.query("SELECT id, titular, regiao, moeda, saldo FROM contas ORDER BY id");
        if (!cliente) ops.guardarCache(`frag-${regiao}`, r.rows);
        return { regiao, no_bd, estado: "ONLINE", contas: r.rows };
      } catch (e) {
        const cache = !cliente ? await ops.lerCache(`frag-${regiao}`) : null;
        if (cache) return { regiao, no_bd, estado: "OFFLINE", erro: e.message, contas: cache.dados, desactualizado: true, cache_de: cache.guardado_em };
        return { regiao, no_bd, estado: "OFFLINE", erro: e.message };
      }
    })
  );
  res.json({ servido_por: NODE_NAME, fragmentos });
});

// Lista de destinos possíveis SEM saldos e com nome abreviado (privacidade)
app.get("/destinos", autenticar, async (req, res) => {
  const lista = await Promise.all(Object.entries(shards).map(async ([regiao, pool]) => {
    try {
      const r = await pool.query("SELECT id, titular, moeda FROM contas ORDER BY id");
      return r.rows.map((c) => {
        const [nome, ...resto] = c.titular.split(" (")[0].split(" ");
        const cidade = (c.titular.match(/\(([^)]+)\)/) || [])[1] || "";
        return { id: c.id, regiao, moeda: c.moeda, titular: `${nome} ${resto.length ? resto[resto.length - 1][0] + "." : ""}`.trim(), cidade };
      });
    } catch { return []; }
  }));
  res.json({ servido_por: NODE_NAME, destinos: lista.flat() });
});

// A minha conta: saldo + últimos movimentos (o operador pode indicar ?id=)
app.get("/minha-conta", autenticar, exigirPapel(...P.verContas, "CLIENTE"), async (req, res) => {
  const id = req.utilizador.papel === "CLIENTE" ? req.utilizador.conta : req.query.id;
  if (!id) return res.status(400).json({ erro: "Indique ?id=" });
  try {
    const { regiao, pool } = shardDaConta(id);
    const c = await pool.query("SELECT id, titular, moeda, saldo FROM contas WHERE id = $1", [id]);
    const m = await pool.query("SELECT tx_id, tipo, valor, descricao, saldo_apos, criado_em FROM movimentos WHERE conta_id = $1 ORDER BY id DESC LIMIT 25", [id]);
    const dados = { fragmento: regiao, no_bd: `db-${regiao.toLowerCase()}`, conta: c.rows[0], movimentos: m.rows };
    ops.guardarCache(`conta-${id}`, dados);
    res.json({ servido_por: NODE_NAME, ...dados, fila: await ops.listarFila(id) });
  } catch (e) {
    // Fragmento em baixo: devolve o ÚLTIMO ESTADO CONHECIDO (leitura desactualizada), em vez de falhar
    let cache = ehIndisponivel(e) ? await ops.lerCache(`conta-${id}`) : null;
    if (!cache && ehIndisponivel(e)) {   // sem cache da conta: usa a cache do fragmento (saldo, sem movimentos)
      const f = await ops.lerCache(`frag-${id.slice(0, 2)}`);
      const conta = f?.dados?.find((x) => x.id === id);
      if (conta) cache = { guardado_em: f.guardado_em, dados: { fragmento: id.slice(0, 2), no_bd: `db-${id.slice(0, 2).toLowerCase()}`, conta, movimentos: [] } };
    }
    if (cache) return res.json({ servido_por: NODE_NAME, ...cache.dados, desactualizado: true, cache_de: cache.guardado_em, aviso: `O fragmento ${cache.dados.no_bd} está indisponível. Mostra-se o último saldo conhecido; as novas operações ficam em fila.`, fila: await ops.listarFila(id) });
    res.status(503).json({ erro: "Fragmento indisponível", detalhe: e.message, fila: await ops.listarFila(id).catch(() => []) });
  }
});

// ================= CLIENTES: abertura de conta, depósitos, gestão =================
// Quem abriu a conta? Se vier um token válido de funcionário, regista-o; senão é auto-registo online
const jwtLib = require("jsonwebtoken");
const CHAVE_PUB = fsSync.readFileSync(process.env.JWT_PUBLIC_KEY || "/certs/jwt-public.pem");
function quemFez(req) {
  const t = (req.headers.authorization || "").replace(/^Bearer /, "");
  try { const u = jwtLib.verify(t, CHAVE_PUB, { algorithms: ["RS256"], issuer: "gsc-auth", audience: "gsc-api" }); return `${u.sub} (${u.papel})`; }
  catch { return "auto-registo online"; }
}
// Abrir conta (público: auto-registo online, ou o operador ao balcão)
app.post("/registar", async (req, res) => {
  try {
    const r = await clientes.abrirConta(req.body || {});
    const por = quemFez(req);
    await registarAuditoria("CONTA_ABERTA", { conta: r.conta.id, utilizador: r.utilizador, por }).catch(() => {});
    // Depósito inicial (só ao balcão: um funcionário autenticado), em qualquer das 5 moedas
    const dep = Number(req.body?.deposito_inicial || 0);
    if (dep > 0 && !por.startsWith("auto-registo")) {
      const dados = { conta: r.conta.id, valor: dep, moeda: req.body.moeda_deposito, origem: req.body.origem_fundos || "Depósito inicial na abertura de conta", agencia: req.utilizador?.agencia };
      try { r.deposito_inicial = await ops.depositar(dados, por); }
      catch (e) {
        r.deposito_inicial = ehIndisponivel(e) ? await ops.enfileirar("DEPOSITO", dados, por, e.message, [`db-${r.conta.regiao.toLowerCase()}`]) : { erro: e.message };
      }
    }
    res.status(201).json({ servido_por: NODE_NAME, ...r });
  } catch (e) { res.status(e.status || 500).json({ erro: e.message, passos: e.passos }); }
});

// Depósito ao balcão (operador, pedido assinado)
app.post("/depositar", autenticar, exigirPapel(...P.gerirClientes), verificarAssinatura, async (req, res) => {
  // só os campos conhecidos (nada de dados estranhos na fila do NFS)
  const b = req.body || {};
  req.body = { conta: b.conta, valor: b.valor, moeda: b.moeda, depositante: b.depositante, documento: b.documento, origem: b.origem, agencia: req.utilizador.agencia, txIdFixo: b.txIdFixo };
  try {
    const r = await ops.depositar(req.body, req.utilizador.sub);
    await registarAuditoria("DEPOSITO", { conta: r.conta, valor: r.cambio, tx: r.txId, por: req.utilizador.sub, mensagem: `depositante: ${r.depositante}${r.origem ? "; origem: " + r.origem : ""}` }).catch(() => {});
    res.json({ servido_por: NODE_NAME, ...r });
  } catch (e) { await responderOuEnfileirar(req, res, e, "DEPOSITO", req.body?.conta); }
});

// Lista de clientes com saldos (operador)
app.get("/clientes", autenticar, exigirPapel(...P.verClientes), async (req, res) => {
  try { res.json({ servido_por: NODE_NAME, clientes: await clientes.listarClientes() }); }
  catch (e) { res.status(e.status || 500).json({ erro: e.message }); }
});

// ---------- FUNCIONÁRIOS: só o administrador (OPERADOR) regista e remove ----------
app.get("/funcionarios", autenticar, exigirPapel("OPERADOR"), async (req, res) => {
  try { res.json({ servido_por: NODE_NAME, funcionarios: await clientes.listarFuncionarios() }); }
  catch (e) { res.status(e.status || 500).json({ erro: e.message }); }
});
app.post("/funcionarios", autenticar, exigirPapel("OPERADOR"), verificarAssinatura, async (req, res) => {
  try {
    const f = await clientes.criarFuncionario(req.body || {}, req.utilizador.sub);
    await registarAuditoria("FUNCIONARIO_CRIADO", { utilizador: f.utilizador, mensagem: f.papel, por: req.utilizador.sub }).catch(() => {});
    res.status(201).json({ servido_por: NODE_NAME, funcionario: f });
  } catch (e) { res.status(e.status || 500).json({ erro: e.message }); }
});
app.delete("/funcionarios/:utilizador", autenticar, exigirPapel("OPERADOR"), verificarAssinatura, async (req, res) => {
  if (req.params.utilizador === req.utilizador.sub) return res.status(400).json({ erro: "Não pode remover a sua própria conta" });
  try {
    const f = await clientes.removerFuncionario(req.params.utilizador);
    await registarAuditoria("FUNCIONARIO_REMOVIDO", { utilizador: f.utilizador, mensagem: f.papel, por: req.utilizador.sub }).catch(() => {});
    res.json({ servido_por: NODE_NAME, removido: f });
  } catch (e) { res.status(e.status || 500).json({ erro: e.message }); }
});

// Remover cliente (operador, pedido assinado)
app.delete("/clientes/:utilizador", autenticar, exigirPapel(...P.gerirClientes), verificarAssinatura, async (req, res) => {
  try {
    const r = await clientes.removerCliente(req.params.utilizador);
    await registarAuditoria("CLIENTE_REMOVIDO", { utilizador: r.utilizador, conta: r.conta?.id, por: req.utilizador.sub }).catch(() => {});
    res.json({ servido_por: NODE_NAME, ...r });
  } catch (e) { res.status(e.status || 500).json({ erro: e.message }); }
});

// Se o erro for "fragmento inacessível", a operação NÃO é recusada: vai para a fila (202 Accepted)
async function responderOuEnfileirar(req, res, e, tipo, conta) {
  if (ehIndisponivel(e) && conta) {
    let no; try { no = `db-${conta.slice(0, 2).toLowerCase()}`; } catch { no = "?"; }
    const f = await ops.enfileirar(tipo, req.body, req.utilizador.sub, e.message, [no]);
    await registarAuditoria("OPERACAO_EM_FILA", { tx: f.id, tipo, conta, por: req.utilizador.sub, mensagem: `${no} indisponível` }).catch(() => {});
    return res.status(202).json({ servido_por: NODE_NAME, ...f });
  }
  res.status(e.status || 500).json({ erro: e.message });
}

// Levantamento ao balcão (em qualquer das 5 moedas). Duas formas, como num banco real:
//   metodo "PIN"    -> titular presente: documento conferido + o cliente confirma com a SUA palavra-passe
//   metodo "CODIGO" -> levantamento sem cartão: código de 6 dígitos gerado pelo cliente no Internet Banking
app.post("/levantar", autenticar, exigirPapel(...P.gerirClientes), verificarAssinatura, async (req, res) => {
  const b = req.body || {}, metodo = b.metodo === "CODIGO" ? "CODIGO" : "PIN";
  let dados;
  try {
    if (!b.conta) return res.status(400).json({ erro: "Indique a conta" });
    if (metodo === "CODIGO") {
      const c = await ops.usarCodigo(b.conta, b.codigo);
      dados = { conta: b.conta, valor: c.valor, moeda: c.moeda, metodo, agencia: req.utilizador.agencia, txIdFixo: `lev_cod_${c.ref.slice(0, 12)}` };
      await registarAuditoria("CODIGO_LEVANTAMENTO_USADO", { conta: b.conta, valor: `${c.valor} ${c.moeda}`, por: req.utilizador.sub }).catch(() => {});
    } else {
      if (!b.documento_conferido) return res.status(400).json({ erro: "Confira o documento de identificação do titular antes de levantar" });
      const quem = await clientes.verificarCliente(b.conta, b.password_cliente);
      dados = { conta: b.conta, valor: b.valor, moeda: b.moeda, metodo, agencia: req.utilizador.agencia, txIdFixo: b.txIdFixo };
      await registarAuditoria("PIN_CLIENTE_CONFIRMADO", { conta: b.conta, utilizador: quem.utilizador, por: req.utilizador.sub }).catch(() => {});
    }
  } catch (e) {
    if (/PIN|palavra-passe/i.test(e.message)) await registarAuditoria("PIN_CLIENTE_RECUSADO", { conta: b.conta, por: req.utilizador.sub, mensagem: e.message }).catch(() => {});
    return res.status(e.status || 500).json({ erro: e.message });
  }
  req.body = dados;                                   // a palavra-passe do cliente NUNCA vai para a fila nem para os logs
  try {
    const r = await ops.levantar(dados, req.utilizador.sub);
    await registarAuditoria("LEVANTAMENTO", { conta: r.conta, valor: r.cambio, tx: r.txId, por: req.utilizador.sub, mensagem: metodo === "CODIGO" ? "com código" : "PIN confirmado" }).catch(() => {});
    res.json({ servido_por: NODE_NAME, ...r });
  } catch (e) {
    // Região em baixo: o dinheiro sai da caixa ANTES de o saldo ser confirmado. Para não arriscar
    // descobertos, aplica-se um LIMITE OFFLINE (como os bancos fazem no modo "stand-in"):
    // só até 500 USD e nunca acima do último saldo conhecido. Códigos já reservaram o valor.
    if (ehIndisponivel(e) && metodo === "PIN") {
      try {
        const v = ops.prepararValor(dados.conta, dados.valor, dados.moeda);
        const conhecido = await ops.saldoConhecido(dados.conta);
        const pendentes = (await ops.listarFila(dados.conta)).filter((i) => i.tipo === "LEVANTAMENTO" && ["PENDENTE", "EM_CURSO"].includes(i.estado))
          .reduce((s, i) => s + ops.prepararValor(i.dados.conta, i.dados.valor, i.dados.moeda).convertido, 0);
        const usd = v.valor * ops.EM_USD[v.moeda];
        if (usd > ops.LIMITE_OFFLINE_USD)
          return res.status(503).json({ erro: `A região da conta está indisponível. Em modo offline só se podem levantar até ${ops.LIMITE_OFFLINE_USD} USD (equivalente). Tente um valor menor ou aguarde a reposição.` });
        if (conhecido == null || v.convertido + pendentes > conhecido)
          return res.status(503).json({ erro: `A região da conta está indisponível e o valor excede o último saldo conhecido${conhecido != null ? ` (${(conhecido - pendentes).toFixed(2)} ${v.moedaConta} disponíveis)` : ""}. Aguarde a reposição.` });
      } catch (x) { return res.status(x.status || 503).json({ erro: x.message }); }
    }
    await responderOuEnfileirar(req, res, e, "LEVANTAMENTO", dados.conta);
  }
});

// Códigos de levantamento (só o próprio cliente, no Internet Banking)
app.get("/codigos", autenticar, exigirPapel("CLIENTE"), async (req, res) => {
  res.json({ servido_por: NODE_NAME, codigos: (await ops.listarCodigos(req.utilizador.conta)).map(({ criado_por, ...c }) => c) });
});
app.post("/codigos", autenticar, exigirPapel("CLIENTE"), verificarAssinatura, async (req, res) => {
  try {
    const c = await ops.gerarCodigo({ conta: req.utilizador.conta, valor: req.body?.valor }, req.utilizador.sub);
    await registarAuditoria("CODIGO_LEVANTAMENTO_GERADO", { conta: c.conta, valor: `${c.valor} ${c.moeda}`, por: req.utilizador.sub }).catch(() => {});
    res.status(201).json({ servido_por: NODE_NAME, ...c });
  } catch (e) { res.status(ehIndisponivel(e) ? 503 : e.status || 500).json({ erro: ehIndisponivel(e) ? "O fragmento da sua conta está indisponível: não é possível reservar o valor agora" : e.message }); }
});
app.delete("/codigos/:ref", autenticar, exigirPapel("CLIENTE"), verificarAssinatura, async (req, res) => {
  try { const c = await ops.cancelarCodigo(req.utilizador.conta, req.params.ref); res.json({ servido_por: NODE_NAME, cancelado: c.ref }); }
  catch (e) { res.status(e.status || 500).json({ erro: e.message }); }
});

// Comprovativo PDF de um movimento (cliente: só da sua conta)
app.get("/comprovativo.pdf", autenticar, exigirPapel(...P.verContas, "CLIENTE"), async (req, res) => {
  const conta = req.utilizador.papel === "CLIENTE" ? req.utilizador.conta : req.query.conta;
  try {
    const d = await ops.comprovativo(conta, String(req.query.tx || ""));
    const pdf = await ops.comprovativoPDF(d);
    res.set({ "Content-Type": "application/pdf", "Content-Disposition": `inline; filename="comprovativo-${d.tx_id}.pdf"` }).send(pdf);
  } catch (e) { res.status(ehIndisponivel(e) ? 503 : e.status || 500).json({ erro: ehIndisponivel(e) ? "Fragmento indisponível" : e.message }); }
});

// Pagamento de serviços (cliente na sua conta; balcão/administrador em qualquer conta)
app.post("/pagar", autenticar, exigirPapel(...P.movimentar), verificarAssinatura, async (req, res) => {
  if (req.utilizador.papel === "CLIENTE" && req.body?.conta !== req.utilizador.conta)
    return res.status(403).json({ erro: `Um cliente só pode pagar a partir da sua conta (${req.utilizador.conta})` });
  try {
    const r = await ops.pagar(req.body || {}, req.utilizador.sub);
    await registarAuditoria("PAGAMENTO", { conta: r.conta, valor: `${r.debitado} ${r.moeda}`, tx: r.txId, mensagem: `${r.codigo_entidade} ${r.referencia}`, por: req.utilizador.sub }).catch(() => {});
    res.json({ servido_por: NODE_NAME, ...r });
  } catch (e) { await responderOuEnfileirar(req, res, e, "PAGAMENTO", req.body?.conta); }
});

// Moedas, câmbios e entidades de pagamento
app.get("/moedas", (req, res) => res.json({ base: "USD", moedas: ops.MOEDAS.map((m) => ({ codigo: m, nome: ops.NOME_MOEDA[m], valor_em_usd: coord.EM_USD[m] })), moeda_por_regiao: coord.MOEDA, entidades: ops.ENTIDADES, servicos_por_regiao: ops.SERVICOS }));

// Fila de operações (à espera de um fragmento que esteja em baixo)
app.get("/fila", autenticar, async (req, res) => {
  const u = req.utilizador;
  if (u.papel !== "CLIENTE" && !P.verFila.includes(u.papel)) return res.status(403).json({ erro: "Acesso negado" });
  res.json({ servido_por: NODE_NAME, fila: await ops.listarFila(u.papel === "CLIENTE" ? u.conta : null) });
});

// Extracto (JSON) e extracto em PDF
function contaDoExtracto(req) {
  const u = req.utilizador;
  if (u.papel === "CLIENTE") return u.conta;
  if (!P.verContas.includes(u.papel)) throw Object.assign(new Error("Acesso negado"), { status: 403 });
  if (!req.query.conta) throw Object.assign(new Error("Indique ?conta="), { status: 400 });
  return req.query.conta;
}
app.get("/extrato", autenticar, async (req, res) => {
  try { res.json({ servido_por: NODE_NAME, ...(await ops.extrato(contaDoExtracto(req), req.query.de, req.query.ate)) }); }
  catch (e) { res.status(e.status || (ehIndisponivel(e) ? 503 : 500)).json({ erro: ehIndisponivel(e) ? "Fragmento indisponível: o extracto fica disponível quando o nó voltar" : e.message }); }
});
app.get("/extrato.pdf", autenticar, async (req, res) => {
  try {
    const d = await ops.extrato(contaDoExtracto(req), req.query.de, req.query.ate);
    const pdf = await ops.extratoPDF(d);
    await registarAuditoria("EXTRACTO_EMITIDO", { conta: d.conta, por: req.utilizador.sub, mensagem: `${d.periodo.de} a ${d.periodo.ate}` }).catch(() => {});
    res.set({ "Content-Type": "application/pdf", "Content-Disposition": `attachment; filename="extracto-${d.conta}-${d.periodo.de}-${d.periodo.ate}.pdf"` }).send(pdf);
  } catch (e) { res.status(e.status || (ehIndisponivel(e) ? 503 : 500)).json({ erro: ehIndisponivel(e) ? "Fragmento indisponível" : e.message }); }
});

// ================= TRANSACÇÕES DISTRIBUÍDAS (2PC) =================
// body: { origem, destino, valor, falha?, pausa_ms? }
// Segurança em 3 camadas: token válido -> assinatura/nonce válidos -> regras do papel
app.post("/transferir", autenticar, exigirPapel(...P.movimentar), verificarAssinatura, async (req, res) => {
  try {
    const u = req.utilizador;
    if (u.papel !== "OPERADOR" && (req.body.falha || req.body.pausa_ms))
      return res.status(403).json({ erro: "Simulação de falhas reservada ao administrador (OPERADOR)" });
    if (u.papel === "CLIENTE") {
      if (req.body.origem !== u.conta)
        return res.status(403).json({ erro: `Um cliente só pode transferir da sua conta (${u.conta})` });
      if (req.body.falha || req.body.pausa_ms)
        return res.status(403).json({ erro: "Simulação de falhas reservada ao papel OPERADOR" });
    }
    const r = await coord.transferir({ ...req.body, iniciado_por: u.sub, sha256_pedido: req.integridade.sha256_corpo });
    // Um participante estava INACESSÍVEL (não foi recusa de negócio): aceitar em fila em vez de rejeitar
    if (r.resultado === "ROLLBACK" && r.inacessiveis?.length && !r.recusa_negocio && !req.body.falha) {
      const f = await ops.enfileirar("TRANSFERENCIA", { origem: req.body.origem, destino: req.body.destino, valor: req.body.valor, descricao: req.body.descricao }, u.sub, r.motivo, r.inacessiveis);
      await registarAuditoria("OPERACAO_EM_FILA", { tx: f.id, tipo: "TRANSFERENCIA", origem: req.body.origem, destino: req.body.destino, por: u.sub, mensagem: `${r.inacessiveis.join(", ")} indisponível` }).catch(() => {});
      return res.status(202).json({ coordenador: NODE_NAME, ...f, tentativa: { txId: r.txId, etapas: r.etapas } });
    }
    await registarAuditoria("TRANSFERENCIA", {
      tx: r.txId, resultado: r.resultado, origem: req.body.origem, destino: req.body.destino, valor: req.body.valor, por: u.sub,
    }).catch(() => {});
    res.status(r.resultado === "COMMIT" ? 200 : 409).json({ coordenador: NODE_NAME, autenticado_como: u.sub, integridade: req.integridade, ...r });
  } catch (e) {
    res.status(400).json({ erro: e.message });
  }
});

app.get("/transacoes/pendentes", autenticar, exigirPapel(...P.infra), async (req, res) => {
  res.json({ consultado_por: NODE_NAME, pendentes: await coord.pendentesGlobais() });
});

app.get("/2pc/log", autenticar, exigirPapel(...P.log2pc), async (req, res) => {
  const log = await coord.lerLog2pc();
  res.json({ lido_por: NODE_NAME, total: log.length, ultimas: log.slice(-40) });
});

app.post("/2pc/recuperar", autenticar, exigirPapel(...P.infra), async (req, res) => {
  res.json({ executado_por: NODE_NAME, acoes: await coord.recuperar() });
});

app.get("/cambio", (req, res) => res.json({ base: "USD", moeda_por_fragmento: coord.MOEDA, valor_em_usd: coord.EM_USD }));

// ================= INTEROPERABILIDADE: BANCO PARCEIRO (Java + XML) =================
// Contas do banco parceiro (o legado responde em XML; aqui convertemos para JSON)
app.get("/parceiro/contas", autenticar, exigirPapel(...P.parceiroInfo), async (req, res) => {
  try { res.json({ servido_por: NODE_NAME, origem: "legacy-bank (Java, XML)", ...(await legado.contasParceiro()) }); }
  catch (e) { res.status(502).json({ erro: "Banco parceiro indisponível", detalhe: e.message }); }
});

// Transferência para o banco parceiro — padrão SAGA (com compensação)
// body: { origem, conta_parceiro, valor, simular_falha? }
app.post("/parceiro/transferir", autenticar, exigirPapel(...P.movimentar), verificarAssinatura, async (req, res) => {
  const u = req.utilizador;
  if (u.papel !== "OPERADOR" && req.body.simular_falha)
    return res.status(403).json({ erro: "Simulação de falhas reservada ao administrador (OPERADOR)" });
  if (u.papel === "CLIENTE" && req.body.origem !== u.conta)
    return res.status(403).json({ erro: `Um cliente só pode transferir da sua conta (${u.conta})` });
  if (u.papel === "CLIENTE" && req.body.simular_falha)
    return res.status(403).json({ erro: "Simulação de falhas reservada ao papel OPERADOR" });
  try {
    const r = await legado.transferirParaParceiro({ ...req.body, iniciado_por: u.sub });
    if (r.resultado === "ABORTADA" && r.inacessiveis?.length) {
      const f = await ops.enfileirar("PARCEIRO", { origem: req.body.origem, conta_parceiro: req.body.conta_parceiro, valor: req.body.valor }, u.sub, r.motivo, r.inacessiveis);
      return res.status(202).json({ coordenador: NODE_NAME, ...f });
    }
    await registarAuditoria("TRANSFERENCIA_PARCEIRO", { saga: r.saga, resultado: r.resultado, origem: req.body.origem, destino: req.body.conta_parceiro, por: u.sub }).catch(() => {});
    res.status(r.resultado === "CONCLUIDA" ? 200 : 409).json({ coordenador: NODE_NAME, ...r });
  } catch (e) {
    res.status(400).json({ erro: e.message });
  }
});

// ================= ESTADO DA INFRAESTRUTURA (para a consola web) =================
// Verifica, em paralelo, cada nó do sistema e devolve estado + latência
let verificacaoNfs = null, verificacaoNfsDesde = 0;   // evita acumular verificações se o NFS estiver pendurado
// Nós de BD para o painel: primário activo, réplica em sincronização, ou nó VEDADO (antigo primário com dados desactualizados)
function nosBD(frags, medidas) {
  const lista = [];
  for (const f of frags) {
    for (const nome of Object.keys(f.papeis)) {
      const papel = f.papeis[nome], activo = nome === f.activo;
      const funcao = papel === null ? null : activo ? "PRIMARIA" : papel === "replica" ? "REPLICA" : "VEDADO";
      lista.push({ id: nome, tipo: "bd", regiao: f.regiao, estado: papel ? "ONLINE" : "OFFLINE", funcao, activo,
        latencia_ms: papel ? f.ms : undefined, erro: papel ? undefined : (activo ? medidas[f.regiao]?.erro : null) || "sem resposta",
        ...(activo && medidas[f.regiao]?.estado === "ONLINE" ? { contas: medidas[f.regiao].contas, preparadas: medidas[f.regiao].preparadas } : {}) });
    }
  }
  return lista;
}

// ------------------------------------------------------------
// SIMULAÇÃO DE FALHAS a partir da consola (OPERADOR e TÉCNICO)
// A API não toca no Docker: pede ao nó interno "orquestrador", com pedidos assinados (HMAC).
// ------------------------------------------------------------
const CHAVE_ORQ = crypto.createHmac("sha256", process.env.HMAC_MASTER || "").update("gsc-orquestrador").digest("hex");
const DATACENTERS = { Lisboa: ["db-eu", "db-af-rep"], NovaIorque: ["db-am", "db-eu-rep"], Maputo: ["db-af", "db-am-rep"] };
function pedirOrq(caminho, dados) {
  return new Promise((ok, ko) => {
    const corpo = dados ? JSON.stringify(dados) : "", ts = Date.now(), metodo = dados ? "POST" : "GET";
    const assinatura = crypto.createHmac("sha256", CHAVE_ORQ).update(`${ts}\n${metodo}\n${caminho}\n${corpo}`).digest("hex");
    const req = http.request({ host: process.env.ORQ_HOST || "orquestrador", port: 4000, path: caminho, method: metodo,
      headers: { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(corpo), "X-Timestamp": ts, "X-Assinatura": assinatura } }, (r) => {
      const partes = []; r.on("data", (p) => partes.push(p));
      r.on("end", () => { let j = {}; try { j = JSON.parse(Buffer.concat(partes)); } catch {} r.statusCode === 200 ? ok(j) : ko(Object.assign(new Error(j.erro || `orquestrador: HTTP ${r.statusCode}`), { status: r.statusCode })); });
    });
    req.on("error", (e) => ko(Object.assign(new Error(`orquestrador indisponível (${e.message})`), { status: 503 })));
    req.setTimeout(70000, () => req.destroy(new Error("orquestrador não respondeu")));
    req.end(corpo);
  });
}
async function reporRegiao(regiao, por) {
  const f = shards[regiao], e = await f.estado();
  const outro = Object.keys(e.papeis).find((n) => n !== e.activo);
  if (e.papeis[e.activo] !== "primario") throw Object.assign(new Error(`A primária ${e.activo} não está acessível: não é seguro repor agora`), { status: 409 });
  if (e.papeis[outro] === "replica") return { regiao, accao: `${outro} já é réplica de ${e.activo}` };
  const r = await pedirOrq("/repor", { no: outro, origem: e.activo });
  await registarAuditoria("SIMULACAO_REPOR", { regiao, no: outro, origem: e.activo, por }).catch(() => {});
  return { regiao, ...r };
}
const simular = (fn) => async (req, res) => {
  try { res.json({ servido_por: NODE_NAME, ...(await fn(req.body || {}, req.utilizador.sub)) }); }
  catch (e) { res.status(e.status || 500).json({ erro: e.message }); }
};
app.get("/simulacao/estado", autenticar, exigirPapel(...P.infra), simular(async () => ({ ...(await pedirOrq("/estado")), datacenters: DATACENTERS })));
app.post("/simulacao/no", autenticar, exigirPapel(...P.infra), verificarAssinatura, simular(async ({ no, accao }, por) => {
  if (!["parar", "ligar"].includes(accao)) throw Object.assign(new Error("accao: parar ou ligar"), { status: 400 });
  const r = await pedirOrq(accao === "parar" ? "/parar" : "/ligar", { no });
  await registarAuditoria(accao === "parar" ? "SIMULACAO_DESLIGAR" : "SIMULACAO_LIGAR", { no, por }).catch(() => {});
  return r;
}));
app.post("/simulacao/datacenter", autenticar, exigirPapel(...P.infra), verificarAssinatura, simular(async ({ nome, accao }, por) => {
  const nos = DATACENTERS[nome];
  if (!nos) throw Object.assign(new Error("datacenter desconhecido"), { status: 400 });
  const r = [];
  for (const no of nos) r.push(await pedirOrq(accao === "ligar" ? "/ligar" : "/parar", { no }));
  await registarAuditoria(accao === "ligar" ? "SIMULACAO_DC_LIGAR" : "SIMULACAO_DC_FALHA", { datacenter: nome, nos: nos.join(", "), por }).catch(() => {});
  return { datacenter: nome, nos: r };
}));
app.post("/simulacao/repor", autenticar, exigirPapel(...P.infra), verificarAssinatura, simular(async ({ regiao }, por) => {
  if (!shards[regiao]) throw Object.assign(new Error("região: EU, AM ou AF"), { status: 400 });
  return reporRegiao(regiao, por);
}));
// Restabelecer tudo: liga os nós desligados e, passado o arranque, repõe as réplicas das regiões que tiveram failover.
// Responde logo (202) e trabalha em segundo plano; o painel mostra o progresso.
app.post("/simulacao/restabelecer", autenticar, exigirPapel(...P.infra), verificarAssinatura, async (req, res) => {
  try {
    const { nos } = await pedirOrq("/estado");
    const desligados = nos.filter((n) => n.existe && !n.a_correr).map((n) => n.nome);
    res.status(202).json({ servido_por: NODE_NAME, a_ligar: desligados, mensagem: "A restabelecer: os nós ligam-se e as réplicas são repostas (cerca de 1 minuto)" });
    for (const no of desligados) await pedirOrq("/ligar", { no }).catch(() => {});
    await new Promise((r) => setTimeout(r, desligados.length ? 20000 : 1000));
    await vigiarFragmentos().catch(() => {});
    for (const regiao of Object.keys(shards)) await reporRegiao(regiao, req.utilizador.sub).catch((e) => console.error(`[simulação] repor ${regiao}: ${e.message}`));
    await registarAuditoria("SIMULACAO_RESTABELECER", { ligados: desligados.join(", ") || "nenhum", por: req.utilizador.sub }).catch(() => {});
  } catch (e) { if (!res.headersSent) res.status(e.status || 500).json({ erro: e.message }); }
});

// Estado da replicação de cada fragmento (usado pelo painel e pelo script repor-replica.ps1)
app.get("/failover", autenticar, exigirPapel(...P.infra), async (req, res) => {
  res.json({ servido_por: NODE_NAME, fragmentos: await Promise.all(Object.values(shards).map((f) => f.estado())) });
});

async function medir(fn, limiteMs = 2500) {
  const t = Date.now();
  try {
    const extra = await Promise.race([fn(), new Promise((_, ko) => setTimeout(() => ko(new Error("sem resposta")), limiteMs))]);
    return { estado: "ONLINE", latencia_ms: Date.now() - t, ...(extra || {}) };
  } catch (e) { return { estado: "OFFLINE", erro: e.message }; }
}
function infoAuth() {
  return new Promise((ok, ko) => {
    https.get({ hostname: "auth", port: 3000, path: "/info", ca: CA, timeout: 2000 }, (r) => { r.resume(); r.statusCode === 200 ? ok({}) : ko(new Error("HTTP " + r.statusCode)); })
      .on("error", ko).on("timeout", function () { this.destroy(new Error("timeout")); });
  });
}
app.get("/estado", autenticar, exigirPapel(...P.infra), async (req, res) => {
  const bds = Object.entries(shards).map(([regiao, pool]) => medir(async () => {
    const c = await pool.query("SELECT count(*)::int AS contas FROM contas");
    const p = await pool.query("SELECT count(*)::int AS n FROM pg_prepared_xacts");
    return { contas: c.rows[0].contas, preparadas: p.rows[0].n, regiao };
  }));
  // Se uma verificação anterior ficou pendurada (o NFS não respondeu a uma operação), passados 10 s
  // começa uma nova — antes, uma única operação presa deixava o NFS "OFFLINE" no painel para sempre.
  if (!verificacaoNfs || Date.now() - verificacaoNfsDesde > 10000) {
    verificacaoNfsDesde = Date.now();
    const esta = verificacaoNfs = medir(async () => {
      await fs.access(AUDIT_DIR);                                   // o NFS responde?
      const st = await fs.stat(AUDIT_FILE).catch(() => null);
      return { auditoria_bytes: st ? st.size : 0 };
    }, 5000).finally(() => { if (verificacaoNfs === esta) verificacaoNfs = null; });
  }
  const pNfs = verificacaoNfs;   // guardar já: a verificação pode terminar (e limpar a variável) durante os awaits seguintes
  const frags = await Promise.all(Object.values(shards).map(async (f) => { const t = Date.now(); const e = await f.estado(); return { ...e, ms: Date.now() - t }; }));
  const [peers, bdEU, bdAM, bdAF, nfs, leg, auth] = await Promise.all([
    Promise.all(PEERS.map((p) => pedirA(p, "/info"))), ...bds, pNfs,
    medir(async () => { const r = await legado.pedirLegado("GET", "/info"); if (r.http !== 200) throw new Error("HTTP " + r.http); return {}; }),
    medir(infoAuth),
  ]);
  const nos = [
    { id: NODE_NAME, tipo: "api", ip: meuIP(), estado: "ONLINE", latencia_ms: 0, eu_mesmo: true },
    ...peers.map((p) => ({ id: p.peer.split(":")[0], tipo: "api", ip: p.resposta?.ip, estado: p.estado, latencia_ms: p.latencia_ms, erro: p.erro })),
    ...nosBD(frags, { EU: bdEU, AM: bdAM, AF: bdAF }),
    { id: "nfs-server", tipo: "nfs", ...nfs }, { id: "legacy-bank", tipo: "legado", ...leg }, { id: "auth", tipo: "auth", ...auth },
  ];
  res.json({ servido_por: NODE_NAME, hora: new Date().toISOString(), nos, failover: frags.map(({ regiao, activo, papeis, ultima_mudanca }) => ({ regiao, activo, papeis, ultima_mudanca })) });
});

// Quem sou eu? (dados do token já validado)
app.get("/eu", autenticar, (req, res) => res.json({ validado_por: NODE_NAME, utilizador: req.utilizador }));

// CONCEITO 5: middleware final para rotas inexistentes
app.use((req, res) => res.status(404).json({
  erro: "Rota inexistente",
  rotas: ["/info", "/peers", "GET/POST /audit", "/contas", "/contas/:id", "POST /transferir",
          "/transacoes/pendentes", "/2pc/log", "POST /2pc/recuperar", "/cambio", "/eu", "/parceiro/contas", "POST /parceiro/transferir", "/estado", "/failover", "/simulacao/estado", "POST /simulacao/no", "POST /simulacao/datacenter", "POST /simulacao/repor", "POST /simulacao/restabelecer", "/destinos", "/minha-conta", "POST /registar", "POST /depositar", "POST /levantar", "/codigos", "POST /codigos", "DELETE /codigos/:ref", "/comprovativo.pdf", "POST /pagar", "/moedas", "/fila", "/extrato", "/extrato.pdf", "/clientes", "DELETE /clientes/:u", "/funcionarios", "POST /funcionarios", "DELETE /funcionarios/:u"],
}));

// Servidor HTTPS (TLS) com o certificado deste nó, emitido pela CA do projecto
const opcoesTLS = {
  key: fsSync.readFileSync(process.env.TLS_KEY || `/certs/${NODE_NAME}.key`),
  cert: fsSync.readFileSync(process.env.TLS_CERT || `/certs/${NODE_NAME}.crt`),
};
https.createServer(opcoesTLS, app).listen(PORT, async () => {
  console.log(`[${NODE_NAME}] Express HTTPS na porta ${PORT} | IP ${meuIP()} | peers: ${PEERS.join(", ")}`);
  try { await registarAuditoria("NO_ARRANCOU", { ip: meuIP() }); }
  catch (e) { console.error(`[${NODE_NAME}] AVISO: NFS indisponível em ${AUDIT_DIR}: ${e.message}`); }

  // RECUPERAÇÃO do 2PC: ao arrancar e depois a cada 10 segundos
  const ronda = () => coord.recuperar()
    .then((a) => a.length && console.log(`[${NODE_NAME}] recuperação:`, a))
    .catch((e) => console.error(`[${NODE_NAME}] recuperação falhou: ${e.message}`));
  setTimeout(ronda, 3000);
  setInterval(ronda, 10_000);

  // FILA de operações: tenta executar as que aguardam um fragmento, a cada 5 s
  // (e garante as colunas novas do esquema em cada fragmento assim que estiver acessível)
  setInterval(() => vigiarFragmentos().then(() => garantirEsquema()).then(() => ops.processarFila()).then(() => ops.actualizarCaches()), 5000);
  garantirEsquema();
});
