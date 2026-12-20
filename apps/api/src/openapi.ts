const uuid = { type: 'string', format: 'uuid' };
const date = { type: 'string', format: 'date-time' };
const nullableDate = { ...date, nullable: true };
const email = { type: 'string', format: 'email' };
const membershipRole = { type: 'string', enum: ['ADMIN', 'MEMBER'] };
const string = { type: 'string' };
const object = (properties: Record<string, unknown>) => ({ type: 'object', required: Object.keys(properties), properties });
const ref = (name: string) => ({ $ref: `#/components/schemas/${name}` });
const rows = (schema: object) => ({ type: 'array', items: schema });
const json = (schema: object) => ({ 'application/json': { schema } });
const pathId = (name: string) => ({ name, in: 'path', required: true, schema: uuid });
const errors = Object.fromEntries(Object.entries({
  400: 'Invalid request', 401: 'Valid access token required', 403: 'Permission or MFA required',
  404: 'Resource unavailable', 409: 'Conflict with the current resource state', 503: 'Required service unavailable',
}).map(([status, description]) => [status, { description }]));

function operation(summary: string, schema: object, options: {
  created?: boolean; body?: object; params?: string[]; public?: boolean;
} = {}) {
  return {
    summary,
    ...(options.public ? { security: [] } : {}),
    ...(options.params ? { parameters: options.params.map(pathId) } : {}),
    ...(options.body ? { requestBody: { required: true, content: json(options.body) } } : {}),
    responses: { [options.created ? '201' : '200']: { description: 'Success', content: json(schema) }, ...errors },
  };
}

const account = { id: uuid, email, name: { ...string, nullable: true, maxLength: 160 }, patientId: uuid };
const membership = { id: uuid, companyId: uuid, role: membershipRole, joinedAt: date, endedAt: nullableDate };
const invitation = { id: uuid, role: membershipRole, expiresAt: date, consumedAt: nullableDate, revokedAt: nullableDate };
const entry = object({ kind: { ...string, enum: ['ALLERGY', 'CONDITION', 'MEDICATION', 'LAB_RESULT'] }, title: { ...string, maxLength: 180 },
  details: { type: 'object', additionalProperties: { ...string, nullable: true } }, occurredOn: { ...string, format: 'date' } });
entry.required = ['kind', 'title'];
const version = { type: 'integer', minimum: 0 };
const tokenPattern = { ...string, pattern: '^[A-Za-z0-9_-]{43}$' };
const delivery = { ...string, enum: ['email', 'manual'], default: 'email' };
const issuedInvitation = object({ ...invitation, email, token: tokenPattern });
issuedInvitation.required = Object.keys(invitation);
const inviteRequest = object({ email, delivery });
inviteRequest.required = ['email'];
const savedEntry = object({ ...entry.properties, id: uuid, createdAt: date, editedAt: nullableDate, archivedAt: nullableDate, version,
  documentId: { ...uuid, nullable: true }, occurredOn: nullableDate });
const entryEdit = object({ ...entry.properties, version });
entryEdit.required = [...entry.required, 'version'];
const count = { type: 'integer', minimum: 0 };
const totals = { type: 'object', additionalProperties: count };
const eventItem = object({ id: uuid, action: string, createdAt: date });
const supportKind = { ...string, enum: ['HELP', 'CORRECTION', 'DELETION'] };
const supportStatus = { ...string, enum: ['OPEN', 'IN_PROGRESS', 'RESOLVED'] };
const supportInput = { kind: supportKind, message: { ...string, minLength: 1, maxLength: 1000 } };
const supportRequest = { id: uuid, ...supportInput, status: supportStatus, createdAt: date };
const platformAccount = object({ id: uuid, email, displayName: { ...string, nullable: true },
  platformRole: { ...string, enum: ['USER', 'OPERATOR'] }, disabledAt: nullableDate, createdAt: date });
