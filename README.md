# Global-Scale-System

Plataforma financeira internacional **distribuída e resiliente** — exame prático de Sistemas Distribuídos e Paralelos (ISUTC · LECC).

Um banco com três regiões (Europa, América, África), cada uma com a sua base de dados e uma réplica, duas instâncias da API, um serviço de autenticação, um sistema de ficheiros distribuído e um banco parceiro legado em Java. Tudo corre em contentores Docker numa rede própria, com TLS 1.3 em todas as ligações.

---

## O sistema em imagens

| Internet Banking (clientes) | A conta do cliente |
|---|---|
| ![Login do Internet Banking](capturas/tela-do-cliente.png) | ![Conta do cliente com transferências 2PC entre regiões](capturas/interface-conta-cliente.png) |
| **Portal de Funcionários** | **Tesouraria: valor total do banco** |
| ![Login do Portal de Funcionários](capturas/interface-do-operador.png) | ![Tesouraria com o total agregado dos três fragmentos](capturas/tesouraria.png) |

**Consola de infraestrutura** — estado dos nós em tempo real e simulação de falhas por datacenter:

![Consola de infraestrutura](capturas/consola-infraestrutura-01.png)

**Falha do datacenter de Lisboa** — `db-eu` e `db-af-rep` em baixo; a Europa passa a ser servida pela réplica em Nova Iorque e a África continua em Maputo:

![Simulação da falha do datacenter de Lisboa](capturas/simulacao-falha-lisboa.png)

---

## Arquitectura

```mermaid
flowchart TB
  subgraph Clientes
    C1[Internet Banking<br/>https://localhost:8443]
    C2[Portal de Funcionários<br/>https://localhost:9443 · só neste PC]
    C3[Telemóvel na mesma rede<br/>https://IP-do-PC:8443]
  end

  GW[gateway · Nginx<br/>172.28.0.10<br/>TLS 1.3 · balanceamento · failover]

  subgraph Aplicação
    A1[api-1 · Node.js + Express<br/>172.28.0.11<br/>coordenador 2PC / Saga]
    A2[api-2 · Node.js + Express<br/>172.28.0.12<br/>coordenador 2PC / Saga]
    AU[auth · emissor JWT RS256<br/>172.28.0.20]
  end

  subgraph Dados["Base de dados distribuída · 3 fragmentos × 2 nós"]
    EU[(db-eu · EUR<br/>.31)] -. streaming WAL .-> EUR[(db-eu-rep<br/>.34)]
    AM[(db-am · USD<br/>.32)] -. streaming WAL .-> AMR[(db-am-rep<br/>.35)]
    AF[(db-af · MZN<br/>.33)] -. streaming WAL .-> AFR[(db-af-rep<br/>.36)]
  end

  NFS[nfs-server · NFSv4<br/>172.28.0.50<br/>auditoria · log 2PC · fila · nonces · estado do failover]
  LEG[legacy-bank · Java 21<br/>172.28.0.40<br/>XML + HMAC]

  C1 & C2 & C3 --> GW
  GW --> A1 & A2
  GW --> AU
  A1 & A2 --> EU & AM & AF
  A1 & A2 -. failover .-> EUR & AMR & AFR
  A1 & A2 --> NFS
  A1 & A2 --> LEG
  A1 & A2 -. chave pública JWT .-> AU
```

| Nó | IP | Função |
|---|---|---|
| `gateway` | 172.28.0.10 | Nginx: HTTPS (8443 clientes, 9443 funcionários), balanceamento e failover entre as APIs, consola web |
| `api-1`, `api-2` | .11, .12 | API REST (Express), coordenador 2PC e Saga, fila de operações, failover das BD |
| `auth` | .20 | Login, emissão de JWT RS256 (só ele tem a chave privada), utilizadores e funcionários |
| `db-eu`, `db-am`, `db-af` | .31, .32, .33 | PostgreSQL 16 — fragmentos Europa (EUR), América (USD), África (MZN) |
| `db-eu-rep`, `db-am-rep`, `db-af-rep` | .34, .35, .36 | Réplicas em *hot standby* (streaming replication), alojadas noutro datacenter: cópia da Europa em Nova Iorque, da América em Maputo, da África em Lisboa |
| `legacy-bank` | .40 | Banco parceiro em Java 21 (HTTPS + XML + HMAC), integrado por Saga |
| `nfs-server` | .50 | NFSv4 partilhado pelas APIs: auditoria, log 2PC, fila durável, nonces, cache, estado do failover |

