// ============================================================
// db.js — Acesso à Base de Dados Distribuída (3 fragmentos, cada um com RÉPLICA)
//
//   Fragmentação: a conta "EU-001" vive no fragmento EU, "AM-…" no AM, "AF-…" no AF.
//   Replicação:   cada fragmento tem 2 nós PostgreSQL — primário e réplica (streaming
//                 replication nativa do PostgreSQL: a réplica recebe o WAL em tempo real).
//   Failover:     se o nó activo de um fragmento deixar de responder, a API PROMOVE a
//                 réplica a primária (pg_promote) e passa a usá-la. As operações continuam
//                 a ser executadas na hora, sem fila.
//   Vedação:      a decisão fica gravada no NFS (partilhado pelos 2 nós da API), para que
//                 nenhum deles volte a usar o nó antigo, que ficou com dados desactualizados
//                 (evita "split brain"). O nó antigo só regressa como nova réplica.
// ============================================================
const { Pool, Client } = require("pg");
const fs = require("fs");
const path = require("path");
const net = require("net");

const SSL = process.env.DB_SSL === "off" ? false : {
  ca: fs.readFileSync(process.env.CA_CERT || "/certs/ca.crt"),
  rejectUnauthorized: true,           // recusa servidores com certificado não emitido pela nossa CA
};
const NODE_NAME = process.env.NODE_NAME || "api";
const DIR_ESTADO = process.env.AUDIT_DIR || "/audit";

const ehIndisponivel = (e) => /ECONNREFUSED|ENOTFOUND|EAI_AGAIN|timeout|terminat|ETIMEDOUT|ECONNRESET|EHOSTUNREACH|não respondeu|server closed the connection|Connection ended|the database system is (starting up|shutting down|in recovery mode)|read-only transaction|recovery is in progress/i.test(String(e?.message || e));

function novoPool(host) {
  const p = new Pool({ host, port: 5432, user: process.env.DB_USER || "gsc", password: process.env.DB_PASSWORD || "gsc_pass",
    database: process.env.DB_NAME || "banco", max: 10, connectionTimeoutMillis: 3000, ssl: SSL,
    // uma consulta presa (ex.: linha bloqueada por uma transacção 2PC por decidir) é cancelada, em vez de prender ligações
    statement_timeout: 15000, query_timeout: 10000, options: "-c lock_timeout=8000", idleTimeoutMillis: 30000,
    keepAlive: true, keepAliveInitialDelayMillis: 5000 });   // query_timeout: do lado do cliente, para uma rede cortada não pendurar
  p.on("error", (e) => console.error(`[BD ${host}] ligação perdida: ${e.message}`));
  return p;
}