const taskKind = { ...string, enum: ['APPOINTMENT', 'FOLLOW_UP', 'DOCUMENT', 'OTHER'] };
const doctorAssignment = object({ doctorId: uuid, patientId: uuid, assignedAt: date, revokedAt: nullableDate });
const messageInput = object({ message: { ...string, minLength: 1, maxLength: 2000 } });
const doctorMessage = object({ id: uuid, doctorId: uuid, patientId: uuid, message: string, createdAt: date });
const supportMessage = object({ id: uuid, requestId: uuid, authorId: uuid, message: string, createdAt: date });
const taskInput = { kind: taskKind, title: { ...string, minLength: 1, maxLength: 180 }, dueAt: date };
const task = object({ id: uuid, ...taskInput, completedAt: nullableDate });
const branding = { portalLabel: { ...string, nullable: true, maxLength: 100 }, supportEmail: { ...email, nullable: true },
  accentColor: { ...string, nullable: true, pattern: '^#[0-9a-fA-F]{6}$' } };
const brandedCompany = object({ id: uuid, name: string, ...branding });
const summary = object({ name: { ...string, nullable: true }, entries: rows(object({ kind: string, title: string,
  dose: { ...string, nullable: true }, reviewedAt: date, source: string })) });
const card = { type: 'object', required: ['active'], properties: { active: { type: 'boolean' }, url: { ...string, format: 'uri' }, summary, publishedAt: date } };
const processingProvider = { ...string, enum: ['manual', 'local', 'openai', 'claude'] };
const document = object({ id: uuid, kind: { ...string, enum: ['PRESCRIPTION', 'LAB_REPORT'] }, status: string, version, createdAt: date,
  draft: { type: 'object', nullable: true }, provider: { ...string, nullable: true },
  requestedProvider: { ...string, enum: [...processingProvider.enum, 'mock', null], nullable: true } });
const emergencySelection = object({ ids: { ...rows(uuid), minItems: 1, maxItems: 20, uniqueItems: true }, versions: { ...rows(version), maxItems: 20 }, name: { ...string, maxLength: 120 },
  consent: { type: 'boolean', enum: [true] }, rotate: { type: 'boolean' } });
emergencySelection.required = ['ids', 'consent'];

