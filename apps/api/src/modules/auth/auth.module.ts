import { Module } from '@nestjs/common';
import { AuthGuard } from './api/auth.guard.js';
import { JwtTokenService } from './application/jwt-token.service.js';

@Module({
  providers: [JwtTokenService, AuthGuard],
  exports: [JwtTokenService, AuthGuard],
})
export class AuthModule {}
