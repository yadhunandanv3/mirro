-- Phase 7: version metadata, so the history panel can list versions without reading their (large) state blobs.
ALTER TABLE board_versions
  ADD COLUMN object_count INT UNSIGNED NULL AFTER base_seq,
  ADD COLUMN byte_size INT UNSIGNED NULL AFTER object_count;