// ------------------------------------------------------------
// Um fragmento = par primário/réplica com failover automático.
// Tem a mesma interface de um Pool (query, connect), por isso o resto do código
// (coordenador 2PC, operações, recuperação) não precisou de mudar.
// ------------------------------------------------------------
class Fragmento {
  constructor(regiao, primario, replica) {
    this.regiao = regiao;
    this.nos = { [primario]: novoPool(primario), [replica]: novoPool(replica) };
    this.nomes = [primario, replica];
    this.ficheiro = path.join(DIR_ESTADO, `failover-${regiao}.json`);
    this.estadoNfs = null; this.lidoEm = 0; this.aLer = null;
    try { this.estadoNfs = JSON.parse(fs.readFileSync(this.ficheiro, "utf8")); } catch {}   // só no arranque
    this.activo = this.estadoNfs?.activo || primario;
    this.aPromover = null;
    this.historico = [];
  }
  get outro() { return this.nomes.find((n) => n !== this.activo); }
  get pool() { return this.nos[this.activo]; }
  // Estado partilhado no NFS: lido de forma ASSÍNCRONA e no máximo a cada 2 s
  // (nunca bloqueia o Node.js, mesmo que o NFS esteja lento).
  lerEstado() { return this.estadoNfs; }
  async refrescarEstado(forcar = false) {
    if (!forcar && Date.now() - this.lidoEm < 2000) return this.estadoNfs;
    if (this.aLer) return this.aLer;
    this.aLer = fs.promises.readFile(this.ficheiro, "utf8").then((t) => { this.estadoNfs = JSON.parse(t); }).catch(() => {})
      .finally(() => { this.lidoEm = Date.now(); this.aLer = null; });
    await this.aLer;
    return this.estadoNfs;
  }
  gravarEstado(extra) {
    const e = { regiao: this.regiao, activo: this.activo, vedado: this.outro, ...extra, decidido_por: NODE_NAME, em: new Date().toISOString() };
    this.estadoNfs = e; this.lidoEm = Date.now();
    const tmp = `${this.ficheiro}.${NODE_NAME}.tmp`;
    fs.promises.writeFile(tmp, JSON.stringify(e, null, 2)).then(() => fs.promises.rename(tmp, this.ficheiro))
      .catch((x) => console.error(`[failover ${this.regiao}] não gravei o estado: ${x.message}`));
    return e;
  }
  // Se o outro nó da API já fez failover, adopta a decisão dele (usa o último estado lido; refresca em fundo).
  sincronizar() {
    this.refrescarEstado().catch(() => {});
    const e = this.estadoNfs;
    if (e?.activo && e.activo !== this.activo && this.nos[e.activo]) {
      console.log(`[failover ${this.regiao}] a adoptar decisão de ${e.decidido_por}: activo = ${e.activo}`);
      this.activo = e.activo;
    }
  }
  // Papel real de um nó: "primario" (aceita escritas), "replica" (em recuperação) ou null (em baixo)
  async papel(nome) {
    try {
      const r = await Promise.race([this.nos[nome].query("SELECT pg_is_in_recovery() AS rec"),
        new Promise((_, ko) => setTimeout(() => ko(new Error("sem resposta")), 2500))]);
      return r.rows[0].rec ? "replica" : "primario";
    } catch { return null; }
  }
  // Confirmação ANTES de promover, em dois níveis:
  //   1) TCP: a porta 5432 aceita ligação? Se NÃO (2 tentativas) -> a máquina está em BAIXO (contentor parado,
  //      rede cortada): failover imediato.
  //   2) PostgreSQL: a porta abre mas a base não responde -> está LENTA (sobrecarga, bloqueio): não promove já.
  //   Erros que não provam queda (certificado, password, demasiadas ligações) -> "erro": nunca promove.
  tcp(nome, ms = 2000) {
    return new Promise((ok) => {
      const s = net.connect({ host: nome, port: 5432 });
      const fim = (v) => { s.destroy(); ok(v); };
      s.setTimeout(ms, () => fim(false)); s.once("connect", () => fim(true)); s.once("error", () => fim(false));
    });
  }
  async confirmar(nome) {
    let tcpOk = await this.tcp(nome);
    if (!tcpOk) { await new Promise((r) => setTimeout(r, 800)); tcpOk = await this.tcp(nome); }
    if (!tcpOk) { this.ultimoErro = { no: nome, erro: "porta 5432 não aceita ligações (nó em baixo)", em: new Date().toISOString() }; return "baixo"; }
    for (let i = 0; i < 2; i++) {
      const c = new Client({ host: nome, port: 5432, user: process.env.DB_USER || "gsc", password: process.env.DB_PASSWORD || "gsc_pass",
        database: process.env.DB_NAME || "banco", ssl: SSL, connectionTimeoutMillis: 4000, statement_timeout: 4000 });
      c.on("error", () => {});
      try {
        await c.connect();
        const r = await c.query("SELECT pg_is_in_recovery() AS rec");
        return r.rows[0].rec ? "replica" : "primario";
      } catch (e) {
        this.ultimoErro = { no: nome, erro: e.message, em: new Date().toISOString() };
        if (/ECONNREFUSED|EHOSTUNREACH|ENETUNREACH|shutting down|starting up|terminat|Connection ended/i.test(e.message)) return "baixo";
        if (!/timeout|ETIMEDOUT/i.test(e.message)) {
          console.error(`[failover ${this.regiao}] ${nome} respondeu com erro (não é queda): ${e.message}`);
          return "erro";
        }
      } finally { c.end().catch(() => {}); }
    }
    return "lento";
  }
  // Decide e, se preciso, promove a réplica. Devolve true se o activo mudou.
  async failover(motivo) {
    if (this.aPromover) return this.aPromover;
    this.aPromover = (async () => {
      await this.refrescarEstado(true); this.sincronizar();
      const [pa, po] = await Promise.all([this.confirmar(this.activo), this.confirmar(this.outro)]);
      if (pa === "primario") { this.lentoDesde = null; return false; }   // o activo está bem (falha passageira)
      if (pa === "erro" || pa === "replica" && po !== "primario") return false;   // não é queda comprovada: não mexe
      if (pa === "lento") {                                       // lento ≠ em baixo: só promove se durar mais de 30 s
        this.lentoDesde = this.lentoDesde || Date.now();
        if (Date.now() - this.lentoDesde < 30000) { console.log(`[failover ${this.regiao}] ${this.activo} está LENTO (não em baixo): sem failover`); return false; }
      }
      const emBaixo = pa === "baixo" || pa === "lento";
      if (po === "primario" && emBaixo) return this.mudar(motivo, "réplica já era primária");
      if (po === "primario" && pa === "replica") return this.mudar("o nó activo é uma réplica (estado antigo)", "corrigido");
      if (po === "replica" && emBaixo) {
        console.log(`[failover ${this.regiao}] ${this.activo} não responde (${motivo}). A PROMOVER ${this.outro} a primária...`);
        try { await this.nos[this.outro].query("SELECT pg_promote(true, 15)"); }
        catch (e) { if (!/not in recovery|recovery is not in progress/i.test(e.message)) { console.error(`[failover ${this.regiao}] promoção falhou: ${e.message}`); return false; } }
        return this.mudar(motivo, "réplica promovida (pg_promote)");
      }
      return false;                                               // os dois em baixo: fica para a fila
    })().finally(() => { this.aPromover = null; });
    return this.aPromover;
  }
  mudar(motivo, accao) {
    this.lentoDesde = null;
    const antes = this.activo;
    this.activo = this.outro;
    const e = this.gravarEstado({ anterior: antes, motivo: String(motivo).slice(0, 160), accao });
    this.historico.unshift(e); this.historico = this.historico.slice(0, 10);
    console.log(`[failover ${this.regiao}] ${antes} -> ${this.activo} (${accao}). ${antes} fica VEDADO até ser reconstruído como réplica.`);
    if (typeof Fragmento.aoMudar === "function") Fragmento.aoMudar(e);
    return true;
  }
  async query(...args) {
    this.sincronizar();
    try { return await this.pool.query(...args); }
    catch (e) {
      if (!ehIndisponivel(e) || !(await this.failover(e.message))) throw e;
      return this.pool.query(...args);                            // repete no novo primário
    }
  }
  async connect() {
    this.sincronizar();
    try { return await this.pool.connect(); }
    catch (e) {
      if (!ehIndisponivel(e) || !(await this.failover(e.message))) throw e;
      return this.pool.connect();
    }
  }
  on() { return this; }
  // Vigilância periódica (mesmo sem pedidos de clientes)
  async vigiar() {
    this.sincronizar();
    if ((await this.papel(this.activo)) !== "primario") await this.failover("vigilância: o nó activo não responde como primário");
  }
  async estado() {
    const [p0, p1] = await Promise.all(this.nomes.map((n) => this.papel(n)));
    const papeis = { [this.nomes[0]]: p0, [this.nomes[1]]: p1 };
    return { regiao: this.regiao, activo: this.activo, papeis, ultima_mudanca: this.lerEstado(), ultimo_erro: this.ultimoErro || null };
  }
}

