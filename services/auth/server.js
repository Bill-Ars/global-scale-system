// ============================================================
// Nó AUTH — Emissor de tokens JWT (autenticação distribuída)
// Só ESTE nó tem a chave PRIVADA. Os outros nós só têm a chave PÚBLICA
// e validam os tokens sozinhos, sem perguntar nada a este nó.
// ============================================================
const express = require("express");
const https = require("https");
const fs = require("fs");
const crypto = require("crypto");
const jwt = require("jsonwebtoken");

const app = express();
app.use(express.json());

const NODE_NAME = process.env.NODE_NAME || "auth";
const CHAVE_PRIVADA = fs.readFileSync("/certs/jwt-private.pem");
const HMAC_MASTER = process.env.HMAC_MASTER;              // segredo partilhado com as APIs
// ---------- Registo de utilizadores (persistente no volume /data) ----------
const path = require("path");
const FICHEIRO = process.env.USERS_FILE || "/data/utilizadores.json";
const CHAVE_SERVICO = crypto.createHmac("sha256", HMAC_MASTER).update("gsc-servico").digest("hex"); // só as APIs a conhecem

function carregarUtilizadores() {
  if (fs.existsSync(FICHEIRO)) return JSON.parse(fs.readFileSync(FICHEIRO, "utf8"));
  // 1.ª vez: o operador existe sempre; os clientes de demonstração só se BANCO_VAZIO != 1
  const demo = require("./utilizadores-demo.json");
  const iniciais = process.env.BANCO_VAZIO === "1" ? demo.filter((u) => u.papel !== "CLIENTE") : demo;
  guardar(iniciais);
  console.log(`[auth] registo inicial criado com ${iniciais.length} utilizador(es)`);
  return iniciais;
}
function guardar(lista) {
  fs.mkdirSync(path.dirname(FICHEIRO), { recursive: true });
  fs.writeFileSync(FICHEIRO + ".tmp", JSON.stringify(lista, null, 2));
  fs.renameSync(FICHEIRO + ".tmp", FICHEIRO);           // escrita atómica
}
function hashPassword(password) {
  const sal = crypto.randomBytes(16).toString("hex");
  return `scrypt$${sal}$${crypto.scryptSync(password, sal, 32).toString("hex")}`;
}
let UTILIZADORES = carregarUtilizadores();               // passwords guardadas com scrypt (nunca em claro)

// Garante que os funcionários do banco (operador, balcão, técnico, auditor) existem sempre
{
  const staff = require("./utilizadores-demo.json").filter((u) => u.papel !== "CLIENTE");
  // As contas de DEMONSTRAÇÃO dos funcionários são repostas em cada arranque (papel + palavra-passe da demo),
  // mesmo que o ficheiro persistente /data/utilizadores.json seja de uma versão antiga.
  let mudou = false;
  for (const s of staff) {
    const i = UTILIZADORES.findIndex((u) => u.utilizador === s.utilizador);
    if (i === -1) { UTILIZADORES.push(s); mudou = true; continue; }
    const u = UTILIZADORES[i];
    if (u.password_hash !== s.password_hash || u.papel !== s.papel) { UTILIZADORES[i] = { ...u, papel: s.papel, nome: s.nome, password_hash: s.password_hash }; mudou = true; }
  }
  if (mudou) { guardar(UTILIZADORES); console.log(`[auth] contas de demonstração dos funcionários repostas: ${staff.map((u) => u.utilizador).join(", ")}`); }
}

// Só os nós de API (que conhecem o segredo mestre) podem gerir utilizadores
function exigirServico(req, res, next) {
  const k = String(req.headers["x-chave-servico"] || "");
  if (k.length !== CHAVE_SERVICO.length || !crypto.timingSafeEqual(Buffer.from(k), Buffer.from(CHAVE_SERVICO)))
    return res.status(403).json({ erro: "Apenas serviços internos" });
  next();
}

// Verifica a password contra o hash scrypt (comparação em tempo constante)
function passwordCorrecta(password, guardado) {
  const [, sal, hash] = guardado.split("$");
  const calc = crypto.scryptSync(password, sal, 32);
  return crypto.timingSafeEqual(calc, Buffer.from(hash, "hex"));
}

// POST /login  { utilizador, password }
// Bloqueio após tentativas falhadas (protecção contra força bruta): 5 falhas -> 2 minutos
const FALHAS = new Map();   // utilizador -> { n, ate }
const MAX_FALHAS = 5, BLOQUEIO_MS = 120_000;
const AGENCIAS = ["Maputo — Sede", "Beira", "Nampula", "Lisboa", "Nova Iorque"];

