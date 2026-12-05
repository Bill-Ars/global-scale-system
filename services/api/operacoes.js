// ============================================================
// operacoes.js — Operações bancárias, extracto (PDF) e CONTINUIDADE DO SERVIÇO
// ============================================================
//  Se o fragmento de uma região estiver em baixo, as operações NÃO são recusadas:
//  são aceites (HTTP 202) numa FILA DURÁVEL no NFS e executadas automaticamente
//  quando o nó volta (store-and-forward). As leituras devolvem o último estado
//  conhecido (cache), marcado como desactualizado.
//
//  Fila no NFS (partilhada por api-1 e api-2):
//    /audit/fila/pendentes/<id>.json  -> à espera
//    /audit/fila/em-curso/<id>.json   -> reservada por um nó (rename atómico = "lock")
//    /audit/fila/concluidas/<id>.json -> resultado final (EXECUTADA / FALHADA)
// ============================================================
const fs = require("fs/promises");
const fsSync = require("fs");
const path = require("path");
const crypto = require("crypto");
const PDFDocument = require("pdfkit");
const { shards, shardDaConta, ehIndisponivel } = require("./db");
const coord = require("./coordenador");
const legado = require("./legado");

const NODE_NAME = process.env.NODE_NAME || "api";
const AUDIT = process.env.AUDIT_DIR || "/audit";
const FILA = { pend: path.join(AUDIT, "fila", "pendentes"), curso: path.join(AUDIT, "fila", "em-curso"), fim: path.join(AUDIT, "fila", "concluidas") };
const CACHE = path.join(AUDIT, "cache");
for (const d of [...Object.values(FILA), CACHE]) { try { fsSync.mkdirSync(d, { recursive: true }); } catch {} }

const { MOEDA, EM_USD, NOME_MOEDA, converter } = coord;
const MOEDAS = Object.keys(EM_USD);                   // USD, EUR, MZN, ZAR, GBP
const arred = (v) => Math.round(Number(v) * 100) / 100;
const novoId = (pref) => `${pref}_${Date.now()}_${crypto.randomBytes(3).toString("hex")}`;
const erro = (msg, status = 400) => Object.assign(new Error(msg), { status });

// Serviços disponíveis para pagamento — DEPENDEM DA REGIÃO da conta (cada país tem as suas empresas)
//   tipo: "energia_prepaga" -> devolve código de recarga | "recarga" -> recarga de telemóvel | "factura" -> pagamento normal
//   minimo: na moeda da conta
const SERVICOS = {
  AF: {   // Moçambique — MZN
    EDM:      { nome: "EDM — Electricidade de Moçambique (Credelec)", rotulo: "Número do contador Credelec", exemplo: "07123456789", regra: "^\\d{11}$",    ajuda: "11 dígitos (está no contador)", minimo: 20, tipo: "energia_prepaga" },
    FIPAG:    { nome: "FIPAG — Água",                                 rotulo: "Número de cliente FIPAG",     exemplo: "1029384",     regra: "^\\d{6,10}$",  ajuda: "6 a 10 dígitos (na factura da água)", minimo: 10, tipo: "factura" },
    TVCABO:   { nome: "TVCabo — Televisão e Internet",                rotulo: "Número de cliente TVCabo",    exemplo: "558812",      regra: "^\\d{6,10}$",  ajuda: "6 a 10 dígitos (na factura)", minimo: 10, tipo: "factura" },
    VODACOM:  { nome: "Vodacom — Recarga de telemóvel",               rotulo: "Número de telemóvel",         exemplo: "841234567",   regra: "^8[45]\\d{7}$", ajuda: "84 ou 85 seguido de 7 dígitos", minimo: 10, tipo: "recarga" },
    MOVITEL:  { nome: "Movitel — Recarga de telemóvel",               rotulo: "Número de telemóvel",         exemplo: "861234567",   regra: "^8[67]\\d{7}$", ajuda: "86 ou 87 seguido de 7 dígitos", minimo: 10, tipo: "recarga" },
  },
  EU: {   // Portugal — EUR (modelo Multibanco: referência de 9 dígitos)
    EDP:      { nome: "EDP — Electricidade",            rotulo: "Referência de pagamento", exemplo: "123456789", regra: "^\\d{9}$", ajuda: "9 dígitos (na factura da EDP)", minimo: 1, tipo: "factura" },
    EPAL:     { nome: "EPAL — Água",                    rotulo: "Referência de pagamento", exemplo: "987654321", regra: "^\\d{9}$", ajuda: "9 dígitos (na factura da água)", minimo: 1, tipo: "factura" },
    MEO:      { nome: "MEO — Televisão e Internet",     rotulo: "Referência de pagamento", exemplo: "555123987", regra: "^\\d{9}$", ajuda: "9 dígitos (na factura MEO)", minimo: 1, tipo: "factura" },
    VODAFONE: { nome: "Vodafone — Recarga de telemóvel", rotulo: "Número de telemóvel",    exemplo: "912345678", regra: "^9[1236]\\d{7}$", ajuda: "9 dígitos começados por 91, 92, 93 ou 96", minimo: 5, tipo: "recarga" },
  },
  AM: {   // Estados Unidos — USD
    CONED:    { nome: "Con Edison — Electricity",       rotulo: "Account number", exemplo: "1234567890",  regra: "^\\d{10}$", ajuda: "10 digits (on your bill)", minimo: 1, tipo: "factura" },
    NYCWATER: { nome: "NYC Water — Water bill",         rotulo: "Account number", exemplo: "9876543210",  regra: "^\\d{10}$", ajuda: "10 digits (on your bill)", minimo: 1, tipo: "factura" },
    VERIZON:  { nome: "Verizon — Internet & TV",        rotulo: "Account number", exemplo: "123456789012", regra: "^\\d{12}$", ajuda: "12 digits (on your bill)", minimo: 1, tipo: "factura" },
    ATT:      { nome: "AT&T — Prepaid top-up",          rotulo: "Phone number",   exemplo: "2125551234", regra: "^\\d{10}$", ajuda: "10 digits, US number", minimo: 5, tipo: "recarga" },
  },
};
// compatibilidade: lista plana de nomes
const ENTIDADES = Object.fromEntries(Object.values(SERVICOS).flatMap((r) => Object.entries(r).map(([k, v]) => [k, v.nome])));
const TARIFA_KWH_MZN = 8.97;   // tarifa simulada para estimar os kWh da recarga Credelec