const shards = {
  EU: new Fragmento("EU", process.env.DB_EU_HOST || "db-eu", process.env.DB_EU_REP || "db-eu-rep"),
  AM: new Fragmento("AM", process.env.DB_AM_HOST || "db-am", process.env.DB_AM_REP || "db-am-rep"),
  AF: new Fragmento("AF", process.env.DB_AF_HOST || "db-af", process.env.DB_AF_REP || "db-af-rep"),
};

// DIRECTÓRIO DE FRAGMENTAÇÃO (shard key = prefixo do id da conta)
function shardDaConta(contaId) {
  const prefixo = String(contaId || "").slice(0, 2).toUpperCase();
  if (!shards[prefixo]) throw new Error(`Conta '${contaId}' não pertence a nenhum fragmento conhecido`);
  return { regiao: prefixo, pool: shards[prefixo] };
}

// Migração do esquema (corre no primário activo de cada fragmento; a réplica recebe-a pelo WAL)
const esquemaOk = {};
async function garantirEsquema() {
  for (const [regiao, frag] of Object.entries(shards)) {
    if (esquemaOk[`${regiao}:${frag.activo}`]) continue;
    try {
      await frag.query("ALTER TABLE movimentos ADD COLUMN IF NOT EXISTS descricao VARCHAR(200), ADD COLUMN IF NOT EXISTS saldo_apos NUMERIC(14,2)");
      esquemaOk[`${regiao}:${frag.activo}`] = true;
    } catch { /* fragmento em baixo: tenta mais tarde */ }
  }
}
async function vigiarFragmentos() { await Promise.all(Object.values(shards).map((f) => f.vigiar().catch(() => {}))); }

module.exports = { shards, shardDaConta, ehIndisponivel, garantirEsquema, vigiarFragmentos, Fragmento };
