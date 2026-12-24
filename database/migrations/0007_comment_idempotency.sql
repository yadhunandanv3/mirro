-- Phase 8: two additive constraints, no data change.
--  comments.request_key  a client-generated id of one composer submission. UNIQUE(author_id, request_key) makes a retried or
--                        double-clicked submission return the comment that already exists instead of creating a second one.
--  notifications         AI notifications have no comment_id (NULL is never equal in a UNIQUE key), so the existing dedupe key
--                        does not cover them. UNIQUE(user_id, type, ai_job_id) does: one ai_done or ai_failed per user and job,
--                        however often the job is finalised, retried or recovered.
ALTER TABLE comments
  ADD COLUMN request_key CHAR(36) NULL AFTER object_id,
  ADD UNIQUE KEY uq_comments_request (author_id, request_key);

ALTER TABLE notifications
  ADD UNIQUE KEY uq_notifications_ai (user_id, type, ai_job_id);
