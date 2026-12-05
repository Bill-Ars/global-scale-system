// ============================================================
// orquestrador — o ÚNICO nó com acesso ao Docker (socket /var/run/docker.sock)
// Serve para a consola de Infraestrutura simular falhas: desligar/ligar nós e repor réplicas.
// Segurança:
//   - não publica portas: só é alcançável dentro da rede gsc-net
//   - só aceita pedidos das APIs, assinados com HMAC-SHA256 (chave derivada de HMAC_MASTER) + janela de 30 s
//   - só mexe numa LISTA FIXA de contentores (nunca gateway, auth, nfs-server, nem ele próprio)
//   - recusa desligar a última API ligada (a consola ficaria sem ninguém para a servir)
// ============================================================
const http = require("http");
const crypto = require("crypto");

const PORTA = 4000;
const CHAVE = crypto.createHmac("sha256", process.env.HMAC_MASTER || "").update("gsc-orquestrador").digest("hex");
const PERMITIDOS = ["db-eu", "db-am", "db-af", "db-eu-rep", "db-am-rep", "db-af-rep", "api-1", "api-2", "legacy-bank"];
const APIS = ["api-1", "api-2"];

// ---- cliente mínimo da Docker Engine API pelo socket unix ----
function docker(metodo, caminho, corpo) {
  return new Promise((ok, ko) => {
    const dados = corpo ? JSON.stringify(corpo) : null;
    const req = http.request({ socketPath: process.env.DOCKER_SOCK || "/var/run/docker.sock", method: metodo, path: "/v1.43" + caminho,
      headers: dados ? { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(dados) } : {} }, (res) => {
      const partes = []; res.on("data", (p) => partes.push(p));
      res.on("end", () => { const b = Buffer.concat(partes); ok({ status: res.statusCode, corpo: b }); });
    });
    req.on("error", ko); req.setTimeout(60000, () => req.destroy(new Error("docker não respondeu")));
    if (dados) req.write(dados); req.end();
  });
}
async function estado(nome) {
  const r = await docker("GET", `/containers/${nome}/json`);
  if (r.status !== 200) return { nome, existe: false };
  const j = JSON.parse(r.corpo);
  return { nome, existe: true, a_correr: j.State.Running, estado: j.State.Status, saude: j.State.Health?.Status || null, desde: j.State.StartedAt };
}
async function exec(nome, cmd) {
  const c = await docker("POST", `/containers/${nome}/exec`, { Cmd: ["sh", "-c", cmd], AttachStdout: true, AttachStderr: true });
  if (c.status !== 201) throw new Error(`exec recusado (${c.status}): ${c.corpo}`);
  const { Id } = JSON.parse(c.corpo);
  await docker("POST", `/exec/${Id}/start`, { Detach: false, Tty: false });
  const i = JSON.parse((await docker("GET", `/exec/${Id}/json`)).corpo);
  if (i.ExitCode !== 0) throw new Error(`o comando terminou com o código ${i.ExitCode}`);
}

// ---- acções ----
const ACCOES = {
  async estado() { return { nos: await Promise.all(PERMITIDOS.map(estado)) }; },
  async parar({ no }) {
    if (APIS.includes(no)) {
      const outra = APIS.find((a) => a !== no);
      if (!(await estado(outra)).a_correr) throw Object.assign(new Error(`${outra} já está desligada: desligar ${no} deixava a consola sem nenhuma API`), { status: 409 });
      setTimeout(() => docker("POST", `/containers/${no}/stop?t=5`).catch(() => {}), 1500);   // responde primeiro, desliga depois
      return { no, accao: "a desligar" };
    }
    const r = await docker("POST", `/containers/${no}/stop?t=10`);
    if (![204, 304].includes(r.status)) throw new Error(`docker stop ${no}: HTTP ${r.status}`);
    return { no, accao: r.status === 304 ? "já estava desligado" : "desligado" };
  },
  async ligar({ no }) {
    const r = await docker("POST", `/containers/${no}/start`);
    if (![204, 304].includes(r.status)) throw new Error(`docker start ${no}: HTTP ${r.status}`);
    return { no, accao: r.status === 304 ? "já estava ligado" : "ligado" };
  },
  // Repor: o nó vedado recebe um marcador com o nome do primário e reinicia;
  // o db/arranque.sh vê o marcador, apaga os dados antigos e volta como réplica (pg_basebackup).
  async repor({ no, origem }) {
    if (!/^db-(eu|am|af)(-rep)?$/.test(no) || !/^db-(eu|am|af)(-rep)?$/.test(origem)) throw Object.assign(new Error("nós inválidos"), { status: 400 });
    if (!(await estado(no)).a_correr) { await docker("POST", `/containers/${no}/start`); await new Promise((r) => setTimeout(r, 4000)); }
    await exec(no, `echo ${origem} > /var/lib/postgresql/data/repor-de`);
    const r = await docker("POST", `/containers/${no}/restart?t=10`);
    if (r.status !== 204) throw new Error(`docker restart ${no}: HTTP ${r.status}`);
    return { no, origem, accao: "a reconstruir como réplica" };
  },
};

http.createServer((req, res) => {
  const partes = [];
  req.on("data", (p) => partes.push(p));
  req.on("end", async () => {
    const corpo = Buffer.concat(partes).toString();
    const responder = (status, obj) => { res.writeHead(status, { "Content-Type": "application/json" }); res.end(JSON.stringify(obj)); };
    try {
      const ts = Number(req.headers["x-timestamp"]);
      const esperado = crypto.createHmac("sha256", CHAVE).update(`${ts}\n${req.method}\n${req.url}\n${corpo}`).digest("hex");
      const dada = String(req.headers["x-assinatura"] || "");
      if (!ts || Math.abs(Date.now() - ts) > 30000 || dada.length !== esperado.length || !crypto.timingSafeEqual(Buffer.from(dada), Buffer.from(esperado)))
        return responder(401, { erro: "pedido não assinado por uma API do sistema" });
      const accao = req.url.replace(/^\//, "");
      if (!ACCOES[accao]) return responder(404, { erro: "acção desconhecida" });
      const dados = corpo ? JSON.parse(corpo) : {};
      if (dados.no && !PERMITIDOS.includes(dados.no)) return responder(403, { erro: `o nó ${dados.no} não pode ser controlado pela consola` });
      const r = await ACCOES[accao](dados);
      console.log(`[orquestrador] ${accao} ${dados.no || ""} -> ${r.accao || "ok"}`);
      responder(200, r);
    } catch (e) { console.error(`[orquestrador] erro: ${e.message}`); responder(e.status || 500, { erro: e.message }); }
  });
}).listen(PORTA, "0.0.0.0", () => console.log(`[orquestrador] à escuta em ${PORTA}; nós controláveis: ${PERMITIDOS.join(", ")}`));
