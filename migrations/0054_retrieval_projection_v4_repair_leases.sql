CREATE TABLE retrieval_projection_v4_repair_leases (
  tenant_id TEXT NOT NULL,
  memory_id TEXT NOT NULL,
  lease_id TEXT NOT NULL,
  lease_expires_at INTEGER NOT NULL,
  PRIMARY KEY (tenant_id, memory_id)
);

-- A lost lease aborts the entire projection batch.
CREATE TABLE retrieval_projection_v4_repair_guards (
  lease_id TEXT PRIMARY KEY,
  ok INTEGER NOT NULL CHECK (ok = 1)
);

CREATE TABLE retrieval_projection_v4_vector_recovery (
  tenant_id TEXT NOT NULL,
  memory_id TEXT NOT NULL,
  operation_id TEXT NOT NULL,
  unit_id TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('restore_current', 'remove_orphans')),
  PRIMARY KEY (tenant_id, memory_id, operation_id, unit_id)
);