// ------------------------------------------------------------
// Movimento local (uma conta, um fragmento) — base de depósito, levantamento e pagamento
// ------------------------------------------------------------
async function movimento(contaId, tipo, valor, txId, descricao) {
  const { regiao, pool } = shardDaConta(contaId);
  const c = await pool.connect();                    // se o nó estiver em baixo, lança erro "inacessível"
  try {
    await c.query("BEGIN");
    const ja = await c.query("SELECT saldo_apos FROM movimentos WHERE tx_id = $1 AND conta_id = $2", [txId, contaId]);
    if (ja.rowCount) { await c.query("ROLLBACK"); return { repetida: true, saldo: ja.rows[0].saldo_apos, fragmento: `db-${regiao.toLowerCase()}` }; }  // idempotente
    const sinal = tipo === "DEBITO" ? -1 : 1;
    const r = await c.query("UPDATE contas SET saldo = saldo + $1 WHERE id = $2 RETURNING saldo, moeda", [sinal * valor, contaId]);
    if (r.rowCount !== 1) throw erro(`Conta ${contaId} não existe`, 404);
    await c.query("INSERT INTO movimentos (tx_id, conta_id, tipo, valor, descricao, saldo_apos) VALUES ($1,$2,$3,$4,$5,$6)", [txId, contaId, tipo, valor, descricao, r.rows[0].saldo]);
    await c.query("COMMIT");
    return { saldo: r.rows[0].saldo, moeda: r.rows[0].moeda, fragmento: `db-${regiao.toLowerCase()}` };
  } catch (e) {
    await c.query("ROLLBACK").catch(() => {});
    if (/contas_saldo_check/.test(e.message)) throw erro("Saldo insuficiente", 409);
    throw e;
  } finally { c.release(); }
}

// Converte o valor entregue/pedido (em qualquer das 5 moedas) para a moeda da conta
function prepararValor(conta, valor, moeda) {
  const { regiao } = shardDaConta(conta);
  const moedaConta = MOEDA[regiao];
  moeda = String(moeda || moedaConta).toUpperCase();
  if (!EM_USD[moeda]) throw erro(`Moeda não suportada: ${moeda}. Use ${MOEDAS.join(", ")}`);
  valor = arred(valor);
  if (!(valor > 0)) throw erro("O valor tem de ser positivo");
  const convertido = converter(valor, moeda, moedaConta);
  const taxa = Number((EM_USD[moeda] / EM_USD[moedaConta]).toPrecision(5));
  return { moeda, valor, moedaConta, convertido, taxa,
           texto: moeda === moedaConta ? `${valor.toFixed(2)} ${moeda}` : `${valor.toFixed(2)} ${moeda} = ${convertido.toFixed(2)} ${moedaConta} (taxa ${taxa})` };
}

// ---------------- OPERAÇÕES ----------------
// Regras de balcão (simuladas, inspiradas na prática bancária)
const LIMIAR_ORIGEM_USD = 1000;        // a partir daqui: origem dos fundos obrigatória (prevenção do branqueamento de capitais)
const LIMITE_LEVANTAMENTO_USD = 5000;  // acima disto: exige aviso prévio (o balcão não tem esse numerário em caixa)
const mascararDoc = (d) => { d = String(d || "").replace(/\s+/g, "").toUpperCase(); return d.length > 4 ? "•••" + d.slice(-4) : d; };
const corta = (t, n = 200) => (t.length > n ? t.slice(0, n - 1) + "…" : t);

