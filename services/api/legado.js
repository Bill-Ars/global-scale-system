// ============================================================
// legado.js — Interoperabilidade com o banco parceiro (Java + XML)
//             e transferência externa com o PADRÃO SAGA
// ============================================================
//  Porquê Saga e não 2PC aqui?
//    O sistema legado é de outra organização: não aceita PREPARE/COMMIT.
//    A Saga divide a operação em passos LOCAIS, cada um com a sua
//    COMPENSAÇÃO. Se um passo falha, executa-se a compensação dos anteriores.
//
//    T1: debitar a conta local (transacção local, COMMIT imediato)
//    T2: creditar no banco parceiro (pedido XML)
//    C1: se T2 falhar -> estornar o débito (crédito de compensação)
// ============================================================
const https = require("https");
const fs = require("fs");
const fsp = require("fs/promises");
const path = require("path");
const crypto = require("crypto");
const { XMLParser } = require("fast-xml-parser");
const { shardDaConta } = require("./db");
const { MOEDA, EM_USD } = require("./coordenador");

const NODE_NAME = process.env.NODE_NAME || "api";
const URL_LEGADO = new URL(process.env.LEGACY_URL || "https://legacy-bank:8443");
const SEGREDO = process.env.LEGACY_SECRET;
const CA = fs.readFileSync(process.env.CA_CERT || "/certs/ca.crt");
const LOG_SAGA = path.join(process.env.AUDIT_DIR || "/audit", "saga.log");
const parser = new XMLParser({ ignoreAttributes: false, attributeNamePrefix: "@" });

const hmac = (dados) => crypto.createHmac("sha256", SEGREDO).update(dados).digest("hex");
const esc = (s) => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const arred = (v) => Math.round(v * 100) / 100;

async function logSaga(id, passo, extra = {}) {
  const l = { hora: new Date().toISOString(), no: NODE_NAME, saga: id, passo, ...extra };
  await fsp.appendFile(LOG_SAGA, JSON.stringify(l) + "\n").catch(() => {});
  console.log(`[SAGA ${NODE_NAME}] ${id} ${passo}`, extra.detalhe || "");
  return l;
}

// ---------- Cliente HTTPS + XML + HMAC para o sistema legado ----------
function pedirLegado(metodo, caminho, xml = null) {
  return new Promise((resolve, reject) => {
    const corpo = xml ? Buffer.from(xml, "utf8") : null;
    const req = https.request({
      hostname: URL_LEGADO.hostname, port: URL_LEGADO.port, path: caminho, method: metodo, ca: CA, timeout: 5000,
      headers: corpo ? { "Content-Type": "application/xml; charset=utf-8", "Content-Length": corpo.length, "X-Assinatura": hmac(corpo) } : {},
    }, (res) => {
      const partes = [];
      res.on("data", (p) => partes.push(p));
      res.on("end", () => {
        const bruto = Buffer.concat(partes);
        // A resposta do legado também vem assinada: verificamos a integridade
        const integra = res.headers["x-assinatura"] === hmac(bruto);
        const texto = bruto.toString("utf8");
        resolve({ http: res.statusCode, integra, xml: texto, dados: parser.parse(texto) });
      });
    });
    req.on("timeout", () => req.destroy(new Error("timeout do sistema legado")));
    req.on("error", reject);
    if (corpo) req.write(corpo);
    req.end();
  });
}

// ---------- Transacção local num fragmento (débito ou crédito) ----------
async function movimentoLocal(contaId, tipo, valor, txId, descricao = null) {
  const { pool } = shardDaConta(contaId);
  const c = await pool.connect();
  try {
    await c.query("BEGIN");
    // idempotência: se este passo da Saga já foi aplicado (ex.: operação repetida da fila), não repete
    const ja = await c.query("SELECT 1 FROM movimentos WHERE tx_id = $1 AND conta_id = $2 AND tipo = $3", [txId, contaId, tipo]);
    if (ja.rowCount) { await c.query("ROLLBACK"); const s = await pool.query("SELECT saldo FROM contas WHERE id = $1", [contaId]); return s.rows[0]?.saldo; }
    const sinal = tipo === "DEBITO" ? -1 : 1;
    const r = await c.query("UPDATE contas SET saldo = saldo + $1 WHERE id = $2 RETURNING saldo", [sinal * valor, contaId]);
    if (r.rowCount !== 1) throw new Error(`Conta ${contaId} não existe`);
    await c.query("INSERT INTO movimentos (tx_id, conta_id, tipo, valor, descricao, saldo_apos) VALUES ($1,$2,$3,$4,$5,$6)", [txId, contaId, tipo, valor, descricao, r.rows[0].saldo]);
    await c.query("COMMIT");
    return r.rows[0].saldo;
  } catch (e) {
    await c.query("ROLLBACK").catch(() => {});
    throw e;
  } finally { c.release(); }
}

