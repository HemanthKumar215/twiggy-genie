import type { Commerce } from './commerce.ts';
import { config } from './config.ts';

/**
 * Order-status simulator. Each order stores a schedule (PLACED -> ACCEPTED -> PREPARING ->
 * OUT_FOR_DELIVERY -> DELIVERED) computed at placement. This ticker moves orders along it
 * and emits an event per change, which the web app streams to the user's chat.
 * Reads (track_order) also advance lazily, so status is correct even between ticks.
 */
export function startSimulator(commerce: Commerce): () => void {
  const tick = () => {
    const rows = commerce.db.prepare(
      `SELECT * FROM orders WHERE status NOT IN ('DELIVERED','CANCELLED')`,
    ).all() as any[];
    for (const row of rows) {
      if (commerce.advanceOrder(row)) {
        const fresh = commerce.db.prepare('SELECT user_id FROM orders WHERE id = ?').get(row.id) as { user_id: string };
        const user = { id: fresh.user_id } as any;
        commerce.events.emit('order', { userId: fresh.user_id, order: commerce.getOrder(user, row.id) });
      }
    }
  };
  const handle = setInterval(tick, config.simTickMs);
  handle.unref();
  return () => clearInterval(handle);
}
