import { afterEach, describe, expect, it } from 'vitest';
import { signWebhookPayload, verifyWebhookSignature } from './hmac.verifier.js';

describe('hmac.verifier', () => {
  const originalEnv = { ...process.env };

  afterEach(() => {
    process.env = { ...originalEnv };
  });

  it('signs and verifies raw Buffer and string payloads with raw hex or sha256= prefix', () => {
    const payload = JSON.stringify({ providerEventId: 'evt-1', status: 'succeeded', amount: 500000 });
    const sig = signWebhookPayload(Buffer.from(payload, 'utf8'), 'test-secret-123');

    expect(sig).toMatch(/^[0-9a-f]{64}$/);
    expect(verifyWebhookSignature(payload, sig, 'test-secret-123')).toBe(true);
    expect(verifyWebhookSignature(Buffer.from(payload, 'utf8'), `sha256=${sig}`, 'test-secret-123')).toBe(true);
    expect(verifyWebhookSignature(payload, `SHA256=${sig.toUpperCase()}`, 'test-secret-123')).toBe(true);
  });

  it('returns false cleanly on missing, malformed, wrong-length, or mismatched signatures', () => {
    const payload = '{"event":"x"}';
    const sig = signWebhookPayload(payload, 'secret-a');

    expect(verifyWebhookSignature(payload, undefined, 'secret-a')).toBe(false);
    expect(verifyWebhookSignature(payload, '', 'secret-a')).toBe(false);
    expect(verifyWebhookSignature(payload, 'not-a-hex-sig', 'secret-a')).toBe(false);
    expect(verifyWebhookSignature(payload, sig.slice(0, 10), 'secret-a')).toBe(false);
    expect(verifyWebhookSignature(payload, sig, 'secret-b')).toBe(false);
    expect(verifyWebhookSignature('{"event":"tampered"}', sig, 'secret-a')).toBe(false);
  });

  it('uses dev fallback secret outside production and fails closed in production when WEBHOOK_SECRET is absent', () => {
    delete process.env.WEBHOOK_SECRET;
    process.env.NODE_ENV = 'development';

    const sig = signWebhookPayload('{"ok":true}');
    expect(verifyWebhookSignature('{"ok":true}', sig)).toBe(true);

    process.env.NODE_ENV = 'production';
    expect(() => signWebhookPayload('{"ok":true}')).toThrow();
    expect(verifyWebhookSignature('{"ok":true}', sig)).toBe(false);

    process.env.WEBHOOK_SECRET = 'prod-secret-xyz';
    const prodSig = signWebhookPayload('{"ok":true}');
    expect(verifyWebhookSignature('{"ok":true}', prodSig)).toBe(true);
  });
});
