-- Fast lookup of routers whose serial was typed into an activation by hand.
-- Prisma cannot describe an index on an expression, so it exists only here. The
-- expression must stay identical to findLogByTypedSerial in
-- src/modules/stock/stock-replacement-client.ts.
CREATE INDEX "coa_evidence_clients_router_serial_idx"
ON "coa_evidence_clients" (
  UPPER(REGEXP_REPLACE("data"->>'routerSerial', '\s', '', 'g'))
);
