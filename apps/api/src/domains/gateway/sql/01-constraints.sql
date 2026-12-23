-- Gateway constraints Prisma cannot express. Idempotent. Owner: NOVA.

CREATE OR REPLACE FUNCTION gateway_reject_cost_version_change() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'route_cost_versions is immutable: % rejected', TG_OP USING ERRCODE = 'restrict_violation';
END;
$$;

DROP TRIGGER IF EXISTS route_cost_versions_immutable ON route_cost_versions;
CREATE TRIGGER route_cost_versions_immutable
  BEFORE UPDATE OR DELETE ON route_cost_versions
  FOR EACH ROW EXECUTE FUNCTION gateway_reject_cost_version_change();

ALTER TABLE route_cost_versions DROP CONSTRAINT IF EXISTS route_cost_versions_non_negative;
ALTER TABLE route_cost_versions ADD CONSTRAINT route_cost_versions_non_negative CHECK (
  input >= 0 AND cached_input >= 0 AND cache_write >= 0 AND output >= 0
  AND COALESCE(per_image, 0) >= 0 AND COALESCE(per_audio_second, 0) >= 0
  AND COALESCE(per_video_second, 0) >= 0 AND COALESCE(per_request, 0) >= 0
);

ALTER TABLE provider_routes DROP CONSTRAINT IF EXISTS provider_routes_limits_positive;
ALTER TABLE provider_routes ADD CONSTRAINT provider_routes_limits_positive CHECK (
  first_content_timeout_ms > 0 AND idle_timeout_ms > 0 AND total_timeout_ms > 0
  AND (max_concurrency IS NULL OR max_concurrency > 0)
);
