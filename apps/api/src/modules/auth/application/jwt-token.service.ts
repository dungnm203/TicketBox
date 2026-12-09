import { Injectable } from '@nestjs/common';
import { ERROR_CODES } from '@ticketbox/contracts';
import { jwtVerify, SignJWT } from 'jose';
import { DomainError } from '../../../common/errors/domain.error.js';
import type { AuthenticatedUser, UserRole } from '../domain/authenticated-user.js';

const VALID_ROLES = new Set<UserRole>(['customer', 'admin', 'ops']);
const POSITIVE_INT_PATTERN = /^\d+$/;

function isUserRole(value: unknown): value is UserRole {
  return typeof value === 'string' && VALID_ROLES.has(value as UserRole);
}

@Injectable()
export class JwtTokenService {
  private getSecretKey(): Uint8Array {
    const raw = process.env.JWT_SECRET?.trim();
    if (!raw) {
      throw new DomainError(
        ERROR_CODES.UNAUTHENTICATED,
        'Thiếu cấu hình xác thực JWT',
        401,
      );
    }
    return new TextEncoder().encode(raw);
  }

  async signAccessToken(user: AuthenticatedUser, expiresIn = '1h'): Promise<string> {
    const secret = this.getSecretKey();
    return new SignJWT({ role: user.role })
      .setProtectedHeader({ alg: 'HS256' })
      .setSubject(user.userId.toString())
      .setIssuedAt()
      .setExpirationTime(expiresIn)
      .sign(secret);
  }

  async verifyAccessToken(token: string): Promise<AuthenticatedUser> {
    const secret = this.getSecretKey();
    try {
      const { payload } = await jwtVerify(token, secret, { algorithms: ['HS256'] });
      const sub = payload.sub;
      if (typeof sub !== 'string' || !POSITIVE_INT_PATTERN.test(sub)) {
        throw new DomainError(ERROR_CODES.UNAUTHENTICATED, 'Token thiếu định danh hợp lệ', 401);
      }

      const userId = BigInt(sub);
      if (userId <= 0n) {
        throw new DomainError(ERROR_CODES.UNAUTHENTICATED, 'Token thiếu định danh hợp lệ', 401);
      }

      const rawRole = payload['role'];
      if (rawRole !== undefined && !isUserRole(rawRole)) {
        throw new DomainError(ERROR_CODES.UNAUTHENTICATED, 'Vai trò trong token không hợp lệ', 401);
      }

      return {
        userId,
        role: rawRole ?? 'customer',
      };
    } catch (error) {
      if (error instanceof DomainError) {
        throw error;
      }
      throw new DomainError(
        ERROR_CODES.UNAUTHENTICATED,
        'Token xác thực không hợp lệ hoặc đã hết hạn',
        401,
      );
    }
  }
}
