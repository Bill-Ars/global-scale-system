-- ============================================================
-- FRAGMENTO AMÉRICA (nó db-am)
-- ============================================================

CREATE TABLE contas (
    id          VARCHAR(10) PRIMARY KEY,           -- ex.: AM-001
    titular     VARCHAR(100) NOT NULL,
    regiao      VARCHAR(10)  NOT NULL DEFAULT 'AM'
                CHECK (regiao = 'AM'),             -- este nó só aceita contas da América
    moeda       CHAR(3)      NOT NULL DEFAULT 'USD',
    saldo       NUMERIC(14,2) NOT NULL CHECK (saldo >= 0),
    criado_em   TIMESTAMP    NOT NULL DEFAULT NOW()
);

CREATE TABLE movimentos (
    id          SERIAL PRIMARY KEY,
    tx_id       VARCHAR(40)  NOT NULL,
    conta_id    VARCHAR(10)  NOT NULL REFERENCES contas(id),
    tipo        VARCHAR(10)  NOT NULL CHECK (tipo IN ('DEBITO','CREDITO')),
    valor       NUMERIC(14,2) NOT NULL CHECK (valor > 0),
    descricao   VARCHAR(200),                       -- texto que aparece no extracto
    saldo_apos  NUMERIC(14,2),                      -- saldo da conta depois do movimento
    criado_em   TIMESTAMP    NOT NULL DEFAULT NOW()
);
