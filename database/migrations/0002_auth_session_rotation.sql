-- 0002_auth_session_rotation.sql
-- Why: refresh-token rotation needs reuse detection. Phase 0 stored only the current token hash, so a replayed
-- old token looked identical to an unknown one. We now keep the previous hash and the time of rotation:
--   * previous token presented again within a short grace window  -> concurrent tab, tolerated
--   * previous token presented after the grace window             -> token theft suspected, session revoked
-- A single ALTER statement so it is applied atomically.
ALTER TABLE auth_sessions
  ADD COLUMN prev_token_hash CHAR(64) NULL AFTER token_hash,
  ADD COLUMN rotated_at DATETIME(3) NULL AFTER prev_token_hash,
  ADD KEY idx_auth_sessions_prev_token (prev_token_hash);
