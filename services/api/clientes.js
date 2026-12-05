// ============================================================
// clientes.js — Abertura de conta, depósitos e gestão de clientes
// ============================================================
//  ABERTURA DE CONTA = operação distribuída em 2 nós (Saga):
//    T1: criar a conta no fragmento da região (db-eu / db-am / db-af)
//    T2: criar o utilizador no nó auth
//    C1: se T2 falhar (ex.: nome de utilizador já usado) -> apagar a conta criada em T1
// ============================================================
const https = require("https");
const fs = require("fs");
const crypto = require("crypto");
const { shards, shardDaConta } = require("./db");

const CA = fs.readFileSync(process.env.CA_CERT || "/certs/ca.crt");
const CHAVE_SERVICO = crypto.createHmac("sha256", process.env.HMAC_MASTER).update("gsc-servico").digest("hex");
const MOEDA = { EU: "EUR", AM: "USD", AF: "MZN" };

// Pedido HTTPS ao nó auth, identificado com a chave de serviço
function pedirAuth(metodo, caminho, corpo = null) {
  return new Promise((ok, ko) => {
    const dados = corpo ? JSON.stringify(corpo) : null;
    const req = https.request({ hostname: "auth", port: 3000, path: caminho, method: metodo, ca: CA, timeout: 4000,
      headers: { "X-Chave-Servico": CHAVE_SERVICO, ...(dados ? { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(dados) } : {}) } },
      (res) => { let b = ""; res.on("data", (c) => (b += c)); res.on("end", () => { let j = {}; try { j = JSON.parse(b); } catch {} ok({ status: res.statusCode, dados: j }); }); });
    req.on("timeout", () => req.destroy(new Error("nó auth não respondeu")));
    req.on("error", ko);
    if (dados) req.write(dados);
    req.end();
  });
}

// ---------- ABRIR CONTA ----------
async function abrirConta({ nome, cidade, regiao, utilizador, password }) {
  regiao = String(regiao || "").toUpperCase();
  if (!shards[regiao]) throw Object.assign(new Error("Região inválida (EU, AM ou AF)"), { status: 400 });
  if (!nome || nome.trim().length < 3) throw Object.assign(new Error("Indique o nome completo"), { status: 400 });
  if (!cidade || !cidade.trim()) throw Object.assign(new Error("Indique a cidade"), { status: 400 });
  if (!/^[a-z0-9._-]{3,20}$/.test(utilizador || "")) throw Object.assign(new Error("Utilizador inválido (3-20 caracteres: letras minúsculas, números, . _ -)"), { status: 400 });
  if (!password || password.length < 6) throw Object.assign(new Error("A palavra-passe tem de ter pelo menos 6 caracteres"), { status: 400 });

  const pool = shards[regiao];
  const titular = `${nome.trim()} (${cidade.trim()})`;
  const passos = [];

  // T1 — criar a conta no fragmento certo, com um número sequencial por região
  const c = await pool.connect();
  let id;
  try {
    await c.query("BEGIN");
    await c.query("LOCK TABLE contas IN EXCLUSIVE MODE");   // evita números repetidos se api-1 e api-2 abrirem contas ao mesmo tempo
    const r = await c.query("SELECT COALESCE(MAX(SUBSTRING(id FROM 4)::int), 0) + 1 AS n FROM contas");
    id = `${regiao}-${String(r.rows[0].n).padStart(3, "0")}`;
    await c.query("INSERT INTO contas (id, titular, saldo) VALUES ($1, $2, 0)", [id, titular]);
    await c.query("COMMIT");
    passos.push({ passo: "T1_CRIAR_CONTA", estado: "OK", detalhe: `${id} criada em db-${regiao.toLowerCase()} (saldo 0 ${MOEDA[regiao]})` });
  } catch (e) {
    await c.query("ROLLBACK").catch(() => {});
    throw Object.assign(new Error(`Fragmento db-${regiao.toLowerCase()} indisponível: ${e.message}`), { status: 503 });
  } finally { c.release(); }

  // T2 — criar o utilizador no nó auth
  let r2;
  try { r2 = await pedirAuth("POST", "/utilizadores", { utilizador, password, nome: nome.trim(), conta: id }); }
  catch (e) { r2 = { status: 503, dados: { erro: e.message } }; }

  if (r2.status === 201) {
    passos.push({ passo: "T2_CRIAR_UTILIZADOR", estado: "OK", detalhe: `utilizador '${utilizador}' criado no nó auth` });
    return { resultado: "CONTA_ABERTA", conta: { id, titular, regiao, moeda: MOEDA[regiao], saldo: "0.00" }, utilizador, passos };
  }

  // C1 — compensação: apagar a conta criada em T1
  passos.push({ passo: "T2_CRIAR_UTILIZADOR", estado: "FALHOU", detalhe: r2.dados.erro });
  await pool.query("DELETE FROM contas WHERE id = $1", [id]).catch(() => {});
  passos.push({ passo: "C1_APAGAR_CONTA", estado: "OK", detalhe: `${id} removida (compensação)` });
  throw Object.assign(new Error(r2.dados.erro || "Falha ao criar utilizador"), { status: r2.status === 409 ? 409 : 503, passos });
}

