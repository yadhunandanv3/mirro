-- Phase 7: durable restore tracking. A restore replaces objects of the board; clients and AI jobs that were working against the
-- state before it must be able to NOTICE that, even if they missed the informational "restored" WebSocket message.
--   restore_generation  counts the restores of a board (0 = never restored); it is sent to every client in the `ready` message.
--   restored_at         when the latest restore committed; AI jobs created before it are not applied, and AI operations created
--                       before it can no longer be undone or redone (they refer to objects that the restore replaced).
ALTER TABLE boards
  ADD COLUMN restore_generation INT UNSIGNED NOT NULL DEFAULT 0,
  ADD COLUMN restored_at DATETIME(3) NULL;
