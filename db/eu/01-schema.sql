-- ============================================================
-- FRAGMENTO EUROPA (nó db-eu)
-- Executado automaticamente na 1.ª vez que o contentor arranca
-- ============================================================

CREATE TABLE contas (
    id          VARCHAR(10) PRIMARY KEY,           -- ex.: EU-001
    titular     VARCHAR(100) NOT NULL,
    regiao      VARCHAR(10)  NOT NULL DEFAULT 'EU'
                CHECK (regiao = 'EU'),             -- este nó só aceita contas da Europa
    moeda       CHAR(3)      NOT NULL DEFAULT 'EUR',
    saldo       NUMERIC(14,2) NOT NULL
                CHECK (saldo >= 0),                -- regra de negócio: saldo nunca negativo
    criado_em   TIMESTAMP    NOT NULL DEFAULT NOW()
);

-- Histórico local dos movimentos deste fragmento
CREATE TABLE movimentos (
    id          SERIAL PRIMARY KEY,
    tx_id       VARCHAR(40)  NOT NULL,             -- id global da transacção distribuída
    conta_id    VARCHAR(10)  NOT NULL REFERENCES contas(id),
    tipo        VARCHAR(10)  NOT NULL CHECK (tipo IN ('DEBITO','CREDITO')),
    valor       NUMERIC(14,2) NOT NULL CHECK (valor > 0),
    descricao   VARCHAR(200),                       -- texto que aparece no extracto
    saldo_apos  NUMERIC(14,2),                      -- saldo da conta depois do movimento
    criado_em   TIMESTAMP    NOT NULL DEFAULT NOW()
);
