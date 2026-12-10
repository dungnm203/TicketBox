import { Injectable } from '@nestjs/common';
import { ERROR_CODES, type AddToxicInput, type ToxiproxyName } from '@ticketbox/contracts';
import { DomainError } from '../../../common/errors/domain.error.js';

interface ToxicEntry {
  name: string;
}

@Injectable()
export class ToxiproxyClient {
  private getBaseUrl(): string {
    return (process.env.TOXIPROXY_URL ?? 'http://localhost:8474').replace(/\/+$/, '');
  }

  private get headers(): Record<string, string> {
    return {
      'User-Agent': 'ticketbox-lab',
      'Content-Type': 'application/json',
    };
  }

  async listProxies(): Promise<Record<string, unknown>> {
    return this.requestJson<Record<string, unknown>>('GET', '/proxies');
  }

  async addToxic(proxyName: ToxiproxyName, input: AddToxicInput): Promise<Record<string, unknown>> {
    return this.requestJson<Record<string, unknown>>(
      'POST',
      `/proxies/${encodeURIComponent(proxyName)}/toxics`,
      input,
    );
  }

  async clearToxics(proxyName: ToxiproxyName): Promise<{ proxy: ToxiproxyName; cleared: string[] }> {
    const toxics = await this.requestJson<ToxicEntry[]>(
      'GET',
      `/proxies/${encodeURIComponent(proxyName)}/toxics`,
    );

    const cleared: string[] = [];
    for (const toxic of toxics) {
      await this.requestJson<unknown>(
        'DELETE',
        `/proxies/${encodeURIComponent(proxyName)}/toxics/${encodeURIComponent(toxic.name)}`,
      );
      cleared.push(toxic.name);
    }

    return { proxy: proxyName, cleared };
  }

  private async requestJson<T>(method: string, path: string, body?: unknown): Promise<T> {
    const url = `${this.getBaseUrl()}${path}`;
    let response: Response;
    try {
      response = await fetch(url, {
        method,
        headers: this.headers,
        body: body !== undefined ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(3000),
      });
    } catch (error) {
      throw new DomainError(
        ERROR_CODES.SERVICE_BUSY,
        'Không thể kết nối tới Toxiproxy',
        503,
        { reason: error instanceof Error ? error.message : String(error) },
        { 'Retry-After': '2' },
      );
    }

    if (!response.ok) {
      const errorText = await response.text().catch(() => '');
      throw new DomainError(
        ERROR_CODES.SERVICE_BUSY,
        `Toxiproxy trả về lỗi HTTP ${response.status}`,
        503,
        { status: response.status, body: errorText },
      );
    }

    if (response.status === 204) {
      return undefined as T;
    }

    const text = await response.text();
    if (!text) {
      return undefined as T;
    }

    return JSON.parse(text) as T;
  }
}