async function depositar({ conta, valor, moeda, txIdFixo, depositante, documento, origem, agencia }, por) {
  const v = prepararValor(conta, valor, moeda);
  const emUSD = v.valor * EM_USD[v.moeda];
  depositante = String(depositante || "").trim(); documento = String(documento || "").trim(); origem = String(origem || "").trim();
  if (depositante && depositante.length < 3) throw erro("Indique o nome completo de quem deposita");
  if (depositante && documento.length < 5) throw erro("Indique o nº do documento de identificação de quem deposita (BI ou passaporte)");
  if (emUSD >= LIMIAR_ORIGEM_USD && !origem)
    throw erro(`Depósitos a partir de ${LIMIAR_ORIGEM_USD} USD (equivalente) exigem a declaração da origem dos fundos`);
  const id = txIdFixo || novoId("dep");
  const quem = depositante ? ` · depositante: ${depositante} (${mascararDoc(documento)})` : " · pelo titular";
  const desc = corta(`Depósito ao balcão${agencia ? ` (${agencia})` : ""}: ${v.texto}${quem}${origem ? ` · origem: ${origem}` : ""}`);
  const r = await movimento(conta, "CREDITO", v.convertido, id, desc);
  return { resultado: "EXECUTADA", operacao: "DEPOSITO", txId: id, conta, entregue: `${v.valor.toFixed(2)} ${v.moeda}`, creditado: v.convertido, moeda: v.moedaConta, cambio: v.texto,
           depositante: depositante || "o próprio titular", origem: origem || null, agencia: agencia || null, saldo: r.saldo, fragmento: r.fragmento, por, descricao: desc };
}
async function levantar({ conta, valor, moeda, txIdFixo, metodo, agencia }, por) {
  const v = prepararValor(conta, valor, moeda);
  const emUSD = v.valor * EM_USD[v.moeda];
  if (emUSD > LIMITE_LEVANTAMENTO_USD)
    throw erro(`Levantamentos acima de ${LIMITE_LEVANTAMENTO_USD} USD (equivalente) exigem aviso prévio de 48 h ao balcão`, 422);
  const id = txIdFixo || novoId("lev");
  const como = metodo === "CODIGO" ? "com código de levantamento" : "titular presente, confirmado com PIN";
  const desc = corta(`Levantamento ao balcão${agencia ? ` (${agencia})` : ""}: ${v.texto} · ${como}`);
  const r = await movimento(conta, "DEBITO", v.convertido, id, desc);
  return { resultado: "EXECUTADA", operacao: "LEVANTAMENTO", txId: id, conta, entregue: `${v.valor.toFixed(2)} ${v.moeda}`, debitado: v.convertido, moeda: v.moedaConta, cambio: v.texto,
           metodo: metodo === "CODIGO" ? "CODIGO" : "PIN", agencia: agencia || null, saldo: r.saldo, fragmento: r.fragmento, por, descricao: desc };
}

// ------------------------------------------------------------
// CÓDIGOS DE LEVANTAMENTO (levantar sem cartão): o cliente gera no Internet Banking,
// a funcionária introduz no balcão. Guardados no NFS (partilhado pelos 2 nós da API);
// o ficheiro tem o nome HMAC(conta:código), por isso o código nunca fica em claro.
// Uso único garantido por rename atómico (como o "lock" da fila).
// ------------------------------------------------------------
const CODIGOS = path.join(AUDIT, "codigos");
try { fsSync.mkdirSync(CODIGOS, { recursive: true }); } catch {}
const VALIDADE_CODIGO_MS = 30 * 60 * 1000;
const hCodigo = (conta, codigo) => crypto.createHmac("sha256", process.env.HMAC_MASTER || "gsc").update(`${conta}:${codigo}`).digest("hex").slice(0, 40);

