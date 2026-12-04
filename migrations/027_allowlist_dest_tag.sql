-- MEMO/tag for chains that require it (INJ native, XRP, etc.)
ALTER TABLE withdraw_route_allowlist
  ADD COLUMN IF NOT EXISTS dest_tag TEXT;

COMMENT ON COLUMN withdraw_route_allowlist.dest_tag IS
  'Optional deposit memo/tag on dest exchange; required for INJ/XRP/etc.';