// POST /login  { utilizador, password, portal?: "CLIENTE" | "FUNCIONARIO", agencia? }
app.post("/login", (req, res) => {
  const { utilizador, password, portal, agencia } = req.body || {};
  const f = FALHAS.get(utilizador);
  if (f && f.ate > Date.now()) {
    return res.status(429).json({ erro: `Conta temporariamente bloqueada por excesso de tentativas. Tente daqui a ${Math.ceil((f.ate - Date.now()) / 1000)} s.` });
  }
  const u = UTILIZADORES.find((x) => x.utilizador === utilizador);
  if (!u || !password || !passwordCorrecta(password, u.password_hash)) {
    const n = (f && f.ate <= Date.now() && f.ate ? 0 : f?.n || 0) + 1;
    FALHAS.set(utilizador, { n, ate: n >= MAX_FALHAS ? Date.now() + BLOQUEIO_MS : 0 });
    console.log(`[${NODE_NAME}] login RECUSADO: ${utilizador} (tentativa ${n})`);
    return res.status(401).json({ erro: n >= MAX_FALHAS ? "Credenciais inválidas. Conta bloqueada durante 2 minutos." : `Credenciais inválidas (tentativa ${n} de ${MAX_FALHAS})` });
  }
  // Portais separados, como num banco real: clientes no Internet Banking, funcionários no portal interno
  if (portal === "CLIENTE" && u.papel !== "CLIENTE")
    return res.status(403).json({ erro: "Esta é uma conta de funcionário. Use o Portal de Funcionários." });
  if (portal === "FUNCIONARIO" && u.papel === "CLIENTE")
    return res.status(403).json({ erro: "Esta é uma conta de cliente. Use o Internet Banking." });
  FALHAS.delete(utilizador);
  const ag = u.papel !== "CLIENTE" ? (AGENCIAS.includes(agencia) ? agencia : AGENCIAS[0]) : undefined;

  const jti = crypto.randomUUID(); // id único do token
  const token = jwt.sign(
    { sub: u.utilizador, nome: u.nome, papel: u.papel, conta: u.conta, agencia: ag },
    CHAVE_PRIVADA,
    { algorithm: "RS256", expiresIn: "2h", issuer: "gsc-auth", audience: "gsc-api", jwtid: jti }
  );

  // Chave de sessão para assinar mensagens (HMAC). Não vai dentro do token:
  // as APIs derivam-na sozinhas a partir do jti + segredo mestre.
  const chave_sessao = crypto.createHmac("sha256", HMAC_MASTER).update(jti).digest("hex");

  console.log(`[${NODE_NAME}] login OK: ${u.utilizador} (${u.papel})${ag ? " na agência " + ag : ""}`);
  res.json({ emitido_por: NODE_NAME, token, chave_sessao, expira_em_s: 7200,
             utilizador: { utilizador: u.utilizador, nome: u.nome, papel: u.papel, conta: u.conta, agencia: ag } });
});

// ---------- Gestão de utilizadores (chamado pelas APIs) ----------
const publico = (u) => ({ utilizador: u.utilizador, nome: u.nome, papel: u.papel, conta: u.conta, criado_em: u.criado_em, criado_por: u.criado_por });

// POST /verificar-cliente { conta, password } — "terminal de PIN" do balcão.
// O cliente confirma o levantamento com a SUA palavra-passe; a funcionária nunca a vê guardada.
app.post("/verificar-cliente", exigirServico, (req, res) => {
  const { conta, password } = req.body || {};
  const u = UTILIZADORES.find((x) => x.papel === "CLIENTE" && x.conta === conta);
  if (!u) return res.status(404).json({ erro: `A conta ${conta} não tem utilizador de Internet Banking associado` });
  const chave = `pin:${conta}`, f = FALHAS.get(chave);
  if (f && f.ate > Date.now()) return res.status(429).json({ erro: `Confirmação bloqueada por excesso de tentativas. Tente daqui a ${Math.ceil((f.ate - Date.now()) / 1000)} s.` });
  if (!password || !passwordCorrecta(password, u.password_hash)) {
    const n = (f?.ate && f.ate <= Date.now() ? 0 : f?.n || 0) + 1;
    FALHAS.set(chave, { n, ate: n >= MAX_FALHAS ? Date.now() + BLOQUEIO_MS : 0 });
    console.log(`[${NODE_NAME}] PIN de levantamento RECUSADO: ${conta} (tentativa ${n})`);
    return res.status(401).json({ erro: n >= MAX_FALHAS ? "Palavra-passe do cliente incorrecta. Confirmação bloqueada durante 2 minutos." : `Palavra-passe do cliente incorrecta (tentativa ${n} de ${MAX_FALHAS})` });
  }
  FALHAS.delete(chave);
  res.json({ ok: true, utilizador: u.utilizador, nome: u.nome });
});

app.get("/utilizadores", exigirServico, (req, res) => res.json({ utilizadores: UTILIZADORES.map(publico) }));

