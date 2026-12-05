// ============================================================
// seguranca.js — Autenticação, autorização e integridade das mensagens
// ============================================================
const fs = require("fs");
const fsp = require("fs/promises");
const path = require("path");
const crypto = require("crypto");
const jwt = require("jsonwebtoken");

const CHAVE_PUBLICA = fs.readFileSync(process.env.JWT_PUBLIC_KEY || "/certs/jwt-public.pem");
const HMAC_MASTER = process.env.HMAC_MASTER;
const JANELA_MS = 60_000; // um pedido assinado só é válido durante 60 s
const DIR_NONCES = path.join(process.env.AUDIT_DIR || "/audit", "nonces");
fs.mkdirSync(DIR_NONCES, { recursive: true });

const sha256 = (dados) => crypto.createHash("sha256").update(dados).digest("hex");

// ------------------------------------------------------------
// 1) AUTENTICAÇÃO DESCENTRALIZADA (JWT RS256)
//    Valida a assinatura do token com a CHAVE PÚBLICA, localmente.
//    Não contacta o nó auth -> funciona mesmo que o auth esteja em baixo.
// ------------------------------------------------------------
function autenticar(req, res, next) {
  const cab = req.headers.authorization || "";
  const token = cab.startsWith("Bearer ") ? cab.slice(7) : null;
  if (!token) return res.status(401).json({ erro: "Token em falta (cabeçalho Authorization: Bearer ...)" });
  try {
    req.utilizador = jwt.verify(token, CHAVE_PUBLICA, { algorithms: ["RS256"], issuer: "gsc-auth", audience: "gsc-api" });
    next();
  } catch (e) {
    res.status(401).json({ erro: "Token inválido", detalhe: e.message });
  }
}

// ------------------------------------------------------------
// 2) AUTORIZAÇÃO por papel (RBAC)
// ------------------------------------------------------------
const exigirPapel = (...papeis) => (req, res, next) =>
  papeis.includes(req.utilizador?.papel)
    ? next()
    : res.status(403).json({ erro: `Acesso negado: requer papel ${papeis.join(" ou ")}`, o_seu_papel: req.utilizador?.papel });

// ------------------------------------------------------------
// 3) INTEGRIDADE + ANTI-REPLAY (HMAC-SHA256 + nonce + timestamp)
//    O cliente envia:
//      X-Timestamp : hora do pedido (ms)
//      X-Nonce     : número aleatório usado UMA só vez
//      X-Assinatura: HMAC_SHA256(chave_sessao, timestamp + "\n" + nonce + "\n" + SHA256(corpo))
//    A chave de sessão é derivada do jti do token: HMAC(segredo_mestre, jti)
// ------------------------------------------------------------
async function verificarAssinatura(req, res, next) {
  const ts = req.headers["x-timestamp"], nonce = req.headers["x-nonce"], assinatura = req.headers["x-assinatura"];
  if (!ts || !nonce || !assinatura)
    return res.status(401).json({ erro: "Mensagem não assinada (faltam X-Timestamp, X-Nonce ou X-Assinatura)" });

  // a) frescura: rejeita pedidos antigos (ou do "futuro")
  if (Math.abs(Date.now() - Number(ts)) > JANELA_MS)
    return res.status(401).json({ erro: "Pedido expirado (timestamp fora da janela de 60 s) — possível replay" });

  // b) integridade: recalcula o HMAC sobre o corpo EXACTO recebido
  const chave = crypto.createHmac("sha256", HMAC_MASTER).update(req.utilizador.jti).digest("hex");
  const hashCorpo = sha256(req.corpoBruto || "");
  const esperado = crypto.createHmac("sha256", chave).update(`${ts}\n${nonce}\n${hashCorpo}`).digest("hex");
  const a = Buffer.from(String(assinatura), "hex"), b = Buffer.from(esperado, "hex");
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b))
    return res.status(401).json({ erro: "Assinatura inválida — a mensagem foi adulterada ou a chave é errada", sha256_corpo_recebido: hashCorpo });

  // c) anti-replay: o nonce é registado no NFS com criação exclusiva ("wx").
  //    Se já existir (em QUALQUER nó de API), o pedido é uma repetição.
  if (!/^[A-Za-z0-9_-]{8,64}$/.test(nonce)) return res.status(400).json({ erro: "Nonce com formato inválido" });
  try {
    await fsp.writeFile(path.join(DIR_NONCES, nonce), `${ts} ${req.utilizador.sub}\n`, { flag: "wx" });
  } catch (e) {
    if (e.code === "EEXIST") return res.status(401).json({ erro: "Nonce repetido — ataque de replay bloqueado" });
    throw e;
  }

  req.integridade = { sha256_corpo: hashCorpo, nonce, verificada: true };
  next();
}

module.exports = { autenticar, exigirPapel, verificarAssinatura, sha256 };
