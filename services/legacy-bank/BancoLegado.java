// ============================================================
// BANCO PARCEIRO — "Mainframe" legado em JAVA
// Tecnologia DIFERENTE do sistema principal (Node.js) e formato XML.
// Só usa a biblioteca padrão do Java 21 (sem Maven, sem Spring):
//   com.sun.net.httpserver  -> servidor HTTPS
//   javax.xml.parsers (DOM) -> leitura do XML recebido
//   javax.crypto.Mac        -> verificação HMAC-SHA256 das mensagens
// ============================================================
import com.sun.net.httpserver.*;
import javax.crypto.Mac;
import javax.crypto.spec.SecretKeySpec;
import javax.net.ssl.*;
import javax.xml.parsers.DocumentBuilder;
import javax.xml.parsers.DocumentBuilderFactory;
import org.w3c.dom.Document;
import java.io.*;
import java.math.BigDecimal;
import java.math.RoundingMode;
import java.net.InetSocketAddress;
import java.nio.charset.StandardCharsets;
import java.security.KeyStore;
import java.security.MessageDigest;
import java.time.Instant;
import java.util.*;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.Executors;
import java.util.concurrent.atomic.AtomicLong;

public class BancoLegado {

    // ---- "Base de dados" do banco parceiro (em memória, acesso concorrente seguro) ----
    record Conta(String id, String titular, String moeda, BigDecimal saldo) {}
    static final Map<String, Conta> CONTAS = new ConcurrentHashMap<>();
    // Idempotência: a mesma referência nunca é executada duas vezes
    static final Map<String, String> PROCESSADAS = new ConcurrentHashMap<>();
    static final AtomicLong SEQ = new AtomicLong(1000);
    static final BigDecimal LIMITE = new BigDecimal("3000.00");   // limite por operação (regra do parceiro)
    static String SEGREDO;

    public static void main(String[] args) throws Exception {
        SEGREDO = Objects.requireNonNull(System.getenv("LEGACY_SECRET"), "LEGACY_SECRET em falta");
        CONTAS.put("PB-001", new Conta("PB-001", "Thabo Nkosi (Joanesburgo)", "USD", new BigDecimal("10000.00")));
        CONTAS.put("PB-002", new Conta("PB-002", "Fatima Ali (Nairobi)",      "USD", new BigDecimal("5000.00")));
        CONTAS.put("PB-003", new Conta("PB-003", "Kwame Mensah (Acra)",       "USD", new BigDecimal("750.00")));

        // ---- TLS: certificado do nó (PKCS12) emitido pela CA do projecto ----
        char[] pass = System.getenv().getOrDefault("KEYSTORE_PASS", "gsc-legado").toCharArray();
        KeyStore ks = KeyStore.getInstance("PKCS12");
        try (InputStream in = new FileInputStream("/certs/legacy-bank.p12")) { ks.load(in, pass); }
        KeyManagerFactory kmf = KeyManagerFactory.getInstance("SunX509");
        kmf.init(ks, pass);
        SSLContext tls = SSLContext.getInstance("TLS");
        tls.init(kmf.getKeyManagers(), null, null);

        HttpsServer srv = HttpsServer.create(new InetSocketAddress(8443), 0);
        srv.setHttpsConfigurator(new HttpsConfigurator(tls));
        srv.createContext("/transferencia", BancoLegado::transferencia);
        srv.createContext("/contas", BancoLegado::contas);
        srv.createContext("/info", t -> responder(t, 200, xml("Info",
                "<Sistema>Mainframe Legado - Banco Parceiro</Sistema><Tecnologia>Java " + Runtime.version().feature()
                + " (com.sun.net.httpserver + DOM)</Tecnologia><Formato>XML</Formato>")));
        srv.setExecutor(Executors.newFixedThreadPool(8));   // 8 threads: pedidos concorrentes
        srv.start();
        log("Banco legado (Java " + Runtime.version() + ") HTTPS na porta 8443");
    }

