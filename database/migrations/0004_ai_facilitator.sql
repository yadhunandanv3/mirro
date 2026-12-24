-- Phase 6: AI facilitator support.
-- ai_jobs: a hash of the normalised request (an identical active request returns the existing job instead of a new one),
--          a cancel flag the worker and the realtime apply step both honour, and the id of the worker that holds the lease.
-- ai_usage_log: every Gemini generation request is RESERVED here before it is sent, so the per-minute and daily free-tier
--          limits survive worker restarts and count retries and failures. One row = one request.
-- ai_operations: an operation_version so the stored forward and inverse operation format can evolve.

ALTER TABLE ai_jobs
  ADD COLUMN request_hash CHAR(64) NULL AFTER params,
  ADD COLUMN cancel_requested TINYINT(1) NOT NULL DEFAULT 0 AFTER progress;

ALTER TABLE ai_operations
  ADD COLUMN operation_version SMALLINT UNSIGNED NOT NULL DEFAULT 1 AFTER cas_version;

CREATE TABLE IF NOT EXISTS ai_usage_log (
  id            BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  called_at     DATETIME(3)     NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  day_utc       DATE            NOT NULL,
  job_id        CHAR(36)        NULL,
  model         VARCHAR(80)     NOT NULL,
  outcome       ENUM('reserved','ok','rate_limited','server_error','client_error','invalid_output','timeout','network') NOT NULL DEFAULT 'reserved',
  http_status   SMALLINT UNSIGNED NULL,
  prompt_tokens INT UNSIGNED    NULL,
  output_tokens INT UNSIGNED    NULL,
  latency_ms    INT UNSIGNED    NULL,
  PRIMARY KEY (id),
  KEY idx_ai_usage_called (called_at),
  KEY idx_ai_usage_day (day_utc)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