// ---------- DEPÓSITO (operador, ao balcão) ----------
async function depositar({ conta, valor }, operador) {
  valor = Math.round(Number(valor) * 100) / 100;
  if (!(valor > 0)) throw Object.assign(new Error("Valor tem de ser positivo"), { status: 400 });
  const { regiao, pool } = shardDaConta(conta);
  const txId = `dep_${Date.now()}_${crypto.randomBytes(3).toString("hex")}`;
  const c = await pool.connect();
  try {
    await c.query("BEGIN");
    const r = await c.query("UPDATE contas SET saldo = saldo + $1 WHERE id = $2 RETURNING saldo, moeda", [valor, conta]);
    if (r.rowCount !== 1) throw Object.assign(new Error(`Conta ${conta} não existe`), { status: 404 });
    await c.query("INSERT INTO movimentos (tx_id, conta_id, tipo, valor) VALUES ($1, $2, 'CREDITO', $3)", [txId, conta, valor]);
    await c.query("COMMIT");
    return { resultado: "DEPOSITADO", txId, conta, valor, moeda: r.rows[0].moeda, saldo: r.rows[0].saldo, fragmento: `db-${regiao.toLowerCase()}`, operador };
  } catch (e) {
    await c.query("ROLLBACK").catch(() => {});
    throw e;
  } finally { c.release(); }
}

// ---------- LISTAR CLIENTES (auth + saldos dos 3 fragmentos) ----------
async function listarClientes() {
  const r = await pedirAuth("GET", "/utilizadores");
  if (r.status !== 200) throw Object.assign(new Error("Nó auth indisponível"), { status: 503 });
  const saldos = {};
  await Promise.all(Object.entries(shards).map(async ([regiao, pool]) => {
    try { (await pool.query("SELECT id, saldo, moeda FROM contas")).rows.forEach((x) => (saldos[x.id] = x)); }
    catch { /* fragmento em baixo: saldos dessa região ficam em branco */ }
  }));
  return r.dados.utilizadores.map((u) => ({ ...u, saldo: saldos[u.conta]?.saldo ?? null, moeda: saldos[u.conta]?.moeda ?? (u.conta ? MOEDA[u.conta.slice(0, 2)] : null) }));
}

// ---------- REMOVER CLIENTE (conta + movimentos + utilizador) ----------
async function removerCliente(utilizador) {
  const lista = (await pedirAuth("GET", "/utilizadores")).dados.utilizadores || [];
  const u = lista.find((x) => x.utilizador === utilizador);
  if (!u) throw Object.assign(new Error("Cliente não existe"), { status: 404 });
  if (u.papel !== "CLIENTE") throw Object.assign(new Error("Só clientes podem ser removidos"), { status: 400 });
  let contaRemovida = null;
  if (u.conta) {
    const { pool } = shardDaConta(u.conta);
    const c = await pool.connect();
    try {
      await c.query("BEGIN");
      const s = await c.query("SELECT saldo FROM contas WHERE id = $1 FOR UPDATE", [u.conta]);
      await c.query("DELETE FROM movimentos WHERE conta_id = $1", [u.conta]);
      await c.query("DELETE FROM contas WHERE id = $1", [u.conta]);
      await c.query("COMMIT");
      contaRemovida = { id: u.conta, saldo_final: s.rows[0]?.saldo ?? null };
    } catch (e) { await c.query("ROLLBACK").catch(() => {}); throw e; } finally { c.release(); }
  }
  await pedirAuth("DELETE", `/utilizadores/${encodeURIComponent(utilizador)}`);
  return { resultado: "REMOVIDO", utilizador, conta: contaRemovida };
}

// ---------- FUNCIONÁRIOS (só o administrador) ----------
async function listarFuncionarios() {
  const r = await pedirAuth("GET", "/utilizadores");
  if (r.status !== 200) throw Object.assign(new Error("Nó auth indisponível"), { status: 503 });
  return r.dados.utilizadores.filter((u) => u.papel !== "CLIENTE");
}
async function criarFuncionario(dados, por) {
  let r;
  try { r = await pedirAuth("POST", "/funcionarios", { ...dados, criado_por: por }); }
  catch (e) { throw Object.assign(new Error("Nó auth indisponível: " + e.message), { status: 503 }); }
  if (r.status !== 201) throw Object.assign(new Error(r.dados.erro || "Falha ao criar funcionário"), { status: r.status });
  return r.dados;
}
async function removerFuncionario(utilizador) {
  const r = await pedirAuth("DELETE", `/funcionarios/${encodeURIComponent(utilizador)}`);
  if (r.status !== 200) throw Object.assign(new Error(r.dados.erro || "Falha ao remover"), { status: r.status });
  return r.dados;
}

async function verificarCliente(conta, password) {
  let r;
  try { r = await pedirAuth("POST", "/verificar-cliente", { conta, password }); }
  catch (e) { throw Object.assign(new Error("Nó auth indisponível: não é possível confirmar o cliente"), { status: 503 }); }
  if (r.status !== 200) throw Object.assign(new Error(r.dados.erro || "Confirmação do cliente recusada"), { status: r.status });
  return r.dados;
}

module.exports = { verificarCliente, abrirConta, depositar, listarClientes, removerCliente, listarFuncionarios, criarFuncionario, removerFuncionario };