    // ------------------------------------------------------------
    // POST /transferencia  (XML)
    // <PedidoTransferencia>
    //   <Referencia>tx_...</Referencia> <ContaDestino>PB-001</ContaDestino>
    //   <Valor moeda="USD">100.00</Valor> <Ordenante>AF-001</Ordenante>
    // </PedidoTransferencia>
    // ------------------------------------------------------------
    static void transferencia(HttpExchange t) throws IOException {
        if (!"POST".equals(t.getRequestMethod())) { responder(t, 405, erro("Use POST")); return; }
        byte[] corpo = t.getRequestBody().readAllBytes();

        // 1) INTEGRIDADE: HMAC-SHA256 do corpo XML com o segredo partilhado
        String recebida = t.getRequestHeaders().getFirst("X-Assinatura");
        if (recebida == null || !MessageDigest.isEqual(hmac(corpo).getBytes(), recebida.getBytes())) {
            log("REJEITADO: assinatura HMAC inválida");
            responder(t, 401, erro("Assinatura HMAC inválida - mensagem adulterada"));
            return;
        }
        try {
            // 2) LEITURA DO XML (com protecção contra ataques XXE)
            Document doc = lerXml(corpo);
            String ref     = texto(doc, "Referencia");
            String destino = texto(doc, "ContaDestino");
            String ordem   = texto(doc, "Ordenante");
            BigDecimal valor = new BigDecimal(texto(doc, "Valor")).setScale(2, RoundingMode.HALF_UP);
            boolean simular = "true".equalsIgnoreCase(textoOpc(doc, "SimularFalha"));

            // 3) IDEMPOTÊNCIA: se esta referência já foi processada, devolve a MESMA resposta
            String anterior = PROCESSADAS.get(ref);
            if (anterior != null) { log("Repetição de " + ref + " -> resposta anterior (idempotente)"); responder(t, 200, anterior); return; }

            String resposta;
            int codigo;
            synchronized (BancoLegado.class) {                 // secção crítica: actualização do saldo
                Conta c = CONTAS.get(destino);
                if (simular)                         { codigo = 503; resposta = rejeitada(ref, "SISTEMA_INDISPONIVEL", "Falha simulada do mainframe"); }
                else if (c == null)                  { codigo = 422; resposta = rejeitada(ref, "CONTA_INEXISTENTE", "Conta " + destino + " não existe no banco parceiro"); }
                else if (valor.signum() <= 0)        { codigo = 422; resposta = rejeitada(ref, "VALOR_INVALIDO", "Valor tem de ser positivo"); }
                else if (valor.compareTo(LIMITE) > 0){ codigo = 422; resposta = rejeitada(ref, "LIMITE_EXCEDIDO", "Limite por operação: " + LIMITE + " USD"); }
                else {
                    Conta nova = new Conta(c.id(), c.titular(), c.moeda(), c.saldo().add(valor));
                    CONTAS.put(destino, nova);
                    codigo = 200;
                    resposta = xml("RespostaTransferencia",
                            "<Referencia>" + esc(ref) + "</Referencia>"
                          + "<ReferenciaParceiro>PB-" + SEQ.incrementAndGet() + "</ReferenciaParceiro>"
                          + "<Estado>EXECUTADA</Estado>"
                          + "<ContaDestino>" + esc(destino) + "</ContaDestino>"
                          + "<Titular>" + esc(nova.titular()) + "</Titular>"
                          + "<Valor moeda=\"USD\">" + valor + "</Valor>"
                          + "<SaldoNovo moeda=\"USD\">" + nova.saldo() + "</SaldoNovo>"
                          + "<Ordenante>" + esc(ordem) + "</Ordenante>"
                          + "<DataHora>" + Instant.now() + "</DataHora>");
                }
                if (codigo == 200 || codigo == 422) PROCESSADAS.put(ref, resposta); // falhas temporárias (503) podem ser repetidas
            }
            log(ref + " " + destino + " " + valor + " USD -> HTTP " + codigo);
            responder(t, codigo, resposta);
        } catch (Exception e) {
            responder(t, 400, erro("XML inválido: " + e.getMessage()));
        }
    }

    // GET /contas -> lista em XML
    static void contas(HttpExchange t) throws IOException {
        StringBuilder sb = new StringBuilder();
        CONTAS.values().stream().sorted(Comparator.comparing(Conta::id)).forEach(c ->
            sb.append("<Conta><Id>").append(c.id()).append("</Id><Titular>").append(esc(c.titular()))
              .append("</Titular><Moeda>").append(c.moeda()).append("</Moeda><Saldo>").append(c.saldo()).append("</Saldo></Conta>"));
        responder(t, 200, xml("ListaContas", sb.toString()));
    }

    // ---------------- utilitários ----------------
    static Document lerXml(byte[] dados) throws Exception {
        DocumentBuilderFactory f = DocumentBuilderFactory.newInstance();
        f.setFeature("http://apache.org/xml/features/disallow-doctype-decl", true); // bloqueia XXE
        f.setXIncludeAware(false);
        f.setExpandEntityReferences(false);
        DocumentBuilder b = f.newDocumentBuilder();
        return b.parse(new ByteArrayInputStream(dados));
    }
    static String texto(Document d, String tag) {
        String v = textoOpc(d, tag);
        if (v == null || v.isBlank()) throw new IllegalArgumentException("campo <" + tag + "> em falta");
        return v.trim();
    }
    static String textoOpc(Document d, String tag) {
        var n = d.getElementsByTagName(tag);
        return n.getLength() == 0 ? null : n.item(0).getTextContent();
    }
    static String xml(String raiz, String conteudo) {
        return "<?xml version=\"1.0\" encoding=\"UTF-8\"?><" + raiz + " sistema=\"banco-parceiro-legado\">" + conteudo + "</" + raiz + ">";
    }
    static String rejeitada(String ref, String codigo, String msg) {
        return xml("RespostaTransferencia", "<Referencia>" + esc(ref) + "</Referencia><Estado>REJEITADA</Estado><Codigo>"
                + codigo + "</Codigo><Mensagem>" + esc(msg) + "</Mensagem>");
    }
    static String erro(String msg) { return xml("Erro", "<Mensagem>" + esc(msg) + "</Mensagem>"); }
    static String esc(String s) { return s == null ? "" : s.replace("&", "&amp;").replace("<", "&lt;").replace(">", "&gt;").replace("\"", "&quot;"); }
    static String hmac(byte[] dados) {
        try {
            Mac m = Mac.getInstance("HmacSHA256");
            m.init(new SecretKeySpec(SEGREDO.getBytes(StandardCharsets.UTF_8), "HmacSHA256"));
            return HexFormat.of().formatHex(m.doFinal(dados));
        } catch (Exception e) { throw new RuntimeException(e); }
    }
    static void responder(HttpExchange t, int codigo, String xml) throws IOException {
        byte[] b = xml.getBytes(StandardCharsets.UTF_8);
        t.getResponseHeaders().set("Content-Type", "application/xml; charset=utf-8");
        t.getResponseHeaders().set("X-Assinatura", hmac(b));     // a resposta também vai assinada
        t.sendResponseHeaders(codigo, b.length);
        try (OutputStream os = t.getResponseBody()) { os.write(b); }
    }
    static void log(String s) { System.out.println("[legacy-bank] " + s); }
}
