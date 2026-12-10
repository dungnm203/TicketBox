import type { TicketIssueJobPayload } from '@ticketbox/contracts';
import {
  runCpTransaction,
  type CpTransactionOptions,
  type PgPoolClient,
} from '@ticketbox/database';
import { workerLogger, type WorkerLogger } from '../lib/logger.js';

export type TicketIssueOutcome = 'issued' | 'duplicate';

export interface TicketIssuerDeps {
  pool?: CpTransactionOptions['pool'];
  runTx?: typeof runCpTransaction;
  logger?: Pick<WorkerLogger, 'info' | 'warn' | 'error' | 'debug'>;
}

export async function processTicketIssueJob(
  payload: TicketIssueJobPayload,
  deps: TicketIssuerDeps = {},
): Promise<TicketIssueOutcome> {
  const executeTx = deps.runTx ?? runCpTransaction;
  const logger = deps.logger ?? workerLogger;

  const outcome = await executeTx<TicketIssueOutcome>(
    async (client: PgPoolClient) => {
      const dedupeRes = await client.query<{ outbox_event_id: string }>(
        `INSERT INTO processed_event (processed_event_consumer, outbox_event_id)
         VALUES ('ticket-issuer', $1)
         ON CONFLICT (processed_event_consumer, outbox_event_id) DO NOTHING
         RETURNING outbox_event_id`,
        [payload.outboxEventId],
      );

      if (dedupeRes.rows.length === 0) {
        return 'duplicate';
      }

      const ticketsRes = await client.query<{ ticket_code: string }>(
        `SELECT ticket_code
         FROM ticket
         WHERE booking_order_id = $1
           AND ticket_status = 'valid'
         ORDER BY ticket_id ASC`,
        [payload.bookingOrderId],
      );

      await client.query(
        `INSERT INTO audit_log (
           audit_log_entity_type, audit_log_entity_id,
           audit_log_from_status, audit_log_to_status,
           audit_log_actor, audit_log_metadata
         )
         VALUES ('booking_order', $1, 'confirmed', 'confirmed', 'worker:ticket-issuer', $2::jsonb)`,
        [
          payload.bookingOrderId,
          JSON.stringify({
            outboxEventId: payload.outboxEventId,
            orderId: payload.orderId,
            eventId: payload.eventId,
            userId: payload.userId,
            ticketCount: ticketsRes.rows.length,
            ticketCodes: ticketsRes.rows.map((r) => r.ticket_code),
          }),
        ],
      );

      return 'issued';
    },
    { syncCommit: 'on', pool: deps.pool },
  );

  logger.info(
    {
      outboxEventId: payload.outboxEventId,
      orderId: payload.orderId,
      bookingOrderId: payload.bookingOrderId,
      outcome,
    },
    'Processed ticket issue job',
  );

  return outcome;
}
