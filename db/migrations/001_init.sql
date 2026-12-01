-- Openhour schema.
--
-- Tenancy: every row belongs to a business. The app always runs as the role
-- openhour_app, which owns nothing, and row-level security limits it to the business
-- named in the transaction's app.business_id setting. No setting, no rows.
--
-- Foreign keys between tenant tables include business_id. Postgres checks foreign keys
-- without applying row-level security, so a plain key would let one business attach a
-- row to another business's staff or service.

CREATE EXTENSION IF NOT EXISTS btree_gist;

CREATE FUNCTION app_business_id() RETURNS uuid
  LANGUAGE sql STABLE
  AS $$ SELECT NULLIF(current_setting('app.business_id', true), '')::uuid $$;

CREATE TABLE businesses (
  id                  uuid PRIMARY KEY,
  slug                text NOT NULL UNIQUE CHECK (slug ~ '^[a-z0-9][a-z0-9-]{2,60}$'),
  name                text NOT NULL CHECK (length(name) BETWEEN 1 AND 80),
  time_zone           text NOT NULL,
  currency            text NOT NULL DEFAULT 'usd' CHECK (currency ~ '^[a-z]{3}$'),
  slot_step_min       int  NOT NULL DEFAULT 15 CHECK (slot_step_min IN (5, 10, 15, 20, 30, 60)),
  min_notice_min      int  NOT NULL DEFAULT 60 CHECK (min_notice_min BETWEEN 0 AND 20160),
  horizon_days        int  NOT NULL DEFAULT 60 CHECK (horizon_days BETWEEN 1 AND 365),
  cancel_notice_hours int  NOT NULL DEFAULT 24 CHECK (cancel_notice_hours BETWEEN 0 AND 336),
  -- Bumped to make the old calendar feed link stop working.
  feed_version        int  NOT NULL DEFAULT 1,
  created_at          timestamptz NOT NULL DEFAULT now(),
  -- Demo workspaces are deleted after this.
  expires_at          timestamptz
);

CREATE TABLE staff (
  id          uuid PRIMARY KEY,
  business_id uuid NOT NULL REFERENCES businesses ON DELETE CASCADE,
  name        text NOT NULL CHECK (length(name) BETWEEN 1 AND 80),
  color       text NOT NULL DEFAULT '#0f766e' CHECK (color ~ '^#[0-9a-f]{6}$'),
  active      boolean NOT NULL DEFAULT true,
  UNIQUE (business_id, id)
);

CREATE TABLE services (
  id            uuid PRIMARY KEY,
  business_id   uuid NOT NULL REFERENCES businesses ON DELETE CASCADE,
  name          text NOT NULL CHECK (length(name) BETWEEN 1 AND 80),
  description   text NOT NULL DEFAULT '' CHECK (length(description) <= 400),
  duration_min  int  NOT NULL CHECK (duration_min BETWEEN 5 AND 480),
  buffer_min    int  NOT NULL DEFAULT 0 CHECK (buffer_min BETWEEN 0 AND 120),
  price_cents   int  NOT NULL CHECK (price_cents BETWEEN 0 AND 1000000),
  deposit_cents int  NOT NULL DEFAULT 0 CHECK (deposit_cents BETWEEN 0 AND price_cents),
  active        boolean NOT NULL DEFAULT true,
  position      int NOT NULL DEFAULT 0,
  UNIQUE (business_id, id)
);

CREATE TABLE staff_services (
  business_id uuid NOT NULL,
  staff_id    uuid NOT NULL,
  service_id  uuid NOT NULL,
  PRIMARY KEY (staff_id, service_id),
  FOREIGN KEY (business_id, staff_id) REFERENCES staff (business_id, id) ON DELETE CASCADE,
  FOREIGN KEY (business_id, service_id) REFERENCES services (business_id, id) ON DELETE CASCADE
);

-- Opening hours in the business's own time zone, as minutes after midnight.
CREATE TABLE weekly_hours (
  id          uuid PRIMARY KEY,
  business_id uuid NOT NULL,
  staff_id    uuid NOT NULL,
  weekday     int  NOT NULL CHECK (weekday BETWEEN 1 AND 7), -- 1 is Monday
  start_min   int  NOT NULL CHECK (start_min >= 0),
  end_min     int  NOT NULL CHECK (end_min <= 1440),
  CHECK (start_min < end_min),
  FOREIGN KEY (business_id, staff_id) REFERENCES staff (business_id, id) ON DELETE CASCADE,
  EXCLUDE USING gist (staff_id WITH =, weekday WITH =, int4range(start_min, end_min) WITH &&)
);

