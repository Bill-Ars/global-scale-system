// ============================================================
// coordenador.js — Transacções Distribuídas com TWO-PHASE COMMIT (2PC)
// ============================================================
//
//  FASE 1 (VOTAÇÃO / PREPARE)
//    O coordenador pede a cada participante (nó de BD) que execute a sua
//    parte e fique "PREPARADO": tudo gravado em disco, bloqueado, mas ainda
//    NÃO confirmado. Cada nó vota SIM (PREPARE TRANSACTION ok) ou NÃO (erro).
//
//  FASE 2 (DECISÃO / COMMIT ou ROLLBACK)
//    - Todos votaram SIM  -> grava a decisão COMMIT no log (NFS) e manda
//                            COMMIT PREPARED a todos.
//    - Algum votou NÃO    -> manda ROLLBACK a todos.
//
//  O log de decisões fica no NFS (/audit/2pc.log): se este nó de API morrer,
//  o outro nó de API lê o log e termina o trabalho (RECUPERAÇÃO).
// ============================================================

const fs = require("fs/promises");
const path = require("path");
const crypto = require("crypto");
const { shards, shardDaConta } = require("./db");

const NODE_NAME = process.env.NODE_NAME || "api";
const LOG_2PC = path.join(process.env.AUDIT_DIR || "/audit", "2pc.log");

// Moeda de cada fragmento e câmbio fixo (valor de 1 unidade em USD)
const MOEDA = { EU: "EUR", AM: "USD", AF: "MZN" };
// 5 moedas aceites nos balcões (depósitos/levantamentos); a conta guarda sempre a moeda da sua região
const EM_USD = { USD: 1.0, EUR: 1.08, MZN: 1 / 63.9, ZAR: 1 / 18.2, GBP: 1.27 };
const NOME_MOEDA = { USD: "Dólar americano", EUR: "Euro", MZN: "Metical", ZAR: "Rand sul-africano", GBP: "Libra esterlina" };

// Tempo após o qual uma transacção PREPARADA sem decisão é considerada órfã
const LIMITE_ORFA_MS = 40_000;  // maior que a pausa máxima (25 s)

const esperar = (ms) => new Promise((r) => setTimeout(r, ms));
const arred = (v) => Math.round(v * 100) / 100;

function converter(valor, de, para) {
  return arred((valor * EM_USD[de]) / EM_USD[para]);
}

// ---------- LOG DO COORDENADOR (no NFS) ----------
async function log2pc(txId, fase, extra = {}) {
  const linha = { hora: new Date().toISOString(), no: NODE_NAME, tx: txId, fase, ...extra };
  await fs.appendFile(LOG_2PC, JSON.stringify(linha) + "\n", "utf8");
  console.log(`[2PC ${NODE_NAME}] ${txId} ${fase}`, extra.detalhe || "");
  return linha;
}

async function lerLog2pc() {
  try {
    const txt = await fs.readFile(LOG_2PC, "utf8");
    return txt.trim().split("\n").filter(Boolean).map((l) => JSON.parse(l));
  } catch (e) {
    if (e.code === "ENOENT") return [];
    throw e;
  }
}

