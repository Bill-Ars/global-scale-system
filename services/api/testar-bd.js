// Diagnóstico: liga a cada nó PostgreSQL (como a API faz: TLS + CA do projecto) e mostra o papel ou o erro exacto.
// Uso: docker exec api-1 node testar-bd.js
const { Client } = require("pg");
const fs = require("fs");
const ssl = { ca: fs.readFileSync(process.env.CA_CERT || "/certs/ca.crt"), rejectUnauthorized: true };
(async () => {
  for (const host of ["db-eu", "db-eu-rep", "db-am", "db-am-rep", "db-af", "db-af-rep"]) {
    const c = new Client({ host, port: 5432, user: "gsc", password: "gsc_pass", database: "banco", ssl, connectionTimeoutMillis: 5000 });
    c.on("error", () => {});
    const t = Date.now();
    try {
      await c.connect();
      const r = await c.query(`SELECT pg_is_in_recovery() AS rec, (SELECT count(*) FROM contas)::int AS contas,
        (SELECT count(*) FROM pg_prepared_xacts)::int AS prep, (SELECT count(*) FROM pg_stat_activity)::int AS ligacoes,
        (SELECT coalesce(sum(saldo),0) FROM contas)::text AS total`);
      const x = r.rows[0];
      console.log(`${host.padEnd(10)} ${x.rec ? "REPLICA " : "PRIMARIO"}  ${Date.now() - t} ms  contas=${x.contas}  saldo_total=${x.total}  preparadas=${x.prep}  ligacoes=${x.ligacoes}`);
    } catch (e) { console.log(`${host.padEnd(10)} ERRO      ${Date.now() - t} ms  ${e.message}`); }
    finally { await c.end().catch(() => {}); }
  }
})();
