// Testes directos ao banco legado (corre dentro do api-1: docker exec api-1 node teste-legado.js)
const https = require("https"), fs = require("fs"), crypto = require("crypto");
const CA = fs.readFileSync("/certs/ca.crt"), SEG = process.env.LEGACY_SECRET;
const hmac = (s) => crypto.createHmac("sha256", SEG).update(s).digest("hex");
function post(xml, assinatura) {
  return new Promise((ok) => {
    const r = https.request({ hostname: "legacy-bank", port: 8443, path: "/transferencia", method: "POST", ca: CA,
      headers: { "Content-Type": "application/xml", "Content-Length": Buffer.byteLength(xml), "X-Assinatura": assinatura } },
      (res) => { let d = ""; res.on("data", (c) => (d += c)); res.on("end", () => ok({ http: res.statusCode, xml: d })); });
    r.end(xml);
  });
}
const curto = (x) => x.replace(/<\?xml[^>]*\?>/, "").slice(0, 150);
(async () => {
  const ref = "teste-" + Date.now();
  const xml = `<?xml version="1.0"?><PedidoTransferencia><Referencia>${ref}</Referencia><Ordenante>TESTE</Ordenante><ContaDestino>PB-003</ContaDestino><Valor moeda="USD">10.00</Valor></PedidoTransferencia>`;

  console.log("\n[a] IDEMPOTENCIA: o mesmo pedido (mesma referencia) enviado 2 vezes");
  const r1 = await post(xml, hmac(xml)), r2 = await post(xml, hmac(xml));
  console.log("    1.o envio:", r1.http, curto(r1.xml));
  console.log("    2.o envio:", r2.http, "-> resposta identica?", r1.xml === r2.xml, "(o saldo so foi creditado UMA vez)");

  console.log("\n[b] ADULTERACAO: assinado com 10.00, enviado com 9999.00");
  const adult = xml.replace("10.00", "9999.00").replace(ref, ref + "x");
  const r3 = await post(adult, hmac(xml));
  console.log("   ", r3.http, curto(r3.xml));

  console.log("\n[c] ATAQUE XXE (XML External Entity) a tentar ler /etc/passwd do servidor");
  const xxe = `<?xml version="1.0"?><!DOCTYPE x [<!ENTITY e SYSTEM "file:///etc/passwd">]><PedidoTransferencia><Referencia>&e;</Referencia></PedidoTransferencia>`;
  const r4 = await post(xxe, hmac(xxe));
  console.log("   ", r4.http, curto(r4.xml));
})();
