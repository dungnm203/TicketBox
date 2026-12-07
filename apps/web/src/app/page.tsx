import { DEFAULT_LOCK_STRATEGY } from '@ticketbox/contracts';

export default function HomePage() {
  return (
    <main style={{ maxWidth: 800, margin: '0 auto' }}>
      <h1>Ticketbox — Concurrency, Scaling &amp; CAP Lab</h1>
      <p>Khung monorepo đã sẵn sàng. Strategy mặc định: {DEFAULT_LOCK_STRATEGY}.</p>
    </main>
  );
}