## Conceitos aplicados

| Conceito | Onde |
|---|---|
| **Fragmentação (sharding)** | A conta `EU-001` vive só no `db-eu`; o prefixo do id é a chave do fragmento (`services/api/db.js`) |
| **Replicação geográfica em anel** | Cada região guarda a cópia de outra: Lisboa (db-eu + cópia da África), Nova Iorque (db-am + cópia da Europa), Maputo (db-af + cópia da América). A queda de um datacenter inteiro é absorvida pelos outros dois (`scripts/demo-falha-datacenter.ps1`) |
| **Replicação + failover** | Streaming replication do PostgreSQL; a API confirma a queda (3 tentativas) e promove a réplica com `pg_promote()`; o nó antigo fica **vedado** (evita *split brain*) e volta como réplica (`scripts/repor-replica.ps1`) |
| **Transacções distribuídas (2PC)** | `PREPARE TRANSACTION` / `COMMIT PREPARED` entre fragmentos, log do coordenador no NFS, recuperação automática a cada 10 s e *presumed abort* aos 40 s (`services/api/coordenador.js`) |
| **Saga com compensação** | Transferência para o banco parceiro e abertura de conta (BD + auth) |
| **Fila durável (store-and-forward)** | Se uma região cair inteira, as operações são aceites (HTTP 202) e executadas quando volta; idempotentes; *rename* atómico como lock |
| **CAP** | Disponibilidade + tolerância a partições, com consistência eventual no pior caso |
| **Web services e interoperabilidade** | REST/JSON (Node.js) ↔ XML/HTTPS (Java), assinatura HMAC nos dois sentidos |
| **Segurança** | CA própria, TLS 1.3 em todas as ligações (incluindo PostgreSQL e replicação), JWT RS256, HMAC-SHA256 com nonce + timestamp (anti-replay), RBAC por papel, portais separados, bloqueio após 5 tentativas |
| **Sistema de ficheiros distribuído** | NFSv4 montado nas duas APIs |

## Requisitos

- Windows 10/11 com **Docker Desktop** (WSL 2)
- PowerShell 5.1 ou superior
- Cerca de 1,5 GB de RAM livre para os 12 contentores

## Instalação

```powershell
git clone https://github.com/Bill-Ars/global-scale-system.git
cd global-scale-system

# 1. Gerar os segredos (.env) e os certificados/chaves (pasta certs) — uma vez
#    (não estão no repositório: chaves privadas nunca vão para o Git)
.\scripts\preparar-ambiente.ps1

# 2. Confiar na CA do projecto (uma vez) — evita avisos no browser
.\scripts\instalar-ca.ps1

# 3. Arrancar tudo (a primeira vez demora alguns minutos)
docker compose up --build -d

# 4. Activar as réplicas e o failover (uma vez)
.\scripts\activar-replicas.ps1

# 5. Verificar
docker exec api-1 node testar-bd.js
```

Se o PowerShell recusar correr os scripts, execute uma vez:
`Set-ExecutionPolicy -Scope CurrentUser RemoteSigned`.

Abrir no browser (Ctrl+F5 na primeira vez):

- **Internet Banking (clientes):** https://localhost:8443
- **Portal de Funcionários:** https://localhost:9443 (só acessível neste PC)

Telemóveis na mesma rede Wi-Fi: `.\scripts\acesso-telemovel.ps1` (como administrador) e abrir `https://IP-do-PC:8443`.

Parar: `docker compose stop`. Retomar: `docker compose up -d`.
Não usar `docker compose down -v` (apaga os dados); para recomeçar do zero use `.\scripts\reiniciar-banco.ps1` (`-Vazio` para sem contas).

## Contas de demonstração

| Utilizador | Palavra-passe | Papel | Portal |
|---|---|---|---|
| `operador` | `op123` | Administrador (todos os papéis, regista funcionários) | 9443 |
| `balcao` | `balcao123` | Balcão: abre contas, depósitos, levantamentos | 9443 |
| `tecnico` | `tecnico123` | Infraestrutura (não vê saldos) | 9443 |
| `auditor` | `auditor123` | Só leitura e auditoria | 9443 |
| `ana` | `ana123` | Cliente, conta EU-001 (EUR) | 8443 |
| `john` | `john123` | Cliente, conta AM-001 (USD) | 8443 |
| `lurdes` | `lurdes123` | Cliente, conta AF-001 (MZN) | 8443 |