// ---------- FASE 1 num participante ----------
// Executa a operação local e termina com PREPARE TRANSACTION (voto SIM).
async function preparar(pool, gid, contaId, tipo, valor, txId, descricao = null) {
  let cliente;
  try {
    cliente = await pool.connect();
  } catch (e) {
    // Nó de BD inacessível = não pode prometer nada -> voto NÃO
    return { voto: "NAO", erro: `nó inacessível: ${e.message}`, inacessivel: true };
  }
  try {
    await cliente.query("BEGIN");
    // Bloqueio PESSIMISTA: a linha fica trancada até ao fim da transacção
    const r = await cliente.query("SELECT saldo FROM contas WHERE id = $1 FOR UPDATE", [contaId]);
    if (r.rowCount === 0) throw new Error(`Conta ${contaId} não existe`);
    const sinal = tipo === "DEBITO" ? -1 : 1;
    // Se o saldo ficar negativo, o CHECK (saldo >= 0) da BD rejeita -> voto NÃO
    const s = await cliente.query("UPDATE contas SET saldo = saldo + $1 WHERE id = $2 RETURNING saldo", [sinal * valor, contaId]);
    await cliente.query(
      "INSERT INTO movimentos (tx_id, conta_id, tipo, valor, descricao, saldo_apos) VALUES ($1, $2, $3, $4, $5, $6)",
      [txId, contaId, tipo, valor, descricao, s.rows[0].saldo]
    );
    await cliente.query(`PREPARE TRANSACTION '${gid}'`); // grava em disco, ainda sem confirmar
    return { voto: "SIM" };
  } catch (e) {
    await cliente.query("ROLLBACK").catch(() => {});
    return { voto: "NAO", erro: e.message };
  } finally {
    cliente.release();
  }
}

// ---------- FASE 2 num participante ----------
async function concluir(pool, gid, decisao) {
  const sql = decisao === "COMMIT" ? `COMMIT PREPARED '${gid}'` : `ROLLBACK PREPARED '${gid}'`;
  try {
    await pool.query(sql);
    return { ok: true };
  } catch (e) {
    // "does not exist" = já foi concluída (por exemplo, pela recuperação)
    if (/does not exist/.test(e.message)) return { ok: true, nota: "já concluída" };
    return { ok: false, erro: e.message };
  }
}