CREATE TABLE time_off (
  id          uuid PRIMARY KEY,
  business_id uuid NOT NULL,
  staff_id    uuid NOT NULL,
  starts_at   timestamptz NOT NULL,
  ends_at     timestamptz NOT NULL,
  reason      text NOT NULL DEFAULT '' CHECK (length(reason) <= 120),
  CHECK (starts_at < ends_at),
  FOREIGN KEY (business_id, staff_id) REFERENCES staff (business_id, id) ON DELETE CASCADE
);
CREATE INDEX time_off_lookup ON time_off USING gist (staff_id, tstzrange(starts_at, ends_at));

CREATE TABLE bookings (
  id                 uuid PRIMARY KEY,
  business_id        uuid NOT NULL REFERENCES businesses ON DELETE CASCADE,
  staff_id           uuid NOT NULL,
  service_id         uuid NOT NULL,
  -- Chosen by the customer's browser, so a retried request can't book twice.
  idempotency_key    uuid NOT NULL,
  status             text NOT NULL CHECK (status IN ('pending', 'confirmed', 'cancelled', 'expired')),
  starts_at          timestamptz NOT NULL,
  ends_at            timestamptz NOT NULL,
  blocked_until      timestamptz NOT NULL, -- ends_at plus the service's buffer
  hold_expires_at    timestamptz,          -- only while pending
  customer_name      text NOT NULL CHECK (length(customer_name) BETWEEN 1 AND 80),
  customer_email     text NOT NULL CHECK (length(customer_email) BETWEEN 3 AND 120),
  customer_time_zone text NOT NULL,
  notes              text NOT NULL DEFAULT '' CHECK (length(notes) <= 500),
  -- What was agreed, so editing a service later doesn't change past bookings.
  price_cents        int NOT NULL,
  deposit_cents      int NOT NULL,
  notice_hours       int NOT NULL DEFAULT 24, -- how late the customer may move or cancel
  payment_status     text NOT NULL DEFAULT 'none'
                     CHECK (payment_status IN ('none', 'awaiting', 'paid', 'refund_due', 'refunded', 'kept')),
  stripe_session_id  text,
  stripe_payment_id  text,
  cancelled_by       text CHECK (cancelled_by IN ('customer', 'business')),
  revision           int NOT NULL DEFAULT 0, -- calendar apps use this to spot changes
  created_at         timestamptz NOT NULL DEFAULT now(),
  CHECK (starts_at < ends_at AND ends_at <= blocked_until),
  CHECK ((status = 'pending') = (hold_expires_at IS NOT NULL)),
  UNIQUE (business_id, id),
  UNIQUE (business_id, idempotency_key),
  FOREIGN KEY (business_id, staff_id) REFERENCES staff (business_id, id),
  FOREIGN KEY (business_id, service_id) REFERENCES services (business_id, id),
  -- The guarantee: one person is never in two bookings at once, whatever the app does.
  CONSTRAINT bookings_no_overlap
    EXCLUDE USING gist (staff_id WITH =, tstzrange(starts_at, blocked_until) WITH &&)
    WHERE (status IN ('pending', 'confirmed'))
);
CREATE INDEX bookings_calendar ON bookings (business_id, starts_at);

-- Messages are written in the same transaction as the booking they're about, then sent
-- separately, so a booking and its confirmation can't get out of step.
CREATE TABLE messages (
  id          uuid PRIMARY KEY,
  business_id uuid NOT NULL,
  booking_id  uuid NOT NULL,
  kind        text NOT NULL CHECK (kind IN ('confirmation', 'reminder', 'rescheduled', 'cancelled', 'refunded')),
  send_at     timestamptz NOT NULL,
  sent_at     timestamptz,
  created_at  timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (business_id, booking_id) REFERENCES bookings (business_id, id) ON DELETE CASCADE
);
CREATE INDEX messages_due ON messages (send_at) WHERE sent_at IS NULL;

-- Stripe delivers an event more than once; each is handled once.
CREATE TABLE stripe_events (
  business_id uuid NOT NULL REFERENCES businesses ON DELETE CASCADE,
  event_id    text NOT NULL,
  received_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (business_id, event_id)
);

/* ---------------- Row-level security ---------------- */