## Funcionalidades

- Transferências entre regiões por 2PC, com câmbio automático (MZN, USD, EUR, ZAR, GBP)
- Transferência para o banco parceiro (Saga com estorno automático)
- Depósito ao balcão em 5 moedas, com identificação de terceiros e origem dos fundos a partir de 1000 USD
- Levantamento ao balcão com PIN do cliente (terminal) ou com **código de levantamento** gerado no Internet Banking (uso único, 30 min)
- Pagamento de serviços por região (EDM, FIPAG, Vodacom, Movitel, EDP, Verizon…)
- Extracto por período e comprovativos em PDF com código de verificação SHA-256
- Abertura de contas (Saga BD + auth), registo de funcionários com papel
- Consola de infraestrutura em tempo real (12 nós, papel de cada BD, transacções preparadas, fila)
- Registo de auditoria no NFS (quem fez o quê, incluindo failovers)

## Scripts (pasta `scripts/`)

| Script | Para quê |
|---|---|
| `verificar-tudo.ps1` | Verificação completa sem pausas (failover real incluído); resultado em `capturas\verificacao.txt` |
| `demo-falha-datacenter.ps1 -Datacenter Lisboa\|NovaIorque\|Maputo [-SemPausas]` | Cai um datacenter inteiro (2 nós de BD): todas as regiões continuam a operar |
| `demo-falha-agencia.ps1 [-Regiao EU\|AM\|AF] [-RegiaoInteira]` | Demonstração guiada da falha de uma região, com pausas para mostrar no browser |
| `activar-replicas.ps1` | Cria as réplicas e activa o failover (uma vez) |
| `repor-replica.ps1 -Regiao XX` | Depois de um failover, reconstrói o nó antigo como réplica |
| `teste-bloco0-rede.ps1` … `teste-bloco5-interoperabilidade.ps1` | Testes por bloco do exame, com pausas para capturas |
| `teste-d-falha-db.ps1` | Queda de uma BD a meio do 2PC |
| `teste-regiao-em-baixo.ps1` | Região inteira em baixo: operações em fila |
| `teste-operacoes.ps1` | Moedas, depósitos, levantamentos (PIN e código), pagamentos, PDF |
| `teste-papeis.ps1` | Matriz de permissões por papel |
| `demo-fluxo-completo.ps1` | Fluxo de ponta a ponta com contas novas |
| `diagnostico-login.ps1`, `diagnostico-nfs.ps1` | Diagnóstico |
| `reiniciar-banco.ps1 [-Vazio]` | Recomeçar o banco do zero |
| `preparar-ambiente.ps1` | Primeira instalação: cria o `.env` e gera a CA, os certificados e as chaves JWT |
| `instalar-ca.ps1`, `acesso-telemovel.ps1` | CA no Windows; acesso pelo telemóvel |

Diagnóstico rápido das BD: `docker exec api-1 node testar-bd.js`.

## Estrutura

```
docker-compose.yml        12 serviços, rede gsc-net 172.28.0.0/16
certs/                    CA própria e certificados (gerados por preparar-ambiente.ps1; fora do Git)
db/                       esquema e dados por região, pg_hba.conf, arranque.sh (primário/réplica)
gateway/                  nginx.conf e frontend (html, css, js, ícones Phosphor)
services/api/             server.js, coordenador.js (2PC), db.js (fragmentos + failover),
                          operacoes.js, clientes.js, legado.js, seguranca.js, testar-bd.js
services/auth/            serviço de autenticação (JWT RS256)
services/legacy-bank/     banco parceiro em Java 21
scripts/                  testes, demonstrações e manutenção (PowerShell)
```

## Limitações conhecidas

- Replicação **assíncrona**: num failover podem perder-se as últimas centenas de milissegundos de escrita (RPO quase zero, não zero). Replicação síncrona eliminaria isto, à custa de latência.
- O serviço `auth` é único: se cair, as sessões já abertas continuam válidas (JWT), mas não há logins novos.
- O NFS é um ponto único para a fila, a auditoria e o estado do failover.
- O failover das BD é decidido pela API; num sistema real usar-se-ia um gestor de consenso (Patroni + etcd) para a eleição do primário.

---

Relatório técnico: [`docs/Relatorio_Global-Scale-System.pdf`](docs/Relatorio_Global-Scale-System.pdf)

Bill Arsénio Ndayisaba · ISUTC · LECC · Sistemas Distribuídos e Paralelos · 2026