// ============================================================
//  TRANSFERÊNCIA
//  opcoes.falha: "ANTES_DA_DECISAO" | "DEPOIS_DA_DECISAO"  (simula queda do coordenador)
//  opcoes.pausa_ms: pausa entre a fase 1 e a fase 2 (para derrubar um nó à mão)
// ============================================================
async function transferir({ origem, destino, valor, falha, pausa_ms, iniciado_por, sha256_pedido, txIdFixo, descricao }) {
  valor = arred(Number(valor));
  if (!origem || !destino || !(valor > 0)) throw new Error("Indique origem, destino e valor > 0");
  if (origem === destino) throw new Error("Origem e destino iguais");

  const A = shardDaConta(origem);
  const B = shardDaConta(destino);
  const moedaA = MOEDA[A.regiao], moedaB = MOEDA[B.regiao];
  const valorDestino = converter(valor, moedaA, moedaB);

  // txIdFixo: usado quando a operação vem da FILA (mantém o mesmo id -> idempotência)
  const txId = txIdFixo || `tx_${Date.now()}_${crypto.randomBytes(3).toString("hex")}`;
  const nota = descricao ? ` · ${String(descricao).slice(0, 60)}` : "";
  const etapas = [];
  const etapa = async (fase, extra) => etapas.push(await log2pc(txId, fase, extra));

  // Hash SHA-256 do registo da transacção: qualquer alteração posterior ao log é detectável
  const hash_tx = crypto.createHash("sha256")
    .update(JSON.stringify({ txId, origem, destino, valor, moedaA, valorDestino, moedaB, iniciado_por }))
    .digest("hex");

  await etapa("INICIO", {
    detalhe: `${origem} (${A.regiao}) -> ${destino} (${B.regiao})`,
    iniciado_por, sha256_pedido, hash_tx,
    origem, destino, valor, moeda_origem: moedaA, valor_destino: valorDestino, moeda_destino: moedaB,
    participantes: [...new Set([`db-${A.regiao.toLowerCase()}`, `db-${B.regiao.toLowerCase()}`])],
  });

  // ---- Caso simples: as duas contas no MESMO fragmento -> transacção local ----
  if (A.regiao === B.regiao) {
    let c;
    try { c = await A.pool.connect(); }
    catch (e) {
      await etapa("CONCLUIDA", { detalhe: `nó inacessível: ${e.message}`, resultado: "ROLLBACK" });
      return { txId, resultado: "ROLLBACK", tipo: "LOCAL", motivo: `nó inacessível: ${e.message}`, inacessiveis: [`db-${A.regiao.toLowerCase()}`], recusa_negocio: false, etapas };
    }
    try {
      await c.query("BEGIN");
      const d = await c.query("UPDATE contas SET saldo = saldo - $1 WHERE id = $2 RETURNING saldo", [valor, origem]);
      const k = await c.query("UPDATE contas SET saldo = saldo + $1 WHERE id = $2 RETURNING saldo", [valor, destino]);
      if (d.rowCount !== 1 || k.rowCount !== 1) throw new Error("Conta de origem ou destino inexistente");
      await c.query("INSERT INTO movimentos (tx_id, conta_id, tipo, valor, descricao, saldo_apos) VALUES ($1,$2,'DEBITO',$3,$5,$6),($1,$4,'CREDITO',$3,$7,$8)",
        [txId, origem, valor, destino, `Transferência para ${destino}${nota}`, d.rows[0].saldo, `Transferência de ${origem}${nota}`, k.rows[0].saldo]);
      await c.query("COMMIT");
      await etapa("CONCLUIDA", { detalhe: "transacção local (mesmo fragmento, sem 2PC)", resultado: "COMMIT" });
      return { txId, resultado: "COMMIT", tipo: "LOCAL", hash_tx, etapas };
    } catch (e) {
      await c.query("ROLLBACK").catch(() => {});
      await etapa("CONCLUIDA", { detalhe: e.message, resultado: "ROLLBACK" });
      return { txId, resultado: "ROLLBACK", tipo: "LOCAL", motivo: e.message, inacessiveis: [], recusa_negocio: true, etapas };
    } finally { c.release(); }
  }

  // ---- 2PC: contas em fragmentos DIFERENTES ----
  const gidA = `${txId}_${A.regiao}`;
  const gidB = `${txId}_${B.regiao}`;

  // FASE 1: PREPARE nos dois nós EM PARALELO
  await etapa("FASE1_PREPARE", { detalhe: `a pedir voto a db-${A.regiao.toLowerCase()} e db-${B.regiao.toLowerCase()}` });
  const [vA, vB] = await Promise.all([
    preparar(A.pool, gidA, origem, "DEBITO", valor, txId, `Transferência para ${destino} (${valorDestino.toFixed(2)} ${moedaB})${nota}`),
    preparar(B.pool, gidB, destino, "CREDITO", valorDestino, txId, `Transferência de ${origem} (${valor.toFixed(2)} ${moedaA})${nota}`),
  ]);
  await etapa("VOTOS", {
    detalhe: `db-${A.regiao.toLowerCase()}=${vA.voto}, db-${B.regiao.toLowerCase()}=${vB.voto}`,
    votos: { [`db-${A.regiao.toLowerCase()}`]: vA, [`db-${B.regiao.toLowerCase()}`]: vB },
  });

  if (pausa_ms) {
    const p = Math.min(Number(pausa_ms), 25_000);
    await etapa("PAUSA", { detalhe: `${p} ms entre as fases (janela para simular falha)` });
    await esperar(p);
  }

  if (falha === "ANTES_DA_DECISAO") {
    await etapa("FALHA_SIMULADA", { detalhe: "coordenador morre ANTES de gravar a decisão" });
    setTimeout(() => process.exit(1), 200);
    return { txId, resultado: "COORDENADOR_CAIU", etapas };
  }

  // DECISÃO (ponto sem retorno): só COMMIT se TODOS votaram SIM
  const decisao = vA.voto === "SIM" && vB.voto === "SIM" ? "COMMIT" : "ROLLBACK";
  await etapa("DECISAO", { detalhe: decisao, decisao });

  if (falha === "DEPOIS_DA_DECISAO") {
    await etapa("FALHA_SIMULADA", { detalhe: "coordenador morre DEPOIS de gravar a decisão" });
    setTimeout(() => process.exit(1), 200);
    return { txId, resultado: "COORDENADOR_CAIU", decisao, etapas };
  }

  // FASE 2: aplicar a decisão (só nos que ficaram preparados)
  const pend = [];
  if (vA.voto === "SIM") pend.push(["A", A, gidA]);
  if (vB.voto === "SIM") pend.push(["B", B, gidB]);
  const res2 = await Promise.all(pend.map(([, s, gid]) => concluir(s.pool, gid, decisao)));
  const falhou = res2.some((r) => !r.ok);

  await etapa("FASE2_" + decisao, {
    detalhe: falhou ? "um participante não respondeu — fica pendente para a recuperação" : "aplicada em todos os participantes",
    resultados: res2,
  });
  await etapa("CONCLUIDA", { resultado: decisao, pendente: falhou });

  return {
    txId, tipo: "2PC", resultado: decisao, pendente_recuperacao: falhou, hash_tx,
    // nós que estavam INACESSÍVEIS (≠ recusa por regra de negócio): permite pôr a operação em fila
    inacessiveis: [[A.regiao, vA], [B.regiao, vB]].filter(([, v]) => v.inacessivel).map(([r]) => `db-${r.toLowerCase()}`),
    recusa_negocio: [vA, vB].some((v) => v.voto === "NAO" && !v.inacessivel),
    motivo: decisao === "ROLLBACK" ? vA.erro || vB.erro : undefined,
    origem: { conta: origem, debito: valor, moeda: moedaA },
    destino: { conta: destino, credito: valorDestino, moeda: moedaB },
    etapas,
  };
}

