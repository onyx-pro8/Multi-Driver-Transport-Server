import type { PoolClient } from "pg";

/**
 * Schema for the MDTMS Draft workflow (participants, Pit-Stop storage, listings,
 * driver responses, payments, admin). Idempotent: safe to run on every start.
 * Called from `ensureSchema` while the schema advisory lock is held.
 */
export async function ensureMdtmsSchema(client: PoolClient): Promise<void> {
  // ------------------------------------------------------------------
  // Participants: Safe Zone Patrol identity + several roles per account.
  // ------------------------------------------------------------------
  await client.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS szp_subject_id TEXT;`);
  await client.query(
    `CREATE UNIQUE INDEX IF NOT EXISTS idx_users_szp_subject
       ON users (szp_subject_id) WHERE szp_subject_id IS NOT NULL;`
  );
  // FALSE for a new Safe Zone Patrol account until it picks its participant roles.
  await client.query(
    `ALTER TABLE users ADD COLUMN IF NOT EXISTS roles_chosen BOOLEAN NOT NULL DEFAULT TRUE;`
  );

  await client.query(`
    CREATE TABLE IF NOT EXISTS user_roles (
      user_id    INTEGER     NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      role       TEXT        NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      PRIMARY KEY (user_id, role),
      CONSTRAINT user_roles_role_check
        CHECK (role IN ('admin', 'driver', 'sender', 'receiver', 'pitstop'))
    );
  `);
  await client.query(`CREATE INDEX IF NOT EXISTS idx_user_roles_role ON user_roles (role);`);
  // Every account holds at least the role it is currently using.
  await client.query(
    `INSERT INTO user_roles (user_id, role)
     SELECT id, role FROM users WHERE role IN ('admin', 'driver', 'sender', 'receiver', 'pitstop')
     ON CONFLICT DO NOTHING;`
  );

  // Driver approval: the System Admin approves each new driver before sellers
  // can choose them. Drivers who joined before approval existed are approved
  // once, when the table is made; every later driver starts waiting.
  const approvals = await client.query(`SELECT to_regclass('driver_approvals') IS NOT NULL AS made`);
  if (!approvals.rows[0]?.made) {
    // One statement list runs as one transaction, so the table never exists without them.
    await client.query(`
      CREATE TABLE driver_approvals (
        user_id     INTEGER     PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
        status      TEXT        NOT NULL DEFAULT 'pending'
                                CHECK (status IN ('pending', 'approved', 'rejected')),
        note        TEXT,
        reviewed_by INTEGER     REFERENCES users(id) ON DELETE SET NULL,
        reviewed_at TIMESTAMPTZ,
        created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
      INSERT INTO driver_approvals (user_id, status)
      SELECT u.id, 'approved' FROM users u
      WHERE u.role = 'driver' OR EXISTS (SELECT 1 FROM user_roles r WHERE r.user_id = u.id AND r.role = 'driver');
    `);
  }
  await client.query(`CREATE INDEX IF NOT EXISTS idx_driver_approvals_status ON driver_approvals (status);`);

  // Pending "Continue with Safe Zone Patrol" sign-ins (state = CSRF guard).
  await client.query(`
    CREATE TABLE IF NOT EXISTS szp_login_states (
      state          TEXT        PRIMARY KEY,
      redirect_after TEXT        NOT NULL DEFAULT '/dashboard',
      created_at     TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      expires_at     TIMESTAMPTZ NOT NULL
    );
  `);
  await client.query(`DELETE FROM szp_login_states WHERE expires_at < NOW() - INTERVAL '1 day';`);

  // Notifications can point at a page that is not an order (storage review, listings).
  await client.query(`ALTER TABLE user_notifications ADD COLUMN IF NOT EXISTS link TEXT;`);

  // ------------------------------------------------------------------
  // Pit-Stop storage boxes (Draft: "Pit-stop Storage & Transfer-points").
  // Sizes in inches and pounds, like order packages.
  // ------------------------------------------------------------------
  await client.query(`
    CREATE TABLE IF NOT EXISTS pitstop_storages (
      id                   SERIAL PRIMARY KEY,
      owner_user_id        INTEGER       NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      name                 TEXT          NOT NULL DEFAULT '',
      company_name         TEXT          NOT NULL DEFAULT '',
      address              TEXT          NOT NULL DEFAULT '',
      lat                  DOUBLE PRECISION,
      lng                  DOUBLE PRECISION,
      length_in            NUMERIC(10,2),
      width_in             NUMERIC(10,2),
      depth_in             NUMERIC(10,2),
      max_weight_lbs       NUMERIC(10,2),
      quantity             INTEGER       NOT NULL DEFAULT 1,
      temperature          TEXT          NOT NULL DEFAULT 'normal',
      available_from       DATE,
      available_until      DATE,
      time_slots           TEXT[]        NOT NULL DEFAULT ARRAY['anytime']::TEXT[],
      user_rate_per_hour   NUMERIC(10,2),
      system_rate_per_hour NUMERIC(10,2),
      use_system_rate      BOOLEAN       NOT NULL DEFAULT FALSE,
      status               TEXT          NOT NULL DEFAULT 'draft',
      review_note          TEXT,
      reviewed_by          INTEGER       REFERENCES users(id) ON DELETE SET NULL,
      reviewed_at          TIMESTAMPTZ,
      submitted_at         TIMESTAMPTZ,
      created_at           TIMESTAMPTZ   NOT NULL DEFAULT NOW(),
      updated_at           TIMESTAMPTZ   NOT NULL DEFAULT NOW(),
      CONSTRAINT pitstop_storages_temperature_check
        CHECK (temperature IN ('normal', 'chilled', 'frozen')),
      CONSTRAINT pitstop_storages_status_check
        CHECK (status IN ('draft', 'pending', 'approved', 'rejected', 'suspended')),
      CONSTRAINT pitstop_storages_quantity_check CHECK (quantity >= 0)
    );
  `);
  await client.query(
    `CREATE INDEX IF NOT EXISTS idx_pitstop_storages_owner ON pitstop_storages (owner_user_id);`
  );
  await client.query(
    `CREATE INDEX IF NOT EXISTS idx_pitstop_storages_status ON pitstop_storages (status);`
  );

  // ------------------------------------------------------------------
  // Driver zone settings from the Draft: slots, cooler, package limits
  // and the Pit-Stop where this driver hands packages over.
  // ------------------------------------------------------------------
  await client.query(
    `ALTER TABLE driver_zones ADD COLUMN IF NOT EXISTS time_slots TEXT[] NOT NULL DEFAULT ARRAY['anytime']::TEXT[];`
  );
  await client.query(
    `ALTER TABLE driver_zones ADD COLUMN IF NOT EXISTS cooler_available BOOLEAN NOT NULL DEFAULT FALSE;`
  );
  await client.query(`ALTER TABLE driver_zones ADD COLUMN IF NOT EXISTS max_length_in NUMERIC(10,2);`);
  await client.query(`ALTER TABLE driver_zones ADD COLUMN IF NOT EXISTS max_width_in NUMERIC(10,2);`);
  await client.query(`ALTER TABLE driver_zones ADD COLUMN IF NOT EXISTS max_depth_in NUMERIC(10,2);`);
  await client.query(`ALTER TABLE driver_zones ADD COLUMN IF NOT EXISTS max_weight_lbs NUMERIC(10,2);`);
  await client.query(
    `ALTER TABLE driver_zones ADD COLUMN IF NOT EXISTS pitstop_storage_id INTEGER
       REFERENCES pitstop_storages(id) ON DELETE SET NULL;`
  );
  await client.query(
    `ALTER TABLE driver_zones ADD COLUMN IF NOT EXISTS pitstop_auto BOOLEAN NOT NULL DEFAULT TRUE;`
  );

  // A company account with several drivers (each driver signs in with their own SZP account).
  await client.query(`
    CREATE TABLE IF NOT EXISTS driver_company_members (
      company_user_id INTEGER     NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      driver_user_id  INTEGER     NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      status          TEXT        NOT NULL DEFAULT 'invited',
      invited_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      joined_at       TIMESTAMPTZ,
      PRIMARY KEY (company_user_id, driver_user_id),
      CONSTRAINT driver_company_members_status_check CHECK (status IN ('invited', 'active')),
      CONSTRAINT driver_company_members_self_check CHECK (company_user_id <> driver_user_id)
    );
  `);
  // A driver works for at most one company at a time.
  await client.query(
    `CREATE UNIQUE INDEX IF NOT EXISTS idx_driver_company_one_active
       ON driver_company_members (driver_user_id) WHERE status = 'active';`
  );

  // Seller listings (Draft: Seller "Post Item"). Sizes are per unit, in inches and lb.
  await client.query(`
    CREATE TABLE IF NOT EXISTS products (
      id                   SERIAL PRIMARY KEY,
      seller_user_id       INTEGER       NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      name                 TEXT          NOT NULL DEFAULT '',
      description          TEXT          NOT NULL DEFAULT '',
      category             TEXT          NOT NULL DEFAULT 'miscellaneous',
      temperature          TEXT          NOT NULL DEFAULT 'normal',
      unit                 TEXT          NOT NULL DEFAULT 'each',
      price                NUMERIC(12,2),
      currency             TEXT          NOT NULL DEFAULT 'USD',
      stock_qty            NUMERIC(12,3) NOT NULL DEFAULT 0,
      min_qty              NUMERIC(12,3) NOT NULL DEFAULT 1,
      harvest_date         DATE,
      harvest_slot         TEXT          NOT NULL DEFAULT 'anytime',
      pickup_address       TEXT          NOT NULL DEFAULT '',
      pickup_lat           DOUBLE PRECISION,
      pickup_lng           DOUBLE PRECISION,
      delivery_options     JSONB         NOT NULL DEFAULT '["mdtms"]'::jsonb,
      payment_methods      JSONB         NOT NULL DEFAULT '["cod"]'::jsonb,
      unit_length_in       NUMERIC(10,2),
      unit_width_in        NUMERIC(10,2),
      unit_height_in       NUMERIC(10,2),
      unit_weight_lbs      NUMERIC(10,3),
      status               TEXT          NOT NULL DEFAULT 'draft',
      published_at         TIMESTAMPTZ,
      last_broadcast_at    TIMESTAMPTZ,
      last_broadcast_count INTEGER,
      last_broadcast_note  TEXT,
      removed_at           TIMESTAMPTZ,
      created_at           TIMESTAMPTZ   NOT NULL DEFAULT NOW(),
      updated_at           TIMESTAMPTZ   NOT NULL DEFAULT NOW(),
      CONSTRAINT products_category_check
        CHECK (category IN ('vegetables', 'fruits', 'meat', 'meals', 'miscellaneous')),
      CONSTRAINT products_temperature_check CHECK (temperature IN ('normal', 'chilled', 'frozen')),
      CONSTRAINT products_unit_check CHECK (unit IN ('kg', 'lb', 'each', 'box', 'meal')),
      CONSTRAINT products_status_check CHECK (status IN ('draft', 'published', 'paused', 'sold_out')),
      CONSTRAINT products_slot_check CHECK (harvest_slot IN ('morning', 'noon', 'evening', 'anytime')),
      CONSTRAINT products_stock_check CHECK (stock_qty >= 0)
    );
  `);
  // The seller offers one or more time slots; the buyer picks one of them.
  // Listings from before keep their one slot.
  await client.query(`ALTER TABLE products ADD COLUMN IF NOT EXISTS time_slots TEXT[];`);
  await client.query(`UPDATE products SET time_slots = ARRAY[harvest_slot] WHERE time_slots IS NULL;`);
  await client.query(`ALTER TABLE products ALTER COLUMN time_slots SET DEFAULT ARRAY['anytime']::TEXT[];`);
  // The box the seller ships in and how many of the listing's unit one box holds, so an order
  // goes out as that many real boxes. Listings from before only have the unit_* size of one unit.
  await client.query(`ALTER TABLE products ADD COLUMN IF NOT EXISTS box_length_in NUMERIC(10,2);`);
  await client.query(`ALTER TABLE products ADD COLUMN IF NOT EXISTS box_width_in NUMERIC(10,2);`);
  await client.query(`ALTER TABLE products ADD COLUMN IF NOT EXISTS box_height_in NUMERIC(10,2);`);
  await client.query(`ALTER TABLE products ADD COLUMN IF NOT EXISTS box_capacity NUMERIC(12,3);`);
  await client.query(`CREATE INDEX IF NOT EXISTS idx_products_seller ON products (seller_user_id);`);
  await client.query(`CREATE INDEX IF NOT EXISTS idx_products_status ON products (status) WHERE removed_at IS NULL;`);
  await client.query(`
    CREATE TABLE IF NOT EXISTS product_images (
      id         SERIAL PRIMARY KEY,
      product_id INTEGER     NOT NULL REFERENCES products(id) ON DELETE CASCADE,
      position   INTEGER     NOT NULL DEFAULT 0,
      mime       TEXT        NOT NULL,
      data       BYTEA       NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
  `);
  await client.query(`CREATE INDEX IF NOT EXISTS idx_product_images_product ON product_images (product_id, position);`);
  // Orders placed from a listing remember it (filled in by the buyer order flow).
  await client.query(
    `ALTER TABLE orders ADD COLUMN IF NOT EXISTS product_id INTEGER REFERENCES products(id) ON DELETE SET NULL;`
  );

  // Buyer orders from a listing (Draft: Buyer "Send order").
  await client.query(`ALTER TABLE orders ADD COLUMN IF NOT EXISTS product_qty NUMERIC(12,3);`);
  await client.query(`ALTER TABLE orders ADD COLUMN IF NOT EXISTS unit_price NUMERIC(12,2);`);
  await client.query(`ALTER TABLE orders ADD COLUMN IF NOT EXISTS goods_total NUMERIC(12,2);`);
  await client.query(`ALTER TABLE orders ADD COLUMN IF NOT EXISTS currency TEXT NOT NULL DEFAULT 'USD';`);
  await client.query(`ALTER TABLE orders ADD COLUMN IF NOT EXISTS delivery_date DATE;`);
  await client.query(`ALTER TABLE orders ADD COLUMN IF NOT EXISTS delivery_slot TEXT;`);
  await client.query(`ALTER TABLE orders ADD COLUMN IF NOT EXISTS temperature TEXT;`);
  await client.query(`ALTER TABLE orders ADD COLUMN IF NOT EXISTS stock_held BOOLEAN NOT NULL DEFAULT FALSE;`);
  await client.query(
    `ALTER TABLE orders ADD COLUMN IF NOT EXISTS payment_status TEXT NOT NULL DEFAULT 'unpaid';`
  );
  await client.query(`ALTER TABLE orders DROP CONSTRAINT IF EXISTS orders_payment_status_check;`);
  await client.query(
    `ALTER TABLE orders ADD CONSTRAINT orders_payment_status_check
       CHECK (payment_status IN ('unpaid', 'paid', 'refunded'));`
  );
  await client.query(`ALTER TABLE orders ADD COLUMN IF NOT EXISTS cancelled_at TIMESTAMPTZ;`);
  await client.query(
    `ALTER TABLE orders ADD COLUMN IF NOT EXISTS cancelled_by INTEGER REFERENCES users(id) ON DELETE SET NULL;`
  );
  await client.query(`ALTER TABLE orders ADD COLUMN IF NOT EXISTS cancel_reason TEXT;`);
  await client.query(`CREATE INDEX IF NOT EXISTS idx_orders_product ON orders (product_id);`);

  // Driver Response inbox (Draft: Driver "Response"): shipment and transfer
  // notices are stored; cost requests come from segment costs and
  // confirmations. Each message is numbered by its id.
  await client.query(`
    CREATE TABLE IF NOT EXISTS driver_messages (
      id            SERIAL PRIMARY KEY,
      driver_id     INTEGER     NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      kind          TEXT        NOT NULL CHECK (kind IN ('shipment', 'transfer')),
      order_id      INTEGER     REFERENCES orders(id) ON DELETE CASCADE,
      route_id      INTEGER,
      segment_index INTEGER,
      title         TEXT        NOT NULL,
      body          TEXT        NOT NULL,
      data          JSONB       NOT NULL DEFAULT '{}'::jsonb,
      dedupe_key    TEXT        UNIQUE,
      read_at       TIMESTAMPTZ,
      created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
  `);
  await client.query(`CREATE INDEX IF NOT EXISTS idx_driver_messages_driver ON driver_messages (driver_id, created_at DESC);`);

  // Changes a driver asks for on a segment before confirming; the seller approves each one.
  await client.query(`
    CREATE TABLE IF NOT EXISTS segment_change_requests (
      id           SERIAL PRIMARY KEY,
      order_id     INTEGER     NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
      route_id     INTEGER     NOT NULL REFERENCES order_routes(id) ON DELETE CASCADE,
      segment_id   INTEGER     NOT NULL REFERENCES route_segment_costs(id) ON DELETE CASCADE,
      driver_id    INTEGER     NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      kind         TEXT        NOT NULL CHECK (kind IN ('fee', 'pickup_time', 'pitstop')),
      old_value    JSONB,
      new_value    JSONB       NOT NULL,
      note         TEXT,
      status       TEXT        NOT NULL DEFAULT 'pending'
                   CHECK (status IN ('pending', 'approved', 'declined', 'withdrawn')),
      created_at   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      responded_at TIMESTAMPTZ
    );
  `);
  await client.query(`CREATE INDEX IF NOT EXISTS idx_segment_changes_order ON segment_change_requests (order_id, status);`);
  await client.query(`CREATE INDEX IF NOT EXISTS idx_segment_changes_driver ON segment_change_requests (driver_id, status);`);
  // What the driver agreed to on a segment (set when the seller approves a change).
  await client.query(`ALTER TABLE segment_confirmations ADD COLUMN IF NOT EXISTS planned_pickup_at TIMESTAMPTZ;`);
  await client.query(
    `ALTER TABLE segment_confirmations ADD COLUMN IF NOT EXISTS pitstop_storage_id INTEGER
       REFERENCES pitstop_storages(id) ON DELETE SET NULL;`
  );

  // Drivers who said no to an order: would not price it, rejected the route
  // or let the request run out. The next route offered avoids them.
  await client.query(`
    CREATE TABLE IF NOT EXISTS order_driver_declines (
      order_id   INTEGER     NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
      driver_id  INTEGER     NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      kind       TEXT        NOT NULL CHECK (kind IN ('price', 'route', 'timeout')),
      reason     TEXT,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      PRIMARY KEY (order_id, driver_id)
    );
  `);

  // SEGMENT-EXTENSION-REQUEST: a driver next to a route gap is asked to cover it. When
  // no zone covers the pickup or the drop-off, its nearest driver is asked to come to it:
  // side 'pickup' or 'dropoff', with the address as the meeting point and no zone beyond it.
  await client.query(`
    CREATE TABLE IF NOT EXISTS segment_extension_requests (
      id             SERIAL PRIMARY KEY,
      order_id       INTEGER       NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
      driver_id      INTEGER       NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      zone_id        INTEGER       NOT NULL REFERENCES driver_zones(id) ON DELETE CASCADE,
      target_zone_id INTEGER       REFERENCES driver_zones(id) ON DELETE CASCADE,
      side           TEXT          NOT NULL,
      gap_km         NUMERIC(10,2),
      handoff_cell   TEXT          NOT NULL,
      handoff_lat    DOUBLE PRECISION,
      handoff_lng    DOUBLE PRECISION,
      extra_fee      NUMERIC(12,2),
      extra_minutes  INTEGER,
      status         TEXT          NOT NULL DEFAULT 'pending'
                     CHECK (status IN ('pending', 'accepted', 'declined', 'expired', 'cancelled')),
      expires_at     TIMESTAMPTZ   NOT NULL,
      created_at     TIMESTAMPTZ   NOT NULL DEFAULT NOW(),
      responded_at   TIMESTAMPTZ
    );
  `);
  await client.query(`ALTER TABLE segment_extension_requests ALTER COLUMN target_zone_id DROP NOT NULL;`);
  await client.query(`ALTER TABLE segment_extension_requests DROP CONSTRAINT IF EXISTS segment_extension_requests_side_check;`);
  await client.query(
    `ALTER TABLE segment_extension_requests ADD CONSTRAINT segment_extension_requests_side_check
       CHECK (side IN ('before', 'after', 'pickup', 'dropoff'));`
  );
  await client.query(`CREATE INDEX IF NOT EXISTS idx_extension_requests_order ON segment_extension_requests (order_id);`);
  await client.query(`CREATE INDEX IF NOT EXISTS idx_extension_requests_driver ON segment_extension_requests (driver_id, status);`);
  // The extra link an accepted extension adds to that order's route search only.
  await client.query(`
    CREATE TABLE IF NOT EXISTS order_zone_links (
      id                   SERIAL PRIMARY KEY,
      order_id             INTEGER     NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
      extension_request_id INTEGER     NOT NULL REFERENCES segment_extension_requests(id) ON DELETE CASCADE,
      zone_a_id            INTEGER     NOT NULL REFERENCES driver_zones(id) ON DELETE CASCADE,
      zone_b_id            INTEGER     NOT NULL REFERENCES driver_zones(id) ON DELETE CASCADE,
      transfer_cells       JSONB       NOT NULL DEFAULT '[]'::jsonb,
      created_at           TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
  `);
  await client.query(`CREATE INDEX IF NOT EXISTS idx_order_zone_links_order ON order_zone_links (order_id);`);

  // Pit-Stop handover (Draft: Pit-stop Storage & Transfer-points). A booking
  // is made for each hand-over at a Pit-Stop once the route is confirmed; it
  // is used when the next driver is late. Custody events are never edited.
  await client.query(`
    CREATE TABLE IF NOT EXISTS pitstop_bookings (
      id                 SERIAL PRIMARY KEY,
      order_id           INTEGER       NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
      route_id           INTEGER       NOT NULL REFERENCES order_routes(id) ON DELETE CASCADE,
      handover_index     INTEGER       NOT NULL,
      storage_id         INTEGER       NOT NULL REFERENCES pitstop_storages(id) ON DELETE CASCADE,
      from_driver_id     INTEGER       NOT NULL REFERENCES users(id),
      to_driver_id       INTEGER       NOT NULL REFERENCES users(id),
      package_number     TEXT          NOT NULL,
      status             TEXT          NOT NULL DEFAULT 'reserved'
                         CHECK (status IN ('reserved', 'dropped_off', 'stored', 'released', 'not_needed', 'cancelled')),
      expected_at        TIMESTAMPTZ,
      dropped_at         TIMESTAMPTZ,
      drop_condition     TEXT,
      drop_note          TEXT,
      stored_at          TIMESTAMPTZ,
      compartment        TEXT,
      check_in_condition TEXT,
      released_at        TIMESTAMPTZ,
      release_code_hash  TEXT,
      code_attempts      INTEGER       NOT NULL DEFAULT 0,
      rate_per_hour      NUMERIC(10,2),
      hours_billed       INTEGER,
      fee                NUMERIC(12,2),
      problem            TEXT,
      problem_note       TEXT,
      created_at         TIMESTAMPTZ   NOT NULL DEFAULT NOW(),
      updated_at         TIMESTAMPTZ   NOT NULL DEFAULT NOW(),
      UNIQUE (route_id, handover_index)
    );
  `);
  await client.query(`CREATE INDEX IF NOT EXISTS idx_pitstop_bookings_storage ON pitstop_bookings (storage_id, status);`);
  await client.query(`CREATE INDEX IF NOT EXISTS idx_pitstop_bookings_order ON pitstop_bookings (order_id);`);
  await client.query(`
    CREATE TABLE IF NOT EXISTS pitstop_custody_events (
      id            SERIAL PRIMARY KEY,
      booking_id    INTEGER     NOT NULL REFERENCES pitstop_bookings(id) ON DELETE CASCADE,
      event         TEXT        NOT NULL,
      actor_user_id INTEGER     REFERENCES users(id) ON DELETE SET NULL,
      note          TEXT,
      created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
  `);
  await client.query(`CREATE INDEX IF NOT EXISTS idx_pitstop_custody_booking ON pitstop_custody_events (booking_id, created_at);`);
  // Storage fees from released Pit-Stop bookings, added to the order.
  await client.query(`ALTER TABLE orders ADD COLUMN IF NOT EXISTS storage_fee NUMERIC(12,2) NOT NULL DEFAULT 0;`);
  // Payments are recorded, not processed (Draft: Review Payment). Who changed
  // the payment type or status, and when.
  await client.query(`ALTER TABLE orders ADD COLUMN IF NOT EXISTS paid_at TIMESTAMPTZ;`);
  await client.query(`ALTER TABLE orders ADD COLUMN IF NOT EXISTS refunded_at TIMESTAMPTZ;`);
  await client.query(`ALTER TABLE orders ADD COLUMN IF NOT EXISTS payment_note TEXT;`);
  await client.query(`
    CREATE TABLE IF NOT EXISTS order_payment_events (
      id            SERIAL PRIMARY KEY,
      order_id      INTEGER     NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
      kind          TEXT        NOT NULL CHECK (kind IN ('type', 'status')),
      old_value     TEXT,
      new_value     TEXT        NOT NULL,
      note          TEXT,
      actor_user_id INTEGER     REFERENCES users(id) ON DELETE SET NULL,
      created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
  `);
  await client.query(`CREATE INDEX IF NOT EXISTS idx_order_payment_events_order ON order_payment_events (order_id, created_at);`);
  await client.query(`CREATE INDEX IF NOT EXISTS idx_orders_paid_at ON orders (paid_at) WHERE paid_at IS NOT NULL;`);

  // ------------------------------------------------------------------
  // System Admin. A deleted order is cancelled and hidden from everyone
  // except admins; it can be restored. Every admin change is logged.
  // ------------------------------------------------------------------
  await client.query(`ALTER TABLE orders ADD COLUMN IF NOT EXISTS deleted_at TIMESTAMPTZ;`);
  await client.query(
    `ALTER TABLE orders ADD COLUMN IF NOT EXISTS deleted_by INTEGER REFERENCES users(id) ON DELETE SET NULL;`
  );
  await client.query(`ALTER TABLE orders ADD COLUMN IF NOT EXISTS delete_reason TEXT;`);
  await client.query(`CREATE INDEX IF NOT EXISTS idx_orders_deleted ON orders (deleted_at) WHERE deleted_at IS NOT NULL;`);
  await client.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS suspended_at TIMESTAMPTZ;`);
  await client.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS suspend_reason TEXT;`);
  await client.query(`
    CREATE TABLE IF NOT EXISTS admin_audit_log (
      id            SERIAL PRIMARY KEY,
      admin_user_id INTEGER     REFERENCES users(id) ON DELETE SET NULL,
      target_type   TEXT        NOT NULL CHECK (target_type IN ('order', 'user', 'settings')),
      target_id     INTEGER,
      action        TEXT        NOT NULL,
      summary       TEXT        NOT NULL,
      details       JSONB       NOT NULL DEFAULT '{}'::jsonb,
      created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
  `);
  await client.query(
    `CREATE INDEX IF NOT EXISTS idx_admin_audit_target ON admin_audit_log (target_type, target_id, created_at DESC);`
  );

  // ------------------------------------------------------------------
  // Ratings. After delivery the buyer and the seller rate each driver who
  // carried the package and each Pit-Stop that held it, 1 to 5 with an
  // optional comment. One rating per rater and target on an order; the
  // rater may change it later.
  // ------------------------------------------------------------------
  await client.query(`
    CREATE TABLE IF NOT EXISTS ratings (
      id             SERIAL PRIMARY KEY,
      order_id       INTEGER     NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
      rater_user_id  INTEGER     NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      rater_role     TEXT        NOT NULL CHECK (rater_role IN ('seller', 'buyer')),
      target_type    TEXT        NOT NULL CHECK (target_type IN ('driver', 'pitstop')),
      target_user_id INTEGER     NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      storage_id     INTEGER     REFERENCES pitstop_storages(id) ON DELETE SET NULL,
      storage_name   TEXT,
      score          SMALLINT    NOT NULL CHECK (score BETWEEN 1 AND 5),
      comment        TEXT,
      created_at     TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at     TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
  `);
  await client.query(
    `CREATE UNIQUE INDEX IF NOT EXISTS uq_ratings_driver ON ratings (order_id, rater_user_id, target_user_id) WHERE target_type = 'driver';`
  );
  await client.query(
    `CREATE UNIQUE INDEX IF NOT EXISTS uq_ratings_pitstop ON ratings (order_id, rater_user_id, storage_id) WHERE target_type = 'pitstop';`
  );
  await client.query(
    `CREATE INDEX IF NOT EXISTS idx_ratings_target ON ratings (target_user_id, target_type, created_at DESC);`
  );
}