app.post("/utilizadores", exigirServico, (req, res) => {
  const { utilizador, password, nome, conta } = req.body || {};
  if (!/^[a-z0-9._-]{3,20}$/.test(utilizador || "")) return res.status(400).json({ erro: "Utilizador inválido (3-20 caracteres: letras minúsculas, números, . _ -)" });
  if (!password || password.length < 6) return res.status(400).json({ erro: "A palavra-passe tem de ter pelo menos 6 caracteres" });
  if (UTILIZADORES.some((u) => u.utilizador === utilizador)) return res.status(409).json({ erro: `O utilizador '${utilizador}' já existe` });
  const novo = { utilizador, nome, papel: "CLIENTE", conta, password_hash: hashPassword(password), criado_em: new Date().toISOString() };
  UTILIZADORES = [...UTILIZADORES, novo]; guardar(UTILIZADORES);
  console.log(`[${NODE_NAME}] utilizador criado: ${utilizador} -> ${conta}`);
  res.status(201).json(publico(novo));
});

// ---------- Funcionários (criados pelo administrador através das APIs) ----------
const PAPEIS_FUNCIONARIO = ["BALCAO", "TECNICO", "AUDITOR"];
app.post("/funcionarios", exigirServico, (req, res) => {
  const { utilizador, password, nome, papel, criado_por } = req.body || {};
  if (!PAPEIS_FUNCIONARIO.includes(papel)) return res.status(400).json({ erro: `Papel inválido. Use: ${PAPEIS_FUNCIONARIO.join(", ")}` });
  if (!nome || nome.trim().length < 3) return res.status(400).json({ erro: "Indique o nome completo" });
  if (!/^[a-z0-9._-]{3,20}$/.test(utilizador || "")) return res.status(400).json({ erro: "Utilizador inválido (3-20 caracteres: letras minúsculas, números, . _ -)" });
  if (!password || password.length < 6) return res.status(400).json({ erro: "A palavra-passe tem de ter pelo menos 6 caracteres" });
  const existente = UTILIZADORES.find((u) => u.utilizador === utilizador);
  if (existente) {
    const quem = existente.papel === "CLIENTE" ? `um cliente (conta ${existente.conta})` : `um funcionário (${existente.papel})`;
    const base = utilizador.slice(0, 14);
    return res.status(409).json({ erro: `O nome de utilizador '${utilizador}' já pertence a ${quem}. Cada utilizador é único no banco — escolha outro, por exemplo '${base}.${papel.toLowerCase()}' ou '${base}.func'.` });
  }
  const novo = { utilizador, nome: nome.trim(), papel, conta: null, password_hash: hashPassword(password), criado_em: new Date().toISOString(), criado_por };
  UTILIZADORES = [...UTILIZADORES, novo]; guardar(UTILIZADORES);
  console.log(`[${NODE_NAME}] funcionário criado: ${utilizador} (${papel}) por ${criado_por}`);
  res.status(201).json(publico(novo));
});
app.delete("/funcionarios/:u", exigirServico, (req, res) => {
  const u = UTILIZADORES.find((x) => x.utilizador === req.params.u);
  if (!u) return res.status(404).json({ erro: "Funcionário não existe" });
  if (!PAPEIS_FUNCIONARIO.includes(u.papel)) return res.status(400).json({ erro: "Só funcionários (balcão, técnico, auditor) podem ser removidos aqui" });
  UTILIZADORES = UTILIZADORES.filter((x) => x !== u); guardar(UTILIZADORES);
  console.log(`[${NODE_NAME}] funcionário removido: ${u.utilizador}`);
  res.json(publico(u));
});

app.delete("/utilizadores/:u", exigirServico, (req, res) => {
  const u = UTILIZADORES.find((x) => x.utilizador === req.params.u);
  if (!u) return res.status(404).json({ erro: "Utilizador não existe" });
  if (u.papel !== "CLIENTE") return res.status(400).json({ erro: "Funcionários do banco não podem ser removidos aqui" });
  UTILIZADORES = UTILIZADORES.filter((x) => x !== u); guardar(UTILIZADORES);
  console.log(`[${NODE_NAME}] utilizador removido: ${u.utilizador}`);
  res.json(publico(u));
});

// Chave pública (para quem quiser validar tokens)
app.get("/chave-publica", (req, res) => res.type("text/plain").send(fs.readFileSync("/certs/jwt-public.pem")));
app.get("/agencias", (req, res) => res.json({ agencias: AGENCIAS }));
app.get("/info", (req, res) => res.json({ no: NODE_NAME, funcao: "emissor JWT (RS256)", utilizadores: UTILIZADORES.length }));

// Servidor HTTPS (TLS) com o certificado emitido pela CA do projecto
https.createServer({ key: fs.readFileSync("/certs/auth.key"), cert: fs.readFileSync("/certs/auth.crt") }, app)
  .listen(3000, () => console.log(`[${NODE_NAME}] HTTPS na porta 3000`));