// ============================================================
//  SAGA: conta local -> conta no banco parceiro
// ============================================================
async function transferirParaParceiro({ origem, conta_parceiro, valor, simular_falha, iniciado_por, txIdFixo }) {
  valor = arred(Number(valor));
  if (!origem || !conta_parceiro || !(valor > 0)) throw new Error("Indique origem, conta_parceiro e valor > 0");
  const { regiao } = shardDaConta(origem);
  const moeda = MOEDA[regiao];
  const valorUSD = arred((valor * EM_USD[moeda]) / EM_USD.USD);
  const id = txIdFixo || `saga_${Date.now()}_${crypto.randomBytes(3).toString("hex")}`;
  const passos = [];
  const passo = async (p, extra) => passos.push(await logSaga(id, p, extra));

  await passo("INICIO", { detalhe: `${origem} -> ${conta_parceiro} (banco parceiro)`, origem, conta_parceiro, valor, moeda, valor_usd: valorUSD, iniciado_por });

  // T1 — débito local
  try {
    const saldo = await movimentoLocal(origem, "DEBITO", valor, id, `Envio para banco parceiro ${conta_parceiro} (${valorUSD.toFixed(2)} USD)`);
    await passo("T1_DEBITO_LOCAL", { detalhe: `-${valor} ${moeda} em ${origem} (saldo ${saldo})`, estado: "OK" });
  } catch (e) {
    await passo("T1_DEBITO_LOCAL", { detalhe: e.message, estado: "FALHOU" });
    await passo("FIM", { resultado: "ABORTADA" });
    const inacessivel = /ECONNREFUSED|ENOTFOUND|EAI_AGAIN|timeout|terminated|ETIMEDOUT|ECONNRESET|EHOSTUNREACH/i.test(e.message);
    return { saga: id, resultado: "ABORTADA", motivo: e.message, inacessiveis: inacessivel ? [`db-${regiao.toLowerCase()}`] : [], passos };
  }

  // T2 — pedido XML ao sistema legado (Java)
  const xmlPedido =
    `<?xml version="1.0" encoding="UTF-8"?>` +
    `<PedidoTransferencia>` +
      `<Referencia>${esc(id)}</Referencia>` +
      `<Ordenante>${esc(origem)}</Ordenante>` +
      `<ContaDestino>${esc(conta_parceiro)}</ContaDestino>` +
      `<Valor moeda="USD">${valorUSD.toFixed(2)}</Valor>` +
      (simular_falha ? `<SimularFalha>true</SimularFalha>` : "") +
    `</PedidoTransferencia>`;

  let resposta, erroT2;
  try {
    resposta = await pedirLegado("POST", "/transferencia", xmlPedido);
  } catch (e) { erroT2 = e.message; }

  const r = resposta?.dados?.RespostaTransferencia;
  const executada = resposta && resposta.integra && r?.Estado === "EXECUTADA";
  await passo("T2_CREDITO_PARCEIRO", {
    detalhe: executada ? `+${valorUSD} USD em ${conta_parceiro} (ref. ${r.ReferenciaParceiro})`
                       : `falhou: ${erroT2 || r?.Mensagem || resposta?.dados?.Erro?.Mensagem || "resposta sem integridade"}`,
    estado: executada ? "OK" : "FALHOU", http: resposta?.http, integridade_resposta: resposta?.integra,
  });

  if (executada) {
    await passo("FIM", { resultado: "CONCLUIDA" });
    return { saga: id, resultado: "CONCLUIDA", xml_enviado: xmlPedido, xml_recebido: resposta.xml, resposta_parceiro: r, passos };
  }

  // C1 — COMPENSAÇÃO: estornar o débito local
  const saldo = await movimentoLocal(origem, "CREDITO", valor, id, `Estorno: envio para ${conta_parceiro} não executado`);
  await passo("C1_COMPENSACAO", { detalhe: `estorno +${valor} ${moeda} em ${origem} (saldo ${saldo})`, estado: "OK" });
  await passo("FIM", { resultado: "COMPENSADA" });
  return { saga: id, resultado: "COMPENSADA", motivo: erroT2 || r?.Mensagem, xml_enviado: xmlPedido, xml_recebido: resposta?.xml, passos };
}

async function contasParceiro() {
  const r = await pedirLegado("GET", "/contas");
  const lista = r.dados?.ListaContas?.Conta;
  return { integridade_resposta: r.integra, xml_recebido: r.xml, contas: Array.isArray(lista) ? lista : lista ? [lista] : [] };
}

module.exports = { transferirParaParceiro, contasParceiro, pedirLegado };