async function saldoActual(conta) {
  const { pool } = shardDaConta(conta);
  const r = await pool.query("SELECT saldo, moeda FROM contas WHERE id = $1", [conta]);
  if (!r.rowCount) throw erro(`Conta ${conta} não existe`, 404);
  return { saldo: Number(r.rows[0].saldo), moeda: r.rows[0].moeda };
}
async function gerarCodigo({ conta, valor }, por) {
  valor = arred(valor);
  if (!(valor > 0)) throw erro("O valor tem de ser positivo");
  const { saldo, moeda } = await saldoActual(conta);
  if (valor * EM_USD[moeda] > LIMITE_LEVANTAMENTO_USD) throw erro(`O valor máximo por código é ${LIMITE_LEVANTAMENTO_USD} USD (equivalente)`);
  const activos = (await listarCodigos(conta)).reduce((s, c) => s + c.valor, 0);
  if (valor + activos > saldo) throw erro(`Saldo insuficiente: disponível ${(saldo - activos).toFixed(2)} ${moeda} (já tem ${activos.toFixed(2)} ${moeda} reservados em códigos activos)`, 409);
  const codigo = String(crypto.randomInt(0, 1e6)).padStart(6, "0");
  const ref = hCodigo(conta, codigo);
  const dados = { ref, conta, valor, moeda, final: codigo.slice(-2), criado_em: new Date().toISOString(), expira_em: new Date(Date.now() + VALIDADE_CODIGO_MS).toISOString(), criado_por: por };
  await fs.writeFile(path.join(CODIGOS, `${ref}.json`), JSON.stringify(dados), { flag: "wx" });
  return { ...dados, codigo };
}
async function listarCodigos(conta) {
  const nomes = await fs.readdir(CODIGOS).catch(() => []);
  const lista = [];
  for (const n of nomes.filter((x) => x.endsWith(".json"))) {
    try {
      const d = JSON.parse(await fs.readFile(path.join(CODIGOS, n), "utf8"));
      if (d.conta === conta && new Date(d.expira_em) > new Date()) lista.push(d);
    } catch {}
  }
  return lista.sort((a, b) => a.criado_em.localeCompare(b.criado_em));
}
async function cancelarCodigo(conta, ref) {
  const f = path.join(CODIGOS, `${String(ref).replace(/[^a-f0-9]/g, "")}.json`);
  const d = JSON.parse(await fs.readFile(f, "utf8").catch(() => { throw erro("Código não encontrado", 404); }));
  if (d.conta !== conta) throw erro("Código não encontrado", 404);
  await fs.rename(f, f.replace(/\.json$/, ".cancelado"));
  return d;
}
async function usarCodigo(conta, codigo) {
  codigo = String(codigo || "").replace(/\D/g, "");
  if (codigo.length !== 6) throw erro("O código de levantamento tem 6 dígitos");
  const f = path.join(CODIGOS, `${hCodigo(conta, codigo)}.json`);
  const usado = f.replace(/\.json$/, `.usado-${Date.now()}`);
  try { await fs.rename(f, usado); }                       // atómico: só UM balcão consegue usar o código
  catch { throw erro("Código inválido para esta conta, já utilizado ou cancelado", 404); }
  const d = JSON.parse(await fs.readFile(usado, "utf8"));
  if (new Date(d.expira_em) < new Date()) throw erro("O código expirou (validade de 30 minutos). Peça ao cliente para gerar outro.", 410);
  return d;
}