// ============================================================
//  RECUPERAÇÃO — corre ao arrancar e a cada 10 s
//  Procura transacções PREPARADAS esquecidas e decide com base no log do NFS:
//    - decisão COMMIT no log           -> COMMIT PREPARED
//    - decisão ROLLBACK ou SEM decisão -> ROLLBACK PREPARED ("presumed abort")
// ============================================================
async function recuperar() {
  const log = await lerLog2pc();
  const decisoes = new Map(log.filter((l) => l.fase === "DECISAO").map((l) => [l.tx, l.decisao]));
  const acoes = [];

  for (const [regiao, pool] of Object.entries(shards)) {
    let pendentes;
    try {
      // todas as transacções deste sistema (as da fila têm outro prefixo, ex.: "trf_…", não só "tx_…")
      pendentes = (await pool.query("SELECT gid, prepared FROM pg_prepared_xacts WHERE gid ~ '_(EU|AM|AF)$'")).rows;
    } catch { continue; } // nó em baixo: tenta na próxima ronda

    for (const { gid, prepared } of pendentes) {
      const txId = gid.replace(/_(EU|AM|AF)$/, "");
      const idade = Date.now() - new Date(prepared).getTime();
      let decisao = decisoes.get(txId);
      if (!decisao) {
        if (idade < LIMITE_ORFA_MS) continue;  // pode estar ainda em curso noutro nó
        decisao = "ROLLBACK";                  // presumed abort
      }
      const r = await concluir(pool, gid, decisao);
      if (r.ok) {
        acoes.push({ gid, regiao, decisao });
        await log2pc(txId, "RECUPERADA", { detalhe: `${gid} -> ${decisao} (por ${NODE_NAME})`, gid, decisao });
      }
    }
  }
  return acoes;
}

async function pendentesGlobais() {
  const out = {};
  for (const [regiao, pool] of Object.entries(shards)) {
    try {
      out[`db-${regiao.toLowerCase()}`] = (await pool.query("SELECT gid, prepared, owner, database FROM pg_prepared_xacts")).rows;
    } catch (e) { out[`db-${regiao.toLowerCase()}`] = { estado: "OFFLINE", erro: e.message }; }
  }
  return out;
}

module.exports = { transferir, recuperar, pendentesGlobais, lerLog2pc, converter, MOEDA, EM_USD, NOME_MOEDA };
