-- Reviewed (7.5): the latest delivery per target, read once per collector run
-- by the recovery pass and per candidate for the repeat window. An index only:
-- no grant, ownership or row change. alert_notifications grows only when an
-- alert is delivered, so the brief SHARE lock is safe beside the live release.
CREATE INDEX "alert_notifications_target_id_idx" ON "app"."alert_notifications" USING btree ("target_id","id");
