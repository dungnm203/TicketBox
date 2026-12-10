import { Body, Controller, Delete, Get, HttpCode, HttpStatus, Inject, Param, Post } from '@nestjs/common';
import {
  AddToxicSchema,
  ToxiproxyNameSchema,
  type AddToxicInput,
  type ToxiproxyName,
} from '@ticketbox/contracts';
import { ZodPipe } from '../../../common/pipes/zod.pipe.js';
import { RequireRoles } from '../../auth/api/auth.decorators.js';
import { ToxiproxyClient } from '../application/toxiproxy.client.js';

@Controller('lab/chaos')
@RequireRoles('ops', 'admin')
export class LabChaosController {
  constructor(@Inject(ToxiproxyClient) private readonly toxiproxyClient: ToxiproxyClient) {}

  @Get('proxies')
  listProxies() {
    return this.toxiproxyClient.listProxies();
  }

  @Post('proxies/:name/toxics')
  @HttpCode(HttpStatus.OK)
  addToxic(
    @Param('name', new ZodPipe(ToxiproxyNameSchema)) name: ToxiproxyName,
    @Body(new ZodPipe(AddToxicSchema)) body: AddToxicInput,
  ) {
    return this.toxiproxyClient.addToxic(name, body);
  }

  @Delete('proxies/:name/toxics')
  @HttpCode(HttpStatus.OK)
  clearToxics(@Param('name', new ZodPipe(ToxiproxyNameSchema)) name: ToxiproxyName) {
    return this.toxiproxyClient.clearToxics(name);
  }
}
