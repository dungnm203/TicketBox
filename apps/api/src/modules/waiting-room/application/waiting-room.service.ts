import { randomUUID } from 'node:crypto';
import { Inject, Injectable } from '@nestjs/common';
import { ERROR_CODES, REDIS_KEYS } from '@ticketbox/contracts';
import { jwtVerify, SignJWT } from 'jose';
import { apiLogger } from '../../../common/context/logger.js';
import { DomainError } from '../../../common/errors/domain.error.js';
import { MetricsService } from '../../../common/metrics/metrics.service.js';
import { RedisService } from '../../../common/redis/redis.service.js';
import type {
  WaitingRoomJoinResponse,
  WaitingRoomStatusResponse,
} from '../domain/waiting-room.types.js';

const DEFAULT_ADMIT_WINDOW = 100;
const ADMISSION_TTL_SECONDS = 300;
const JTI_CONSUME_TTL_SECONDS = 600;

function parsePositiveInt(raw: string | undefined, fallback: number): number {
  const parsed = Number.parseInt(raw ?? '', 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

@Injectable()
export class WaitingRoomService {
  constructor(
    @Inject(RedisService) private readonly redisService: RedisService,
    @Inject(MetricsService) private readonly metricsService: MetricsService,
  ) {}

  async joinQueue(eventPublicId: string, userId: bigint): Promise<WaitingRoomJoinResponse> {
    const batchSize = parsePositiveInt(process.env.WR_ADMIT_WINDOW, DEFAULT_ADMIT_WINDOW);
    const queueKey = REDIS_KEYS.waitingRoomQueue(eventPublicId);
    const member = userId.toString();

    try {
      const client = await this.redisService.ensureConnected();
      await client.zadd(queueKey, 'NX', Date.now(), member);
      const rank = await client.zrank(queueKey, member);
      const position = rank !== null ? rank + 1 : 1;
      const estimatedWaitSeconds = Math.max(0, Math.ceil((position / batchSize) * 5));
      return {
        position,
        estimatedWaitSeconds,
      };
    } catch (error) {
      this.metricsService.recordRedisFallback('ap', 'waiting_room_join_fallback');
      apiLogger.warn(
        {
          eventId: eventPublicId,
          userId: member,
          err: error instanceof Error ? error.message : String(error),
        },
        'Redis unavailable during waiting-room join; returning degraded response',
      );
      return {
        position: 1,
        estimatedWaitSeconds: 0,
        degraded: true,
      };
    }
  }

  async getStatus(eventPublicId: string, userId: bigint): Promise<WaitingRoomStatusResponse> {
    const admissionWindow = parsePositiveInt(process.env.WR_ADMIT_WINDOW, DEFAULT_ADMIT_WINDOW);
    const queueKey = REDIS_KEYS.waitingRoomQueue(eventPublicId);
    const member = userId.toString();

    try {
      const client = await this.redisService.ensureConnected();
      const rank = await client.zrank(queueKey, member);
      if (rank === null) {
        return {
          status: 'waiting',
          position: null,
        };
      }

      if (rank < admissionWindow) {
        const jti = randomUUID();
        const expiresAt = new Date(Date.now() + ADMISSION_TTL_SECONDS * 1000).toISOString();
        const admissionToken = await new SignJWT({
          eventId: eventPublicId,
          typ: 'wr_admission',
        })
          .setProtectedHeader({ alg: 'HS256' })
          .setSubject(member)
          .setJti(jti)
          .setIssuedAt()
          .setExpirationTime(`${ADMISSION_TTL_SECONDS}s`)
          .sign(this.getSecretKey());

        await client.zrem(queueKey, member);
        return {
          status: 'admitted',
          admissionToken,
          expiresAt,
        };
      }

      return {
        status: 'waiting',
        position: rank + 1,
      };
    } catch (error) {
      if (error instanceof DomainError) {
        throw error;
      }
      this.metricsService.recordRedisFallback('ap', 'waiting_room_status_fallback');
      apiLogger.warn(
        {
          eventId: eventPublicId,
          userId: member,
          err: error instanceof Error ? error.message : String(error),
        },
        'Redis unavailable during waiting-room status check; returning degraded response',
      );
      return {
        status: 'waiting',
        position: null,
        degraded: true,
      };
    }
  }

  async verifyAndConsumeAdmissionToken(
    token: string | undefined,
    userId: bigint,
    eventPublicId: string,
  ): Promise<void> {
    if (!token || token.trim().length === 0) {
      throw new DomainError(
        ERROR_CODES.ADMISSION_REQUIRED,
        'Cần vé vào phòng chờ hợp lệ để đặt vé sự kiện này',
        403,
      );
    }

    let jti: string;
    try {
      const { payload } = await jwtVerify(token.trim(), this.getSecretKey(), {
        algorithms: ['HS256'],
      });

      const sub = payload.sub;
      const tokenEventId = payload['eventId'];
      const typ = payload['typ'];
      const tokenJti = payload.jti;

      if (
        sub !== userId.toString() ||
        tokenEventId !== eventPublicId ||
        typ !== 'wr_admission' ||
        typeof tokenJti !== 'string' ||
        tokenJti.trim().length === 0
      ) {
        throw new DomainError(
          ERROR_CODES.ADMISSION_REQUIRED,
          'Admission token không hợp lệ cho sự kiện hoặc người dùng này',
          403,
        );
      }

      jti = tokenJti.trim();
    } catch (error) {
      if (error instanceof DomainError) {
        throw error;
      }
      throw new DomainError(
        ERROR_CODES.ADMISSION_REQUIRED,
        'Admission token không hợp lệ hoặc đã hết hạn',
        403,
      );
    }

    const jtiKey = REDIS_KEYS.waitingRoomJti(jti);
    let setResult: string | null;
    try {
      const client = await this.redisService.ensureConnected();
      setResult = await client.set(jtiKey, '1', 'EX', JTI_CONSUME_TTL_SECONDS, 'NX');
    } catch (error) {
      this.metricsService.recordRedisFallback('cp', 'waiting_room_jti_fallback');
      apiLogger.warn(
        {
          eventId: eventPublicId,
          userId: userId.toString(),
          jti,
          err: error instanceof Error ? error.message : String(error),
        },
        'Redis unavailable for waiting-room JTI consumption; allowing verified JWT',
      );
      return;
    }

    if (setResult !== 'OK') {
      throw new DomainError(
        ERROR_CODES.ADMISSION_REQUIRED,
        'Admission token đã được sử dụng',
        403,
      );
    }
  }

  private getSecretKey(): Uint8Array {
    const raw = process.env.WR_JWT_SECRET?.trim() || process.env.JWT_SECRET?.trim();
    if (!raw) {
      throw new DomainError(
        ERROR_CODES.ADMISSION_REQUIRED,
        'Thiếu cấu hình khóa JWT cho phòng chờ',
        403,
      );
    }
    return new TextEncoder().encode(raw);
  }
}