export const openApi = {
  openapi: '3.0.3',
  info: { title: 'Medical Insurance Portal API', version: '0.1.0' },
  servers: [{ url: '/v1' }],
  security: [{ oidcBearer: [] }],
  components: {
    securitySchemes: { oidcBearer: { type: 'http', scheme: 'bearer', bearerFormat: 'JWT' } },
    schemas: {
      Account: object(account),
      Company: object({ id: uuid, name: string, status: { type: 'string', enum: ['PENDING', 'ACTIVE'] }, createdAt: date, activatedAt: nullableDate }),
      Membership: object(membership),
      Invitation: object(invitation),
    },
  },
  paths: {
    '/me/devices': { post: operation('Register or refresh a device for this account', object({ installationId: uuid, platform: string, lastSeen: date }), { created: true, body: object({ installationId: uuid, token: string, platform: { ...string, enum: ['android', 'ios', 'web'] } }) }) },
    '/me/devices/{installationId}': { delete: operation('Unregister an owned installation', object({ removed: { type: 'boolean' } }), { params: ['installationId'] }) },
    '/me/notification-preferences': { get: operation('List notification preferences', rows(object({ type: string, enabled: { type: 'boolean' } }))), post: operation('Update a notification category preference', object({ type: string, enabled: { type: 'boolean' } }), { created: true, body: object({ type: string, enabled: { type: 'boolean' } }) }) },
    '/me/notifications': { get: operation('List owned notifications', rows(object({ id: uuid, type: string, resourceId: uuid, availableAt: date, readAt: nullableDate }))) },
    '/me/notifications/{id}': { get: operation('Resolve an owned notification', object({ id: uuid, type: string, resourceId: uuid, availableAt: date, readAt: nullableDate }), { params: ['id'] }) },
    '/me/notifications/{id}/read': { post: operation('Mark an owned notification read', object({ id: uuid, type: string, resourceId: uuid, availableAt: date, readAt: nullableDate }), { params: ['id'], created: true }) },
    '/operations/doctors/{doctorId}/state': { post: operation('Enable or disable an existing doctor with recent operator MFA', object({ userId: uuid, enabled: { type: 'boolean' } }), { params: ['doctorId'], body: object({ enabled: { type: 'boolean' } }), created: true }) },
    '/operations/doctors/{doctorId}/patients/{patientId}/state': { post: operation('Assign or revoke a patient with recent operator MFA', doctorAssignment, { params: ['doctorId', 'patientId'], body: object({ active: { type: 'boolean' } }), created: true }) },
    '/doctor/patients': { get: operation('List active assignments for the authenticated doctor with MFA', rows(doctorAssignment)) },
    '/doctor/patients/{patientId}/documents': { get: operation('List documents for an assigned patient', rows(object({ id: uuid, kind: string, status: string, version, draft: { type: 'object', nullable: true }, createdAt: date })), { params: ['patientId'] }) },
    '/doctor/patients/{patientId}/documents/{id}/image': { get: { summary: 'Read an assigned patient document image', parameters: ['patientId', 'id'].map(pathId), responses: { 200: { description: 'Document image', content: { 'image/jpeg': { schema: { type: 'string', format: 'binary' } } } }, ...errors } } },
    '/doctor/patients/{patientId}/documents/{id}/approve': { post: operation('Approve a document for an assigned patient', document, { params: ['patientId', 'id'], created: true, body: object({ version, rows: rows(entry) }) }) },
    '/doctor/patients/{patientId}/documents/{id}/reject': { post: operation('Reject a document for an assigned patient', document, { params: ['patientId', 'id'], created: true, body: object({ version }) }) },
    '/doctor/patients/{patientId}/messages': { post: operation('Reply to an assigned patient', doctorMessage, { params: ['patientId'], created: true, body: messageInput }) },
    '/me/doctor-messages': { get: operation('List replies addressed to the patient', rows(doctorMessage)) },
    '/me/support/{id}/messages': { get: operation('Read replies to an owned support request', rows(supportMessage), { params: ['id'] }) },
    '/operations/support/{id}/messages': { get: operation('Read support replies as an operator', rows(supportMessage), { params: ['id'] }), post: operation('Reply to a support request', supportMessage, { params: ['id'], created: true, body: messageInput }) },
    '/health': { get: operation('API and database readiness', object({ status: { type: 'string', enum: ['ok'] } }), { public: true }) },
    '/auth/login': { get: { summary: 'Begin browser OIDC and PKCE sign-in', security: [], responses: { 302: { description: 'Redirect to the identity provider' }, ...errors },
      parameters: [{ name: 'mode', in: 'query', schema: { ...string, enum: ['individual', 'company', 'operations'] } },
        { name: 'stepup', in: 'query', schema: { ...string, enum: ['1'] } }] } },
    '/auth/options': { get: operation('List enabled alternate sign-in methods', object({ google: { type: 'boolean' } }), { public: true }) },
    '/auth/register': { get: { summary: 'Begin individual self-registration with the identity provider', security: [], responses: { 302: { description: 'Redirect to the registration form' }, ...errors } } },
    '/auth/recover': { get: { summary: 'Begin email-based password recovery with Keycloak', security: [], responses: { 302: { description: 'Redirect to the password recovery form' }, ...errors } } },
    '/auth/google': { get: { summary: 'Begin individual sign-in using Google through Keycloak', security: [], responses: { 302: { description: 'Redirect to the identity provider' }, ...errors } } },
    '/auth/callback': { get: { summary: 'Complete browser OIDC and set the session cookie', security: [], responses: { 302: { description: 'Redirect to the portal' }, ...errors } } },
    '/auth/logout': { post: operation('Clear the browser session', object({ signedOut: { type: 'boolean' } }), { created: true }) },
    '/auth/password': { get: { summary: 'Re-authenticate and change the password in Keycloak', security: [], responses: { 302: { description: 'Redirect to the identity provider' }, ...errors } } },
    '/auth/sessions': { get: { summary: 'Open the identity provider session console', security: [], responses: { 302: { description: 'Redirect to account security' }, ...errors } } },
    '/individuals/register': { post: operation('Register a verified individual', ref('Account'), { created: true }) },
    '/me': { get: operation('Get the current individual and active membership', object({ ...account,
      membership: { ...object({ id: uuid, companyId: uuid, joinedAt: date, company: object({ name: string, ...branding }) }), nullable: true },
    })) },
    '/company-requests': {
      get: operation('List your company requests', rows(ref('Company'))),
      post: operation('Request company registration', ref('Company'), { created: true, body: object({ name: { ...string, minLength: 2, maxLength: 120 } }) }),
    },
    '/me/account': { post: operation('Change the portal display name', object({ displayName: string }),
      { body: object({ displayName: { ...string, maxLength: 80 } }), created: true }) },
    '/me/support': {
      get: operation('List your support and data requests', rows(object(supportRequest))),
      post: operation('Submit a support or data request for review', object(supportRequest), { body: object(supportInput), created: true }),
    },
    '/operations/accounts': { get: { ...operation('Find platform accounts with operator MFA', rows(platformAccount)),
      parameters: [{ name: 'q', in: 'query', schema: { ...string, maxLength: 120 } }] } },
    '/operations/accounts/{id}/state': { post: operation('Suspend or reactivate a user account with recent operator MFA', platformAccount,
      { params: ['id'], body: object({ disabled: { type: 'boolean' } }), created: true }) },
    '/operations/support': { get: operation('List requests for operators', rows(object({ ...supportRequest, user: object({ email }) }))) },
    '/operations/support/{id}/state': { post: operation('Change request status with recent operator MFA', object(supportRequest),
      { params: ['id'], body: object({ status: supportStatus }), created: true }) },
    '/operations/activity': { get: operation('List administrative events', rows(object({ ...eventItem.properties, actorId: uuid, resourceId: uuid }))) },
    '/operations/company-requests': { get: operation('List company requests and companies still waiting for an administrator', rows(ref('Company'))) },
    '/operations/companies/{companyId}/activate': { post: { ...operation('Activate a company and invite its first admin', issuedInvitation, { created: true, params: ['companyId'] }),
      requestBody: { required: false, content: json({ type: 'object', properties: { delivery } }) } } },
    '/company-workspace': { get: operation('List companies you administer', rows(object({ ...membership, company: ref('Company') }))) },
    '/companies/{companyId}/overview': { get: operation('Company membership metrics and administrative activity',
      object({ company: brandedCompany, active: count, ended: count, pending: count, activity: rows(eventItem) }), { params: ['companyId'] }) },
    '/companies/{companyId}/settings': { post: operation('Replace company branding and support settings with recent MFA', brandedCompany,
      { params: ['companyId'], body: { type: 'object', properties: branding }, created: true }) },
    '/companies/{companyId}/memberships': { get: operation('List company members', rows(object({ ...membership, user: object({ email }) })), { params: ['companyId'] }) },
    '/companies/{companyId}/invitations': {
      get: operation('List company member invitations', rows(object({ ...invitation, email })), { params: ['companyId'] }),
      post: operation('Issue a member invitation by email or return a one-time code with recent MFA', issuedInvitation, { params: ['companyId'], created: true, body: inviteRequest }),
    },
    '/companies/{companyId}/invitations/{invitationId}/revoke': { post: operation('Revoke a pending member invitation', ref('Invitation'),
      { params: ['companyId', 'invitationId'], created: true }) },
    '/invitations/accept': { post: operation('Accept your verified email invitation', ref('Membership'), {
      created: true, body: object({ token: { ...string, pattern: '^[A-Za-z0-9_-]{43}$' } }),
    }) },
    '/companies/{companyId}/memberships/{membershipId}/end': { post: operation('End a membership in your company', ref('Membership'), { params: ['companyId', 'membershipId'], created: true }) },
    '/me/medical-entries': {
      get: { ...operation('Read private timeline or archive', object({ items: rows(savedEntry), next: { ...uuid, nullable: true } })),
        parameters: [{ name: 'after', in: 'query', schema: uuid }, { name: 'q', in: 'query', schema: { ...string, maxLength: 120 } },
          { name: 'kind', in: 'query', schema: entry.properties.kind }, { name: 'archived', in: 'query', schema: { ...string, enum: ['1'] } }] },
      post: operation('Add a self-reported entry', savedEntry, { body: entry, created: true }),
    },
    '/me/medical-entries/{id}/edit': { post: operation('Correct an active entry with version checking', savedEntry,
      { params: ['id'], body: entryEdit, created: true }) },
    '/me/medical-entries/{id}/archive': { post: operation('Archive or restore an entry with version checking', savedEntry,
      { params: ['id'], body: object({ version, archived: { type: 'boolean' } }), created: true }) },
    '/me/medical-entries/export': { post: operation('Download own approved timeline after recent MFA', object({ exportedAt: date,
      entries: rows(savedEntry) }), { created: true }) },
    '/me/overview': { get: operation('Counts for the individual dashboard', object({ entries: totals, documents: totals, openTasks: count })) },
    '/me/activity': { get: operation('My recent account actions and emergency summary opens', rows(eventItem)) },
    '/me/tasks': { get: operation('Private appointment and follow-up lists', object({ open: rows(task), completed: rows(task) })),
      post: operation('Create a private appointment or follow-up', task, { body: object(taskInput), created: true }) },
    '/me/tasks/{id}/state': { post: operation('Complete or reopen a private follow-up', task, {
      params: ['id'], body: object({ completed: { type: 'boolean' } }), created: true,
    }) },
    '/me/documents/processing-options': { get: operation('List the processing options enabled for private uploads',
      object({ providers: rows(processingProvider) })) },
    '/me/documents': {
      get: operation('List private documents and extraction drafts', rows(document)),
      post: { ...operation('Upload a prescription or lab image', document, { created: true }),
        parameters: [{ name: 'kind', in: 'query', required: true, schema: { ...string, enum: ['PRESCRIPTION', 'LAB_REPORT'] } },
          { name: 'provider', in: 'query', schema: processingProvider },
          { name: 'consent', in: 'query', description: 'Required when provider is OpenAI or Claude. Authorizes external processing of this image.',
            schema: { ...string, enum: ['1'] } }],
        requestBody: { required: true, content: { 'image/jpeg': { schema: { ...string, format: 'binary' } }, 'image/png': { schema: { ...string, format: 'binary' } } } } },
    },
    '/me/documents/{id}/image': { get: { ...operation('Read a verified private source image', string, { params: ['id'] }), responses: {
      200: { description: 'Verified JPEG image', content: { 'image/jpeg': { schema: { ...string, format: 'binary' } } } }, ...errors,
    } } },
    '/me/extractions/{id}/approve': { post: operation('Approve corrected extracted entries', document, {
      params: ['id'], created: true, body: object({ version, rows: { ...rows(entry), minItems: 1, maxItems: 16 } }),
    }) },
    '/me/extractions/{id}/reject': { post: operation('Reject the current extraction draft', document, { params: ['id'], created: true, body: object({ version }) }) },
    '/me/emergency': {
      get: operation('Read the current printable emergency card', card),
      post: operation('Publish or rotate a consented emergency card with recent MFA', card, { created: true, body: emergencySelection }),
    },
    '/me/emergency/entries': { get: { ...operation('Search and page through eligible private emergency choices',
      object({ items: rows(savedEntry), next: { ...uuid, nullable: true } })),
      parameters: [{ name: 'after', in: 'query', schema: uuid }, { name: 'q', in: 'query', schema: { ...string, maxLength: 120 } }] } },
    '/me/emergency/revoke': { post: operation('Immediately revoke the emergency link', card, { created: true }) },
    '/emergency/lookup': { post: operation('Open just the consented emergency summary', object({ summary, publishedAt: date }), {
      public: true, created: true, body: object({ token: tokenPattern }),
    }) },
  },
};
