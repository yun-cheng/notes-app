-- Daily metadata-only MCP tool & protocol call rollups (never stores arguments, queries, URIs, or note content).
CREATE TABLE mcp_telemetry_daily (
  day TEXT NOT NULL,
  scope TEXT NOT NULL,
  client_name TEXT NOT NULL,
  operation TEXT NOT NULL,
  calls INTEGER NOT NULL DEFAULT 0,
  errors INTEGER NOT NULL DEFAULT 0,
  total_ms INTEGER NOT NULL DEFAULT 0,
  max_ms INTEGER NOT NULL DEFAULT 0,
  last_at INTEGER NOT NULL,
  PRIMARY KEY (day, scope, client_name, operation)
);

CREATE INDEX mcp_telemetry_daily_day ON mcp_telemetry_daily(day);

-- Daily metadata-only server 5xx / uncaught error rollups by parameterized route (never stores request bodies or PII).
CREATE TABLE server_errors_daily (
  day TEXT NOT NULL,
  method TEXT NOT NULL,
  route TEXT NOT NULL,
  status INTEGER NOT NULL,
  error_name TEXT NOT NULL,
  count INTEGER NOT NULL DEFAULT 0,
  last_at INTEGER NOT NULL,
  PRIMARY KEY (day, method, route, status, error_name)
);

CREATE INDEX server_errors_daily_day ON server_errors_daily(day);
