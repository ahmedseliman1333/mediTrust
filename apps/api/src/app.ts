import { randomUUID } from 'node:crypto';
import {
  Body, ConflictException, Controller, Get, Header, Module, Param,
  ParseUUIDPipe, Post, UseGuards,
} from '@nestjs/common';
import { Transform } from 'class-transformer';
import { IsEmail, IsIn, IsOptional, IsString, Length, Matches, MaxLength } from 'class-validator';
import { Accounts, CurrentIdentity, OidcGuard, type Identity } from './auth.js';
import { Companies, InvitationsMail } from './companies.js';
import { Db } from './db.js';
import { Emergency } from './emergency.js';
import { EmergencyController, MedicalController } from './medical.controller.js';
import { PatientData } from './patient-data.js';
import { BrowserAuth } from './web-auth.js';
import { openApi } from './openapi.js';
import { AccountController } from './account.controller.js';
import { DoctorController } from './doctor.controller.js';
import { NotificationsController } from './notifications.controller.js';

const trim = ({ value }: { value: unknown }) => typeof value === 'string' ? value.trim() : value;

class CompanyRequest {
  @Transform(trim)
  @IsString()
  @Length(2, 120)
  @Matches(/^[^\p{C}]+$/u)
  name!: string;
}

class InviteDelivery {
  @IsOptional() @IsIn(['email', 'manual']) delivery?: 'email' | 'manual';
}

class InviteMember extends InviteDelivery {
  @Transform(({ value }) => typeof value === 'string' ? value.trim().toLowerCase() : value)
  @IsEmail()
  @MaxLength(254)
  email!: string;
}

class AcceptInvitation {
  @IsString()
  @Matches(/^[A-Za-z0-9_-]{43}$/)
  token!: string;
}

class CompanySettings {
  @Transform(trim) @IsOptional() @IsString() @MaxLength(100) @Matches(/^[^\p{C}]*$/u) portalLabel?: string;
  @Transform(trim) @IsOptional() @IsEmail() @MaxLength(254) supportEmail?: string;
  @IsOptional() @IsString() @Matches(/^#[0-9a-f]{6}$/i) accentColor?: string;
}

@Controller()
export class PublicController {
  constructor(private readonly db: Db) {}

  @Get('health')
  async health() {
    await this.db.$queryRaw`SELECT 1`;
    return { status: 'ok' };
  }

  @Get('openapi.json')
  @Header('Content-Type', 'application/json')
  contract() {
    return openApi;
  }
}

@UseGuards(OidcGuard)
@Controller()
export class PortalController {
  constructor(private readonly db: Db, private readonly accounts: Accounts, private readonly companies: Companies) {}

  @Post('individuals/register')
  async register(@CurrentIdentity() identity: Identity) {
    return this.db.$transaction(async (tx) => {
      await tx.$executeRaw`INSERT INTO "User" (id, subject, email)
        VALUES (${randomUUID()}::uuid, ${identity.subject}, ${identity.email}) ON CONFLICT DO NOTHING`;
      const user = await tx.user.findUnique({ where: { subject: identity.subject } });
      if (!user || user.email !== identity.email) throw new ConflictException('Identity requires verification by support');
      this.accounts.requireActive(user, identity);
      await tx.patientProfile.createMany({ data: [{ userId: user.id }], skipDuplicates: true });
      const profile = await tx.patientProfile.findUniqueOrThrow({ where: { userId: user.id }, select: { id: true } });
      return { id: user.id, email: user.email, name: user.displayName ?? identity.name, patientId: profile.id };
    });
  }

  @Get('me')
  async me(@CurrentIdentity() identity: Identity) {
    const user = await this.accounts.current(identity);
    const profile = await this.db.patientProfile.findUniqueOrThrow({ where: { userId: user.id }, select: { id: true } });
    const membership = await this.db.membership.findFirst({
      where: { userId: user.id, role: 'MEMBER', endedAt: null, company: { status: 'ACTIVE' } },
      select: { id: true, companyId: true, joinedAt: true, company: { select: { name: true, portalLabel: true, supportEmail: true, accentColor: true } } },
    });
    return { id: user.id, email: user.email, name: user.displayName ?? identity.name, patientId: profile.id, membership };
  }

