-- 0003_board_visits.sql
-- Why: the dashboard needs a "Recent boards" list per user. Nothing in 0001 records which boards a user opened.
CREATE TABLE IF NOT EXISTS board_visits (
  user_id        CHAR(36)    NOT NULL,
  board_id       CHAR(36)    NOT NULL,
  last_opened_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  PRIMARY KEY (user_id, board_id),
  KEY idx_board_visits_user_time (user_id, last_opened_at),
  CONSTRAINT fk_bvisit_user FOREIGN KEY (user_id) REFERENCES users (id) ON DELETE CASCADE,
  CONSTRAINT fk_bvisit_board FOREIGN KEY (board_id) REFERENCES boards (id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