ALTER TABLE businesses     ENABLE ROW LEVEL SECURITY;
ALTER TABLE staff          ENABLE ROW LEVEL SECURITY;
ALTER TABLE services       ENABLE ROW LEVEL SECURITY;
ALTER TABLE staff_services ENABLE ROW LEVEL SECURITY;
ALTER TABLE weekly_hours   ENABLE ROW LEVEL SECURITY;
ALTER TABLE time_off       ENABLE ROW LEVEL SECURITY;
ALTER TABLE bookings       ENABLE ROW LEVEL SECURITY;
ALTER TABLE messages       ENABLE ROW LEVEL SECURITY;
ALTER TABLE stripe_events  ENABLE ROW LEVEL SECURITY;

CREATE POLICY tenant ON businesses     USING (id = app_business_id())          WITH CHECK (id = app_business_id());
CREATE POLICY tenant ON staff          USING (business_id = app_business_id()) WITH CHECK (business_id = app_business_id());
CREATE POLICY tenant ON services       USING (business_id = app_business_id()) WITH CHECK (business_id = app_business_id());
CREATE POLICY tenant ON staff_services USING (business_id = app_business_id()) WITH CHECK (business_id = app_business_id());
CREATE POLICY tenant ON weekly_hours   USING (business_id = app_business_id()) WITH CHECK (business_id = app_business_id());
CREATE POLICY tenant ON time_off       USING (business_id = app_business_id()) WITH CHECK (business_id = app_business_id());
CREATE POLICY tenant ON bookings       USING (business_id = app_business_id()) WITH CHECK (business_id = app_business_id());
CREATE POLICY tenant ON messages       USING (business_id = app_business_id()) WITH CHECK (business_id = app_business_id());
CREATE POLICY tenant ON stripe_events  USING (business_id = app_business_id()) WITH CHECK (business_id = app_business_id());

/* ---------------- What the app may do ---------------- */

GRANT USAGE ON SCHEMA public TO openhour_app;
GRANT SELECT, INSERT, UPDATE ON businesses, staff, services, bookings TO openhour_app;
GRANT SELECT, INSERT, DELETE ON staff_services, weekly_hours, time_off TO openhour_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON messages TO openhour_app;
GRANT SELECT, INSERT ON stripe_events TO openhour_app;

-- The few questions that must be answered before the business is known. Each returns an
-- id and nothing else; reading anything about it still goes through row-level security.

CREATE FUNCTION find_business_by_slug(p_slug text) RETURNS uuid
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public
  AS $$ SELECT id FROM businesses WHERE slug = p_slug AND (expires_at IS NULL OR expires_at > now()) $$;

CREATE FUNCTION find_business_by_booking(p_booking uuid) RETURNS uuid
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public
  AS $$ SELECT b.business_id FROM bookings b JOIN businesses w ON w.id = b.business_id
        WHERE b.id = p_booking AND (w.expires_at IS NULL OR w.expires_at > now()) $$;

-- Businesses with background work: due messages, refunds to retry or holds to release.
CREATE FUNCTION businesses_with_work(p_limit int) RETURNS SETOF uuid
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public
  AS $$ SELECT business_id FROM messages WHERE sent_at IS NULL AND send_at <= now()
        UNION SELECT business_id FROM bookings WHERE payment_status = 'refund_due'
        UNION SELECT business_id FROM bookings WHERE status = 'pending' AND hold_expires_at <= now()
        LIMIT p_limit $$;

CREATE FUNCTION demos_created_since(p_since timestamptz) RETURNS int
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public
  AS $$ SELECT count(*)::int FROM businesses WHERE expires_at IS NOT NULL AND created_at >= p_since $$;

CREATE FUNCTION purge_expired_demos() RETURNS int
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public
  AS $$
  DECLARE ids uuid[];
  BEGIN
    -- A demo that still owes a refund is kept until the refund has gone through.
    SELECT array_agg(w.id) INTO ids FROM businesses w
      WHERE w.expires_at < now()
        AND NOT EXISTS (SELECT 1 FROM bookings b WHERE b.business_id = w.id AND b.payment_status = 'refund_due');
    DELETE FROM bookings WHERE business_id = ANY (ids);
    DELETE FROM businesses WHERE id = ANY (ids);
    RETURN coalesce(cardinality(ids), 0);
  END $$;

REVOKE EXECUTE ON FUNCTION
  find_business_by_slug(text), find_business_by_booking(uuid), businesses_with_work(int),
  demos_created_since(timestamptz), purge_expired_demos() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION
  find_business_by_slug(text), find_business_by_booking(uuid), businesses_with_work(int),
  demos_created_since(timestamptz), purge_expired_demos() TO openhour_app;
