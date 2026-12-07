import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from 'pg';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_ENV_PATH = path.resolve(__dirname, '../../../.env');

function loadRootEnv(): void {
  try {
    process.loadEnvFile(ROOT_ENV_PATH);
  } catch {
    // Bỏ qua nếu chưa có file .env
  }
}

function getDirectDatabaseUrl(): string {
  const url = process.env.DATABASE_DIRECT_URL ?? process.env.DATABASE_URL;
  if (!url) {
    throw new Error('Thiếu DATABASE_DIRECT_URL (hoặc DATABASE_URL).');
  }
  return url;
}

async function seed(): Promise<void> {
  loadRootEnv();
  const client = new Client({ connectionString: getDirectDatabaseUrl() });
  await client.connect();

  try {
    await client.query('BEGIN');

    // 1. Demo users (customer, admin, ops)
    const users = [
      {
        email: 'admin@ticketbox.local',
        name: 'Ticketbox Admin',
        role: 'admin',
      },
      {
        email: 'ops@ticketbox.local',
        name: 'Ticketbox Ops',
        role: 'ops',
      },
      {
        email: 'an@ticketbox.local',
        name: 'Nguyen Van An',
        role: 'customer',
      },
      {
        email: 'binh@ticketbox.local',
        name: 'Tran Thi Binh',
        role: 'customer',
      },
    ];

    for (const u of users) {
      await client.query(
        `
        INSERT INTO app_user (
          app_user_public_id, app_user_email, app_user_password_hash,
          app_user_display_name, app_user_role
        )
        VALUES ($1, $2, $3, $4, $5)
        ON CONFLICT (app_user_email) DO NOTHING
        `,
        [randomUUID(), u.email, 'dev-only-not-for-prod', u.name, u.role],
      );
    }

    // 2. Venue & demo event (idempotent by fixed name)
    let venueId: string;
    const existingVenue = await client.query<{ venue_id: string }>(
      `SELECT venue_id FROM venue WHERE venue_name = $1 LIMIT 1`,
      ['San Van Dong My Dinh'],
    );
    if (existingVenue.rows[0]) {
      venueId = existingVenue.rows[0].venue_id;
    } else {
      const inserted = await client.query<{ venue_id: string }>(
        `INSERT INTO venue (venue_name, venue_address) VALUES ($1, $2) RETURNING venue_id`,
        ['San Van Dong My Dinh', 'Le Duc Tho, Nam Tu Liem, Ha Noi'],
      );
      venueId = inserted.rows[0]!.venue_id;
    }

    let eventId: string;
    const existingEvent = await client.query<{ event_id: string }>(
      `SELECT event_id FROM event WHERE event_name = $1 LIMIT 1`,
      ['Flash Sale Concert 2026 — Concurrency Lab'],
    );
    if (existingEvent.rows[0]) {
      eventId = existingEvent.rows[0].event_id;
    } else {
      const inserted = await client.query<{ event_id: string }>(
        `
        INSERT INTO event (
          event_public_id, venue_id, event_name,
          event_starts_at, event_sale_starts_at,
          event_status, event_max_tickets_per_user, event_hold_ttl_seconds
        )
        VALUES (
          $1, $2, $3,
          NOW() + INTERVAL '30 days', NOW() - INTERVAL '1 hour',
          'on_sale', 4, 600
        )
        RETURNING event_id
        `,
        [randomUUID(), venueId, 'Flash Sale Concert 2026 — Concurrency Lab'],
      );
      eventId = inserted.rows[0]!.event_id;

      // 3. Khu ngồi VIP: 5 hàng (A..E) x 20 ghế = 100 ghế
      const vipArea = await client.query<{ event_area_id: string }>(
        `
        INSERT INTO event_area (
          event_id, event_area_name, event_area_type, event_area_price_amount, event_area_currency
        )
        VALUES ($1, 'VIP Seated', 'seated', 2000000, 'VND')
        RETURNING event_area_id
        `,
        [eventId],
      );
      const vipAreaId = vipArea.rows[0]!.event_area_id;

      await client.query(
        `
        INSERT INTO event_seat (event_area_id, event_id, event_seat_row, event_seat_number)
        SELECT $1, $2, row_label, seat_num
        FROM unnest(ARRAY['A','B','C','D','E']) AS row_label
        CROSS JOIN generate_series(1, 20) AS seat_num
        `,
        [vipAreaId, eventId],
      );

      // 4. Khu đứng GA: 500 vé
      const gaArea = await client.query<{ event_area_id: string }>(
        `
        INSERT INTO event_area (
          event_id, event_area_name, event_area_type, event_area_price_amount, event_area_currency
        )
        VALUES ($1, 'GA Standing', 'standing', 800000, 'VND')
        RETURNING event_area_id
        `,
        [eventId],
      );
      const gaAreaId = gaArea.rows[0]!.event_area_id;

      await client.query(
        `
        INSERT INTO ticket_tier (event_area_id, event_id, ticket_tier_capacity)
        VALUES ($1, $2, 500)
        `,
        [gaAreaId, eventId],
      );
    }

    await client.query('COMMIT');
    console.log(`[seed] Completed OK (event_id=${eventId}).`);
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    await client.end();
  }
}

seed().catch((err) => {
  console.error('[seed] Failed:', err);
  process.exit(1);
});
