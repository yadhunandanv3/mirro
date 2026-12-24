-- 0001_init.sql
-- Initial Mirro schema (architecture section 6 plus the approved review corrections).
-- Repeatable: every statement uses CREATE TABLE IF NOT EXISTS. Nothing here drops or alters data.
-- Engine InnoDB, character set utf8mb4. Ids are UUID strings (CHAR(36)).

CREATE TABLE IF NOT EXISTS users (
  id            CHAR(36)     NOT NULL,
  email         VARCHAR(255) NOT NULL,
  display_name  VARCHAR(80)  NOT NULL,
  password_hash VARCHAR(100) NULL,
  kind          ENUM('user','eval','system') NOT NULL DEFAULT 'user',
  color         CHAR(7)      NOT NULL DEFAULT '#4F46E5',
  created_at    DATETIME(3)  NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  PRIMARY KEY (id),
  UNIQUE KEY uq_users_email (email)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- Browser sessions: opaque refresh token (stored only as a SHA-256 hash), rotated on use.
CREATE TABLE IF NOT EXISTS auth_sessions (
  id           CHAR(36)    NOT NULL,
  user_id      CHAR(36)    NOT NULL,
  token_hash   CHAR(64)    NOT NULL,
  user_agent   VARCHAR(255) NULL,
  created_at   DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  last_used_at DATETIME(3) NULL,
  expires_at   DATETIME(3) NOT NULL,
  revoked_at   DATETIME(3) NULL,
  PRIMARY KEY (id),
  UNIQUE KEY uq_auth_sessions_token (token_hash),
  KEY idx_auth_sessions_user (user_id),
  CONSTRAINT fk_auth_sessions_user FOREIGN KEY (user_id) REFERENCES users (id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS workspaces (
  id         CHAR(36)     NOT NULL,
  name       VARCHAR(120) NOT NULL,
  owner_id   CHAR(36)     NOT NULL,
  created_at DATETIME(3)  NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  PRIMARY KEY (id),
  KEY idx_workspaces_owner (owner_id),
  CONSTRAINT fk_workspaces_owner FOREIGN KEY (owner_id) REFERENCES users (id) ON DELETE RESTRICT
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS workspace_members (
  workspace_id CHAR(36)    NOT NULL,
  user_id      CHAR(36)    NOT NULL,
  role         ENUM('owner','editor','commenter','viewer') NOT NULL,
  created_at   DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  PRIMARY KEY (workspace_id, user_id),
  KEY idx_workspace_members_user (user_id),
  CONSTRAINT fk_wm_workspace FOREIGN KEY (workspace_id) REFERENCES workspaces (id) ON DELETE CASCADE,
  CONSTRAINT fk_wm_user FOREIGN KEY (user_id) REFERENCES users (id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS boards (
  id           CHAR(36)     NOT NULL,
  workspace_id CHAR(36)     NOT NULL,
  title        VARCHAR(160) NOT NULL,
  created_by   CHAR(36)     NOT NULL,
  is_eval      TINYINT(1)   NOT NULL DEFAULT 0,
  deleted_at   DATETIME(3)  NULL,
  created_at   DATETIME(3)  NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at   DATETIME(3)  NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  PRIMARY KEY (id),
  KEY idx_boards_workspace (workspace_id),
  CONSTRAINT fk_boards_workspace FOREIGN KEY (workspace_id) REFERENCES workspaces (id) ON DELETE CASCADE,
  CONSTRAINT fk_boards_creator FOREIGN KEY (created_by) REFERENCES users (id) ON DELETE RESTRICT
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS board_members (
  board_id   CHAR(36)    NOT NULL,
  user_id    CHAR(36)    NOT NULL,
  role       ENUM('owner','editor','commenter','viewer') NOT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  PRIMARY KEY (board_id, user_id),
  KEY idx_board_members_user (user_id),
  CONSTRAINT fk_bm_board FOREIGN KEY (board_id) REFERENCES boards (id) ON DELETE CASCADE,
  CONSTRAINT fk_bm_user FOREIGN KEY (user_id) REFERENCES users (id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS share_links (
  id         CHAR(36)    NOT NULL,
  board_id   CHAR(36)    NOT NULL,
  token_hash CHAR(64)    NOT NULL,
  role       ENUM('editor','commenter','viewer') NOT NULL,
  created_by CHAR(36)    NOT NULL,
  expires_at DATETIME(3) NULL,
  revoked_at DATETIME(3) NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  PRIMARY KEY (id),
  UNIQUE KEY uq_share_links_token (token_hash),
  KEY idx_share_links_board (board_id),
  CONSTRAINT fk_sl_board FOREIGN KEY (board_id) REFERENCES boards (id) ON DELETE CASCADE,
  CONSTRAINT fk_sl_creator FOREIGN KEY (created_by) REFERENCES users (id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- Ordered per-board Yjs update log. `seq` is assigned only by the realtime service; the primary key
-- doubles as a fence: a second writer for the same board gets a duplicate-key error.
CREATE TABLE IF NOT EXISTS board_updates (
  board_id      CHAR(36)        NOT NULL,
  seq           BIGINT UNSIGNED NOT NULL,
  update_data   LONGBLOB        NOT NULL,
  kind          ENUM('client','rest','ai','ai_undo','ai_redo','restore') NOT NULL DEFAULT 'client',
  actor_user_id CHAR(36)        NULL,
  ref_id        CHAR(36)        NULL,
  created_at    DATETIME(3)     NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  PRIMARY KEY (board_id, seq),
  CONSTRAINT fk_bu_board FOREIGN KEY (board_id) REFERENCES boards (id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- A snapshot is the document state that results from replaying exactly the committed updates up to `up_to_seq`.
CREATE TABLE IF NOT EXISTS board_snapshots (
  id         BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  board_id   CHAR(36)        NOT NULL,
  up_to_seq  BIGINT UNSIGNED NOT NULL,
  state      LONGBLOB        NOT NULL,
  byte_size  INT UNSIGNED    NOT NULL,
  created_at DATETIME(3)     NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  PRIMARY KEY (id),
  UNIQUE KEY uq_snapshots_board_seq (board_id, up_to_seq),
  CONSTRAINT fk_bs_board FOREIGN KEY (board_id) REFERENCES boards (id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS board_versions (
  id         CHAR(36)        NOT NULL,
  board_id   CHAR(36)        NOT NULL,
  label      VARCHAR(120)    NOT NULL,
  kind       ENUM('auto','manual','pre_restore') NOT NULL,
  base_seq   BIGINT UNSIGNED NOT NULL,
  state      LONGBLOB        NOT NULL,
  created_by CHAR(36)        NULL,
  created_at DATETIME(3)     NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  PRIMARY KEY (id),
  KEY idx_versions_board_created (board_id, created_at),
  CONSTRAINT fk_bv_board FOREIGN KEY (board_id) REFERENCES boards (id) ON DELETE CASCADE,
  CONSTRAINT fk_bv_creator FOREIGN KEY (created_by) REFERENCES users (id) ON DELETE SET NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS comments (
  id          CHAR(36)    NOT NULL,
  board_id    CHAR(36)    NOT NULL,
  parent_id   CHAR(36)    NULL,
  author_id   CHAR(36)    NOT NULL,
  object_id   CHAR(36)    NULL,
  x           DOUBLE      NULL,
  y           DOUBLE      NULL,
  body        TEXT        NOT NULL,
  resolved_at DATETIME(3) NULL,
  resolved_by CHAR(36)    NULL,
  edited_at   DATETIME(3) NULL,
  deleted_at  DATETIME(3) NULL,
  created_at  DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  PRIMARY KEY (id),
  KEY idx_comments_board_created (board_id, created_at),
  KEY idx_comments_parent (parent_id),
  KEY idx_comments_object (object_id),
  CONSTRAINT fk_comments_board FOREIGN KEY (board_id) REFERENCES boards (id) ON DELETE CASCADE,
  CONSTRAINT fk_comments_parent FOREIGN KEY (parent_id) REFERENCES comments (id) ON DELETE CASCADE,
  CONSTRAINT fk_comments_author FOREIGN KEY (author_id) REFERENCES users (id) ON DELETE RESTRICT,
  CONSTRAINT fk_comments_resolver FOREIGN KEY (resolved_by) REFERENCES users (id) ON DELETE SET NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- One active job per board is enforced by UNIQUE(active_board_id): set on creation, cleared in a terminal state.
CREATE TABLE IF NOT EXISTS ai_jobs (
  id               CHAR(36)    NOT NULL,
  board_id         CHAR(36)    NOT NULL,
  requested_by     CHAR(36)    NOT NULL,
  type             ENUM('cluster','diagram','summary','critique') NOT NULL,
  params           JSON        NOT NULL,
  status           ENUM('queued','running','applying','succeeded','failed','canceled') NOT NULL DEFAULT 'queued',
  stage            VARCHAR(60) NOT NULL DEFAULT 'queued',
  progress         TINYINT UNSIGNED NOT NULL DEFAULT 0,
  attempts         TINYINT UNSIGNED NOT NULL DEFAULT 0,
  max_attempts     TINYINT UNSIGNED NOT NULL DEFAULT 3,
  next_run_at      DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  locked_by        VARCHAR(60) NULL,
  lease_expires_at DATETIME(3) NULL,
  result           JSON        NULL,
  error_code       VARCHAR(40) NULL,
  error_message    VARCHAR(500) NULL,
  active_board_id  CHAR(36)    NULL,
  created_at       DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  started_at       DATETIME(3) NULL,
  finished_at      DATETIME(3) NULL,
  PRIMARY KEY (id),
  UNIQUE KEY uq_ai_jobs_active_board (active_board_id),
  KEY idx_ai_jobs_queue (status, next_run_at),
  KEY idx_ai_jobs_board_created (board_id, created_at),
  CONSTRAINT fk_ai_jobs_board FOREIGN KEY (board_id) REFERENCES boards (id) ON DELETE CASCADE,
  CONSTRAINT fk_ai_jobs_user FOREIGN KEY (requested_by) REFERENCES users (id) ON DELETE RESTRICT
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- Trusted AI undo metadata. UNIQUE(job_id) is the idempotency marker. `created_state` tracks, per created object,
-- whether it is present, removed by an AI undo, kept because a human edited it, or deleted independently by a human
-- (so a redo never recreates objects that people deleted themselves).
CREATE TABLE IF NOT EXISTS ai_operations (
  id             CHAR(36)        NOT NULL,
  job_id         CHAR(36)        NOT NULL,
  board_id       CHAR(36)        NOT NULL,
  update_seq     BIGINT UNSIGNED NOT NULL,
  state          ENUM('applied','undone') NOT NULL DEFAULT 'applied',
  forward_ops    JSON            NOT NULL,
  inverse_ops    JSON            NOT NULL,
  created_hashes JSON            NOT NULL,
  created_state  JSON            NOT NULL,
  skipped        JSON            NOT NULL,
  cas_version    INT UNSIGNED    NOT NULL DEFAULT 1,
  applied_by     CHAR(36)        NOT NULL,
  created_at     DATETIME(3)     NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at     DATETIME(3)     NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  PRIMARY KEY (id),
  UNIQUE KEY uq_ai_operations_job (job_id),
  KEY idx_ai_operations_board (board_id),
  CONSTRAINT fk_ai_ops_job FOREIGN KEY (job_id) REFERENCES ai_jobs (id) ON DELETE CASCADE,
  CONSTRAINT fk_ai_ops_board FOREIGN KEY (board_id) REFERENCES boards (id) ON DELETE CASCADE,
  CONSTRAINT fk_ai_ops_user FOREIGN KEY (applied_by) REFERENCES users (id) ON DELETE RESTRICT
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS notifications (
  id         CHAR(36)    NOT NULL,
  user_id    CHAR(36)    NOT NULL,
  type       ENUM('mention','reply','ai_done','ai_failed') NOT NULL,
  board_id   CHAR(36)    NOT NULL,
  comment_id CHAR(36)    NULL,
  ai_job_id  CHAR(36)    NULL,
  actor_id   CHAR(36)    NULL,
  read_at    DATETIME(3) NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  PRIMARY KEY (id),
  UNIQUE KEY uq_notifications_dedupe (user_id, type, comment_id),
  KEY idx_notifications_user (user_id, read_at, created_at),
  CONSTRAINT fk_notif_user FOREIGN KEY (user_id) REFERENCES users (id) ON DELETE CASCADE,
  CONSTRAINT fk_notif_board FOREIGN KEY (board_id) REFERENCES boards (id) ON DELETE CASCADE,
  CONSTRAINT fk_notif_comment FOREIGN KEY (comment_id) REFERENCES comments (id) ON DELETE CASCADE,
  CONSTRAINT fk_notif_job FOREIGN KEY (ai_job_id) REFERENCES ai_jobs (id) ON DELETE SET NULL,
  CONSTRAINT fk_notif_actor FOREIGN KEY (actor_id) REFERENCES users (id) ON DELETE SET NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