// ------------------------------------------------------------
// COMPROVATIVO (PDF) de um movimento: depósito, levantamento, pagamento, transferência
// ------------------------------------------------------------
async function comprovativo(conta, txId) {
  const { regiao, pool } = shardDaConta(conta);
  const c = await pool.query("SELECT id, titular, moeda FROM contas WHERE id = $1", [conta]);
  const m = await pool.query("SELECT tx_id, tipo, valor, descricao, saldo_apos, criado_em FROM movimentos WHERE conta_id = $1 AND tx_id = $2 LIMIT 1", [conta, txId]);
  if (!c.rowCount || !m.rowCount) throw erro("Movimento não encontrado nesta conta", 404);
  const mv = m.rows[0];
  const d = { conta, titular: c.rows[0].titular, moeda: c.rows[0].moeda, regiao, fragmento: `db-${regiao.toLowerCase()}`, ...mv, emitido_em: new Date().toISOString() };
  d.codigo_verificacao = crypto.createHash("sha256").update(JSON.stringify([d.conta, d.tx_id, d.tipo, d.valor, d.saldo_apos, d.criado_em])).digest("hex").slice(0, 16).toUpperCase();
  return d;
}
function comprovativoPDF(d) {
  return new Promise((ok) => {
    const doc = new PDFDocument({ size: "A5", margin: 32, info: { Title: `Comprovativo ${d.tx_id}`, Author: "Global-Scale-System" } });
    const partes = []; doc.on("data", (p) => partes.push(p)); doc.on("end", () => ok(Buffer.concat(partes)));
    const limpo = (t) => String(t ?? "").replace(/→/g, "->").replace(/•/g, "*").replace(/…/g, "...").replace(/[^\x20-\x7E\u00A0-\u00FF\u2014\u2013]/g, "");
    const din = (v) => Number(v).toLocaleString("pt-PT", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
    const dt = (x) => new Date(x).toLocaleString("pt-PT", { timeZone: "Africa/Maputo", day: "2-digit", month: "2-digit", year: "numeric", hour: "2-digit", minute: "2-digit", second: "2-digit" });
    const W = doc.page.width, verde = "#0f766e", cinza = "#6b7280";
    const tipo = /^dep/.test(d.tx_id) ? "DEPÓSITO" : /^lev/.test(d.tx_id) ? "LEVANTAMENTO" : /^pag/.test(d.tx_id) ? "PAGAMENTO DE SERVIÇO" : d.tipo === "CREDITO" ? "CRÉDITO EM CONTA" : "DÉBITO EM CONTA";
    doc.rect(0, 0, W, 70).fill(verde);
    doc.fill("#fff").font("Helvetica-Bold").fontSize(16).text("Global-Scale-System", 32, 20);
    doc.font("Helvetica").fontSize(8.5).text("Comprovativo de operação", 32, 42);
    doc.font("Helvetica-Bold").fontSize(11).text(tipo, W - 222, 26, { width: 190, align: "right" });
    let y = 92;
    doc.fill(d.tipo === "CREDITO" ? "#047857" : "#b91c1c").font("Helvetica-Bold").fontSize(24)
      .text(`${d.tipo === "CREDITO" ? "+" : "-"}${din(d.valor)} ${d.moeda}`, 32, y);
    y += 40;
    const linha = (rot, val) => {
      doc.fill(cinza).font("Helvetica").fontSize(8.5).text(rot.toUpperCase(), 32, y);
      const h = doc.heightOfString(limpo(val), { width: W - 64, fontSize: 10 });
      doc.fill("#111827").font("Helvetica").fontSize(10).text(limpo(val), 32, y + 11, { width: W - 64 });
      y += 11 + h + 9;
    };
    linha("Conta", `${d.conta}  ·  ${d.titular}`);
    linha("Data e hora", dt(d.criado_em));
    linha("Descrição", d.descricao || "");
    linha("Saldo após a operação", `${din(d.saldo_apos)} ${d.moeda}`);
    linha("Nº do comprovativo", d.tx_id);
    linha("Registado em", `${d.fragmento} (fragmento ${d.regiao})`);
    doc.moveTo(32, y).lineTo(W - 32, y).strokeColor("#d1d5db").stroke(); y += 10;
    doc.fill(cinza).fontSize(7.5).text(`Código de verificação: ${d.codigo_verificacao}  ·  emitido em ${dt(d.emitido_em)}`, 32, y, { width: W - 64 });
    doc.text("Documento gerado electronicamente; não necessita de assinatura.", 32, y + 12, { width: W - 64 });
    doc.end();
  });
}

async function pagar({ conta, entidade, referencia, valor, txIdFixo }, por) {
  const { regiao } = shardDaConta(conta);
  const campo = SERVICOS[regiao]?.[entidade];
  if (!campo) throw erro(`O serviço '${entidade}' não está disponível para contas da região ${regiao}. Disponíveis: ${Object.keys(SERVICOS[regiao]).join(", ")}`);
  referencia = String(referencia || "").replace(/\s+/g, "");
  if (!new RegExp(campo.regra).test(referencia)) throw erro(`${campo.rotulo} inválido: ${campo.ajuda}`);
  const v = prepararValor(conta, valor, null);
  if (v.convertido < campo.minimo) throw erro(`Valor mínimo para ${entidade}: ${campo.minimo} ${v.moedaConta}`);
  const id = txIdFixo || novoId("pag");
  // Comprovativo específico (derivado do id -> igual se a operação vier repetida da fila)
  const h = crypto.createHash("sha256").update(id).digest();
  const extra = {};
  if (campo.tipo === "energia_prepaga") {
    extra.codigo_recarga = [...h].map((b) => b % 10).join("").slice(0, 20).match(/.{4}/g).join(" ");
    extra.kwh_estimados = Math.round((converter(v.convertido, v.moedaConta, "MZN") / TARIFA_KWH_MZN) * 10) / 10;
  }
  if (campo.tipo === "recarga") extra.recarga = `Recarga de ${v.convertido.toFixed(2)} ${v.moedaConta} enviada para ${referencia}`;
  extra.comprovativo_entidade = `${entidade}-${h.readUInt32BE(0).toString().padStart(10, "0")}`;
  const descricao = `Pagamento ${entidade} · ${campo.rotulo} ${referencia}` + (extra.codigo_recarga ? ` · código ${extra.codigo_recarga}` : "");
  const r = await movimento(conta, "DEBITO", v.convertido, id, descricao);
  return { resultado: "EXECUTADA", operacao: "PAGAMENTO", txId: id, conta, entidade: campo.nome, codigo_entidade: entidade, campo: campo.rotulo, referencia,
           debitado: v.convertido, moeda: v.moedaConta, saldo: r.saldo, fragmento: r.fragmento, por, ...extra };
}

// ============================================================
//  FILA DE OPERAÇÕES (continuidade do serviço)
// ============================================================
async function enfileirar(tipo, dados, por, motivo, aguarda) {
  const id = novoId(tipo.slice(0, 3).toLowerCase());
  const item = { id, tipo, dados, por, motivo, aguarda, criado_em: new Date().toISOString(), aceite_por: NODE_NAME, tentativas: 0 };
  await fs.writeFile(path.join(FILA.pend, id + ".json"), JSON.stringify(item, null, 2));
  console.log(`[FILA ${NODE_NAME}] ${id} ${tipo} aceite em fila (${aguarda.join(", ")} indisponível)`);
  return { resultado: "EM_FILA", id, tipo, aguarda,
           mensagem: `Operação aceite. O fragmento ${aguarda.join(", ")} está indisponível: a operação fica em fila e será executada automaticamente quando voltar.` };
}

// Executa uma operação da fila (com o MESMO id -> idempotente)
async function executarItem(item) {
  const d = { ...item.dados, txIdFixo: item.id };
  switch (item.tipo) {
    case "DEPOSITO":     return depositar(d, item.por);
    case "LEVANTAMENTO": return levantar(d, item.por);
    case "PAGAMENTO":    return pagar(d, item.por);
    case "TRANSFERENCIA": {
      const r = await coord.transferir({ ...d, iniciado_por: item.por });
      if (r.inacessiveis?.length && !r.recusa_negocio) throw Object.assign(new Error("ainda inacessível: " + r.inacessiveis.join(", ")), { indisponivel: true });
      return { ...r, etapas: undefined };
    }
    case "PARCEIRO": {
      const r = await legado.transferirParaParceiro({ ...d, iniciado_por: item.por });
      if (r.inacessiveis?.length) throw Object.assign(new Error("ainda inacessível: " + r.inacessiveis.join(", ")), { indisponivel: true });
      return { ...r, passos: undefined };
    }
  }
  throw new Error("tipo desconhecido");
}

let aProcessar = false;
async function processarFila() {
  if (aProcessar) return [];
  aProcessar = true;
  const feitas = [];
  try {
    // itens "em curso" há mais de 60 s (nó que caiu a meio) voltam para pendentes
    for (const f of await fs.readdir(FILA.curso)) {
      const st = await fs.stat(path.join(FILA.curso, f)).catch(() => null);
      if (st && Date.now() - st.mtimeMs > 60_000) await fs.rename(path.join(FILA.curso, f), path.join(FILA.pend, f)).catch(() => {});
    }
    const ficheiros = (await fs.readdir(FILA.pend)).filter((f) => f.endsWith(".json")).sort((a, b) => a.split("_")[1] - b.split("_")[1]);
    for (const f of ficheiros) {
      const emCurso = path.join(FILA.curso, f);
      try { await fs.rename(path.join(FILA.pend, f), emCurso); } catch { continue; }   // outro nó já a reservou
      const item = JSON.parse(await fs.readFile(emCurso, "utf8"));
      try {
        const r = await executarItem(item);
        const final = { ...item, estado: r.resultado === "ROLLBACK" || r.resultado === "ABORTADA" ? "FALHADA" : "EXECUTADA", resultado: r, executada_em: new Date().toISOString(), executada_por: NODE_NAME };
        await fs.writeFile(path.join(FILA.fim, f), JSON.stringify(final, null, 2));
        await fs.unlink(emCurso);
        feitas.push(final);
        console.log(`[FILA ${NODE_NAME}] ${item.id} ${final.estado}`);
      } catch (e) {
        if (e.indisponivel || ehIndisponivel(e)) {
          item.tentativas++; item.ultima_tentativa = new Date().toISOString();
          await fs.writeFile(emCurso, JSON.stringify(item, null, 2));
          await fs.rename(emCurso, path.join(FILA.pend, f));            // devolve à fila
        } else {
          const final = { ...item, estado: "FALHADA", motivo_falha: e.message, executada_em: new Date().toISOString(), executada_por: NODE_NAME };
          await fs.writeFile(path.join(FILA.fim, f), JSON.stringify(final, null, 2));
          await fs.unlink(emCurso);
          feitas.push(final);
          console.log(`[FILA ${NODE_NAME}] ${item.id} FALHADA: ${e.message}`);
        }
      }
    }
  } catch (e) { console.error(`[FILA ${NODE_NAME}] erro: ${e.message}`); }
  finally { aProcessar = false; }
  return feitas;
}

async function listarFila(conta = null) {
  const ler = async (dir, estado) => Promise.all((await fs.readdir(dir).catch(() => [])).filter((f) => f.endsWith(".json"))
    .map(async (f) => { try { return { estadoFila: estado, ...JSON.parse(await fs.readFile(path.join(dir, f), "utf8")) }; } catch { return null; } }));
  let todos = [...await ler(FILA.pend, "PENDENTE"), ...await ler(FILA.curso, "EM_CURSO"), ...await ler(FILA.fim, "CONCLUIDA")].filter(Boolean);
  if (conta) todos = todos.filter((i) => [i.dados?.conta, i.dados?.origem, i.dados?.destino].includes(conta));
  todos.sort((a, b) => b.criado_em.localeCompare(a.criado_em));
  return todos.slice(0, 50).map((i) => ({ id: i.id, tipo: i.tipo, estado: i.estado || i.estadoFila, dados: i.dados, aguarda: i.aguarda, criado_em: i.criado_em,
    aceite_por: i.aceite_por, executada_em: i.executada_em, executada_por: i.executada_por, tentativas: i.tentativas, motivo_falha: i.motivo_falha || i.resultado?.motivo, por: i.por }));
}

// ============================================================
//  CACHE DE LEITURA (último estado conhecido de cada conta/fragmento)
// ============================================================
const ficheiroCache = (chave) => path.join(CACHE, chave.replace(/[^A-Za-z0-9_-]/g, "") + ".json");
async function guardarCache(chave, dados) { await fs.writeFile(ficheiroCache(chave), JSON.stringify({ guardado_em: new Date().toISOString(), dados })).catch(() => {}); }
async function lerCache(chave) { try { return JSON.parse(await fs.readFile(ficheiroCache(chave), "utf8")); } catch { return null; } }

// ============================================================
//  EXTRACTO
// ============================================================
async function extrato(conta, de, ate) {
  const { regiao, pool } = shardDaConta(conta);
  const hoje = new Date();
  const dIni = de ? new Date(de + "T00:00:00Z") : new Date(Date.UTC(hoje.getUTCFullYear(), hoje.getUTCMonth(), 1));
  const dFim = ate ? new Date(ate + "T23:59:59.999Z") : hoje;
  if (isNaN(dIni) || isNaN(dFim) || dIni > dFim) throw erro("Período inválido");
  const c = await pool.query("SELECT id, titular, moeda, saldo, criado_em FROM contas WHERE id = $1", [conta]);
  if (!c.rowCount) throw erro("Conta não existe", 404);
  // saldo no início do período = saldo actual − movimentos desde o início do período
  const depois = await pool.query("SELECT COALESCE(SUM(CASE WHEN tipo='CREDITO' THEN valor ELSE -valor END),0) AS s FROM movimentos WHERE conta_id = $1 AND criado_em >= $2", [conta, dIni]);
  const m = await pool.query("SELECT tx_id, tipo, valor, descricao, criado_em FROM movimentos WHERE conta_id = $1 AND criado_em >= $2 AND criado_em <= $3 ORDER BY criado_em, id", [conta, dIni, dFim]);
  let saldo = arred(Number(c.rows[0].saldo) - Number(depois.rows[0].s));
  const saldoInicial = saldo;
  let creditos = 0, debitos = 0;
  const linhas = m.rows.map((x) => {
    const v = Number(x.valor);
    if (x.tipo === "CREDITO") { saldo = arred(saldo + v); creditos += v; } else { saldo = arred(saldo - v); debitos += v; }
    return { data: x.criado_em, descricao: x.descricao || (x.tipo === "CREDITO" ? "Crédito" : "Débito"), referencia: x.tx_id, debito: x.tipo === "DEBITO" ? v : null, credito: x.tipo === "CREDITO" ? v : null, saldo };
  });
  const dados = { conta: c.rows[0].id, titular: c.rows[0].titular, moeda: c.rows[0].moeda, fragmento: `db-${regiao.toLowerCase()}`, regiao,
    periodo: { de: dIni.toISOString().slice(0, 10), ate: dFim.toISOString().slice(0, 10) },
    saldo_inicial: saldoInicial, total_creditos: arred(creditos), total_debitos: arred(debitos), saldo_final: saldo, movimentos: linhas,
    emitido_em: new Date().toISOString(), emitido_por: NODE_NAME };
  dados.codigo_verificacao = crypto.createHash("sha256").update(JSON.stringify({ ...dados, emitido_em: undefined })).digest("hex");
  return dados;
}

// ---------- PDF ----------
function extratoPDF(d) {
  return new Promise((ok) => {
    const doc = new PDFDocument({ size: "A4", margin: 40, info: { Title: `Extracto ${d.conta}`, Author: "Global-Scale-System" } });
    const partes = []; doc.on("data", (p) => partes.push(p)); doc.on("end", () => ok(Buffer.concat(partes)));
    const limpo = (t) => String(t ?? "").replace(/→/g, "->").replace(/[^\x20-\x7E\u00A0-\u00FF\u2014\u2013]/g, "");
    const din = (v) => v == null ? "" : Number(v).toLocaleString("pt-PT", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
    const dt = (x) => new Date(x).toLocaleString("pt-PT", { timeZone: "Africa/Maputo", day: "2-digit", month: "2-digit", year: "numeric", hour: "2-digit", minute: "2-digit" });
    const W = doc.page.width, verde = "#0f766e", cinza = "#6b7280";

    // cabeçalho
    doc.rect(0, 0, W, 86).fill(verde);
    doc.fill("#ffffff").font("Helvetica-Bold").fontSize(20).text("Global-Scale-System", 40, 24);
    doc.font("Helvetica").fontSize(10).text("Plataforma de transacções internacionais distribuídas", 40, 50);
    doc.font("Helvetica-Bold").fontSize(14).text("EXTRACTO DE CONTA", W - 240, 30, { width: 200, align: "right" });
    doc.font("Helvetica").fontSize(9).text(`Emitido: ${dt(d.emitido_em)}`, W - 240, 52, { width: 200, align: "right" });

    // dados da conta
    doc.fill("#111827").font("Helvetica-Bold").fontSize(11).text(limpo(d.titular), 40, 106);
    doc.font("Helvetica").fontSize(9).fill(cinza)
      .text(`Conta: ${d.conta}    Moeda: ${d.moeda}    Região: ${{ EU: "Europa", AM: "América", AF: "África" }[d.regiao]}`, 40, 123)
      .text(`Período: ${d.periodo.de.split("-").reverse().join("/")} a ${d.periodo.ate.split("-").reverse().join("/")}`, 40, 137);

    // resumo
    const caixas = [["Saldo inicial", d.saldo_inicial], ["Créditos", d.total_creditos], ["Débitos", d.total_debitos], ["Saldo final", d.saldo_final]];
    caixas.forEach(([t, v], i) => {
      const x = 40 + i * 129;
      doc.roundedRect(x, 160, 121, 46, 4).fill(i === 3 ? "#ecfdf5" : "#f3f4f6");
      doc.fill(cinza).fontSize(8).text(t.toUpperCase(), x + 8, 168);
      doc.fill(i === 2 ? "#b91c1c" : "#111827").font("Helvetica-Bold").fontSize(11).text(`${din(v)} ${d.moeda}`, x + 8, 182, { width: 108 });
      doc.font("Helvetica");
    });

    // tabela
    const col = [40, 128, 330, 405, 480], larg = [86, 200, 72, 72, 75];
    let y = 226;
    const cab = () => {
      doc.rect(40, y, W - 80, 20).fill("#111827");
      doc.fill("#ffffff").font("Helvetica-Bold").fontSize(8.5);
      ["Data", "Descrição", "Débito", "Crédito", "Saldo"].forEach((t, i) => doc.text(t, col[i] + 4, y + 6, { width: larg[i] - 8, align: i >= 2 ? "right" : "left" }));
      doc.font("Helvetica"); y += 20;
    };
    cab();
    if (!d.movimentos.length) { doc.fill(cinza).fontSize(9).text("Sem movimentos no período.", 44, y + 8); y += 26; }
    d.movimentos.forEach((m, i) => {
      const h = Math.max(20, doc.heightOfString(limpo(m.descricao), { width: larg[1] - 8, fontSize: 8.5 }) + 10);
      if (y + h > doc.page.height - 90) { doc.addPage(); y = 40; cab(); }
      if (i % 2) doc.rect(40, y, W - 80, h).fill("#f9fafb");
      doc.fill("#111827").fontSize(8.5);
      doc.text(dt(m.data), col[0] + 4, y + 5, { width: larg[0] - 8 });
      doc.text(limpo(m.descricao), col[1] + 4, y + 5, { width: larg[1] - 8 });
      doc.fill("#b91c1c").text(din(m.debito), col[2] + 4, y + 5, { width: larg[2] - 8, align: "right" });
      doc.fill("#047857").text(din(m.credito), col[3] + 4, y + 5, { width: larg[3] - 8, align: "right" });
      doc.fill("#111827").font("Helvetica-Bold").text(din(m.saldo), col[4] + 4, y + 5, { width: larg[4] - 8, align: "right" }).font("Helvetica");
      y += h;
    });
    doc.moveTo(40, y).lineTo(W - 40, y).strokeColor("#d1d5db").stroke();

    // rodapé com código de verificação (integridade do documento)
    const yr = doc.page.height - 70;
    doc.fill(cinza).fontSize(7.5)
      .text(`Código de verificação (SHA-256): ${d.codigo_verificacao}`, 40, yr, { width: W - 80 })
      .text(`Gerado pelo nó ${d.emitido_por} a partir do fragmento ${d.fragmento}. Documento emitido electronicamente pelo Global-Scale-System.`, 40, yr + 12, { width: W - 80 });
    doc.end();
  });
}

// Mantém a cache de cada fragmento actualizada em segundo plano (a cada 5 s),
// para que, se o nó cair, exista sempre um "último estado conhecido" recente.
async function actualizarCaches() {
  await Promise.all(Object.entries(shards).map(async ([regiao, pool]) => {
    try {
      const r = await pool.query("SELECT id, titular, regiao, moeda, saldo FROM contas ORDER BY id");
      await guardarCache(`frag-${regiao}`, r.rows);
    } catch { /* nó em baixo: mantém a última cache */ }
  }));
}

module.exports = { gerarCodigo, listarCodigos, cancelarCodigo, usarCodigo, comprovativo, comprovativoPDF, LIMIAR_ORIGEM_USD, LIMITE_LEVANTAMENTO_USD, SERVICOS, actualizarCaches, depositar, levantar, pagar, enfileirar, processarFila, listarFila, guardarCache, lerCache, extrato, extratoPDF, prepararValor, ENTIDADES, MOEDAS, NOME_MOEDA };