  @Post('company-requests')
  async request(@CurrentIdentity() identity: Identity, @Body() body: CompanyRequest) {
    return this.companies.register(await this.accounts.current(identity), body.name);
  }

  @Get('company-requests')
  async requests(@CurrentIdentity() identity: Identity) {
    return this.companies.requests(await this.accounts.current(identity));
  }

  @Get('operations/company-requests')
  async queue(@CurrentIdentity() identity: Identity) {
    return this.companies.queue(await this.accounts.current(identity), identity);
  }

  @Post('operations/companies/:companyId/activate')
  async activate(@CurrentIdentity() identity: Identity, @Param('companyId', ParseUUIDPipe) companyId: string, @Body() body?: InviteDelivery) {
    return this.companies.activate(await this.accounts.current(identity), identity, companyId, body?.delivery === 'manual');
  }

  @Get('company-workspace')
  async workspace(@CurrentIdentity() identity: Identity) {
    return this.companies.workspace(await this.accounts.current(identity), identity);
  }

  @Get('companies/:companyId/overview')
  async companyOverview(@CurrentIdentity() identity: Identity, @Param('companyId', ParseUUIDPipe) companyId: string) {
    return this.companies.overview(await this.accounts.current(identity), identity, companyId);
  }

  @Post('companies/:companyId/settings')
  async companySettings(@CurrentIdentity() identity: Identity, @Param('companyId', ParseUUIDPipe) companyId: string, @Body() dto: CompanySettings) {
    return this.companies.settings(await this.accounts.current(identity), identity, companyId, {
      portalLabel: dto.portalLabel || null, supportEmail: dto.supportEmail || null, accentColor: dto.accentColor || null,
    });
  }

  @Get('companies/:companyId/memberships')
  async members(@CurrentIdentity() identity: Identity, @Param('companyId', ParseUUIDPipe) companyId: string) {
    return this.companies.members(await this.accounts.current(identity), identity, companyId);
  }

  @Get('companies/:companyId/invitations')
  async invitations(@CurrentIdentity() identity: Identity, @Param('companyId', ParseUUIDPipe) companyId: string) {
    return this.companies.invitations(await this.accounts.current(identity), identity, companyId);
  }

  @Post('companies/:companyId/invitations')
  async invite(@CurrentIdentity() identity: Identity, @Param('companyId', ParseUUIDPipe) companyId: string, @Body() body: InviteMember) {
    return this.companies.invite(await this.accounts.current(identity), identity, companyId, body.email, body.delivery === 'manual');
  }

  @Post('companies/:companyId/invitations/:invitationId/revoke')
  async revokeInvitation(@CurrentIdentity() identity: Identity, @Param('companyId', ParseUUIDPipe) companyId: string,
    @Param('invitationId', ParseUUIDPipe) invitationId: string) {
    return this.companies.revokeInvitation(await this.accounts.current(identity), identity, companyId, invitationId);
  }

  @Post('invitations/accept')
  async accept(@CurrentIdentity() identity: Identity, @Body() body: AcceptInvitation) {
    return this.companies.accept(await this.accounts.current(identity), identity, body.token);
  }

  @Post('companies/:companyId/memberships/:membershipId/end')
  async end(
    @CurrentIdentity() identity: Identity,
    @Param('companyId', ParseUUIDPipe) companyId: string,
    @Param('membershipId', ParseUUIDPipe) membershipId: string,
  ) {
    return this.companies.endMembership(await this.accounts.current(identity), identity, companyId, membershipId);
  }
}

@Module({ controllers: [PublicController, PortalController, MedicalController, EmergencyController, BrowserAuth, AccountController, DoctorController, NotificationsController],
  providers: [Db, Accounts, OidcGuard, Companies, InvitationsMail, PatientData, Emergency] })
export class AppModule {}
