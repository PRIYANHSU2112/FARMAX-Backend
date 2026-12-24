import { type LookupQuery, lookupQuery, splitIds } from '@farmx/common/lookup';
import { ok, paginated } from '@farmx/common/response';
import { routeDocs } from '@farmx/common/server';
import type { FastifyPluginAsync } from 'fastify';
import Joi from 'joi';

import { at, balance, docOf, id, paise } from '../../docs/shared.js';
import { admin, adminWrite, callerOf } from '../../middleware/guards.js';
import { EXPECTED_VERSION, GSTIN, ID, PAGE, idParams } from '../../middleware/http.js';
import { sendIdempotent } from '../../middleware/idempotency.js';
import { historyDoc } from '../audit/index.js';
import type { AccountQuery, PartyQuery } from './accounts.repository.js';
import {
  ACCOUNT_GROUPS,
  type AccountInput,
  type AccountPatch,
  type PartyInput,
  type PartyPatch,
} from './accounts.service.js';

const PARTY_TYPES = ['VENDOR', 'SUPPLIER', 'PROVIDER', 'DRIVER', 'CUSTOMER', 'OTHER'];
const TYPES = Object.keys(ACCOUNT_GROUPS);
const Q = Joi.string().trim().min(1).max(60);
const BOOL = Joi.boolean();
const NAME = Joi.string().trim().min(2);
const GROUP = Joi.string().valid(...Object.values(ACCOUNT_GROUPS).flat());
const DESCRIPTION = Joi.string().trim().max(300).allow(null);

const V = {
  accounts: { querystring: Joi.object({ type: Joi.string().valid(...TYPES), active: BOOL, q: Q }) },
  createAccount: {
    body: Joi.object({
      code: Joi.string()
        .pattern(/^[1-6]\d{3,5}$/)
        .required()
        .messages({ 'string.pattern.base': '"code" must be 4–6 digits and start with 1–6' }),
      name: NAME.max(80).required(),
      groupName: GROUP.required(),
      partyType: Joi.string().valid('VENDOR', 'SUPPLIER', 'PROVIDER', 'DRIVER').allow(null),
      gstinRequired: BOOL,
      description: DESCRIPTION,
    }),
  },
  patchAccount: {
    ...idParams,
    body: Joi.object({
      expectedVersion: EXPECTED_VERSION,
      name: NAME.max(80),
      groupName: GROUP,
      description: DESCRIPTION,
      active: BOOL,
    }).min(2),
  },
  parties: {
    querystring: Joi.object({
      ...PAGE,
      type: Joi.string().valid(...PARTY_TYPES),
      active: BOOL,
      relatedParty: BOOL,
      q: Q,
    }),
  },
  createParty: {
    body: Joi.object({
      type: Joi.string()
        .valid(...PARTY_TYPES)
        .required(),
      name: NAME.max(160).required(),
      refId: ID.allow(null),
      gstin: GSTIN.allow(null),
      relatedParty: BOOL,
    }),
  },
  patchParty: {
    ...idParams,
    body: Joi.object({
      expectedVersion: EXPECTED_VERSION,
      name: NAME.max(160),
      refId: ID,
      gstin: GSTIN.allow(null),
      relatedParty: BOOL,
      active: BOOL,
    }).min(2),
  },
};

const account = {
  id,
  code: Joi.string(),
  name: Joi.string(),
  type: Joi.string().valid(...TYPES),
  groupName: Joi.string(),
  systemKey: Joi.string().allow(null),
  system: Joi.boolean().description('the system posts to it: name, heading and use are fixed'),
  partyType: Joi.string().allow(null).description('every line must name a party of this type'),
  gstinRequired: Joi.boolean().description('every line must name a GSTIN'),
  description: Joi.string().allow(null),
  active: Joi.boolean(),
  balancePaise: balance,
  version: Joi.number().integer(),
  createdAt: at,
  updatedAt: at,
};
const accountDetail = Joi.object({
  ...account,
  months: Joi.array().items(
    Joi.object({ period: Joi.string(), debitPaise: paise, creditPaise: paise }),
  ),
  history: historyDoc,
}).meta({ className: 'AccountingAccountDetail' });
const party = {
  id,
  type: Joi.string().valid(...PARTY_TYPES),
  refId: id.allow(null).description('id in the owning service; null = typed in by finance'),
  name: Joi.string(),
  gstin: Joi.string().allow(null),
  relatedParty: Joi.boolean(),
  active: Joi.boolean(),
  version: Joi.number().integer(),
  createdAt: at,
  updatedAt: at,
};
const partyDetail = Joi.object({
  ...party,
  balances: Joi.array().items(
    Joi.object({
      accountId: id,
      accountCode: Joi.string(),
      accountName: Joi.string(),
      debitPaise: paise,
      creditPaise: paise,
      balancePaise: balance,
    }),
  ),
  history: historyDoc,
}).meta({ className: 'AccountingPartyDetail' });

const D = {
  accounts: docOf(
    'Chart of accounts with balances',
    'All accounts in code order. Assets, liabilities and equity show their full balance; income and expense show this financial year.',
    'accounting.view',
    Joi.array().items(Joi.object(account).meta({ className: 'AccountingAccount' })),
  ),
  account: docOf(
    'One account',
    'With its movement per month (last 24) and history.',
    'accounting.view',
    accountDetail,
  ),
  createAccount: docOf(
    'Add an account',
    'The first digit gives the type: 1 asset, 2 liability, 3 equity, 4 income, 5–6 expense. `groupName` must be a heading of that type. 409 `ACCOUNT_EXISTS`.',
    'accounting.manage',
    accountDetail,
    {
      status: 201,
      write: true,
      requestExample: { code: '6050', name: 'Office internet', groupName: 'Operating expenses' },
    },
  ),
  patchAccount: docOf(
    'Change an account',
    'Accounts the system posts to keep their name (409 `SYSTEM_ACCOUNT`); an account with a balance stays in use (409 `ACCOUNT_HAS_BALANCE`).',
    'accounting.manage',
    accountDetail,
    { write: true },
  ),
  parties: docOf(
    'List parties',
    'Vendors, suppliers, service providers, drivers and others that entries name.',
    'accounting.view',
    Joi.object({
      ...party,
      balancePaise: balance.description('all accounts together; negative = FarmX owes the party'),
    }).meta({ className: 'AccountingParty' }),
    {
      paginated: true,
    },
  ),
  party: docOf(
    'One party with its balances',
    'Per account; positive = the party owes FarmX, negative = FarmX owes the party.',
    'accounting.view',
    partyDetail,
  ),
  createParty: docOf(
    'Add a party',
    '`refId` links it to the vendor, supplier, vet or driver record; one party per record (409 `PARTY_EXISTS`).',
    'accounting.manage',
    partyDetail,
    {
      status: 201,
      write: true,
      requestExample: { type: 'OTHER', name: 'Sri Lakshmi Buildings', gstin: null },
    },
  ),
  patchParty: docOf(
    'Change a party',
    'A party linked to a record stays linked to it (409 `PARTY_LINKED`).',
    'accounting.manage',
    partyDetail,
    { write: true },
  ),
  warehouses: docOf(
    'Warehouses and their GSTIN',
    'Names for the lists and forms of the books, also for people who may open nothing else.',
    'accounting.view',
    Joi.array().items(
      Joi.object({
        id,
        code: Joi.string(),
        name: Joi.string(),
        gstin: Joi.string().allow(null).description('on its papers; null = none is set'),
        stateCode: Joi.string(),
      }).meta({ className: 'AccountingWarehouse' }),
    ),
  ),
  staff: docOf(
    'Names of FarmX staff',
    'Who made, approved or changed something in the books. Staff only: ids of customers, vendors and drivers are left out.',
    'accounting.view',
    Joi.array().items(
      Joi.object({ id, fullName: Joi.string() }).meta({ className: 'AccountingStaffName' }),
    ),
  ),
};

interface Id {
  Params: { id: string };
}

export const accountsRoutes: FastifyPluginAsync = async (app) => {
  const view = admin('accounting.view');
  const manage = adminWrite('accounting.manage');

  app.get('/warehouses', { schema: routeDocs(D.warehouses), preHandler: view }, async (req) => {
    const { upstreams } = req.diScope.cradle;
    const rows = [...(await upstreams.warehouseFacts()).values()];
    return ok(
      await Promise.all(
        rows.map(async (w) => ({
          id: w.id,
          code: w.code,
          name: w.name,
          gstin: await upstreams.gstinOf(w.id),
          stateCode: w.stateCode,
        })),
      ),
    );
  });
  app.get<{ Querystring: LookupQuery }>(
    '/staff',
    {
      schema: { querystring: lookupQuery, ...routeDocs(D.staff) },
      preValidation: splitIds,
      preHandler: view,
    },
    async (req) => {
      const { contacts } = await req.diScope.cradle.upstreams.post<{
        contacts: { id: string; userType: string; fullName: string }[];
      }>('auth', '/internal/users/contacts', { ids: req.query.ids });
      return ok(
        contacts
          .filter((c) => c.userType === 'INTERNAL')
          .map(({ id: userId, fullName }) => ({ id: userId, fullName })),
      );
    },
  );

  app.get<{ Querystring: AccountQuery }>(
    '/accounts',
    { schema: { ...V.accounts, ...routeDocs(D.accounts) }, preHandler: view },
    async (req) => ok(await req.diScope.cradle.accountsService.list(req.query)),
  );
  app.get<Id>(
    '/accounts/:id',
    { schema: { ...idParams, ...routeDocs(D.account) }, preHandler: view },
    async (req) => ok(await req.diScope.cradle.accountsService.get(req.params.id)),
  );
  app.post<{ Body: AccountInput }>(
    '/accounts',
    { schema: { ...V.createAccount, ...routeDocs(D.createAccount) }, preHandler: manage },
    (req, reply) =>
      sendIdempotent(req, reply, 'account.create', 201, () =>
        req.diScope.cradle.accountsService.create(callerOf(req), req.body),
      ),
  );
  app.patch<Id & { Body: AccountPatch }>(
    '/accounts/:id',
    { schema: { ...V.patchAccount, ...routeDocs(D.patchAccount) }, preHandler: manage },
    (req, reply) =>
      sendIdempotent(req, reply, 'account.patch', 200, () =>
        req.diScope.cradle.accountsService.patch(callerOf(req), req.params.id, req.body),
      ),
  );

  app.get<{ Querystring: PartyQuery }>(
    '/parties',
    { schema: { ...V.parties, ...routeDocs(D.parties) }, preHandler: view },
    async (req) => paginated(await req.diScope.cradle.accountsService.listParties(req.query)),
  );
  app.get<Id>(
    '/parties/:id',
    { schema: { ...idParams, ...routeDocs(D.party) }, preHandler: view },
    async (req) => ok(await req.diScope.cradle.accountsService.getParty(req.params.id)),
  );
  app.post<{ Body: PartyInput }>(
    '/parties',
    { schema: { ...V.createParty, ...routeDocs(D.createParty) }, preHandler: manage },
    (req, reply) =>
      sendIdempotent(req, reply, 'party.create', 201, () =>
        req.diScope.cradle.accountsService.createParty(callerOf(req), req.body),
      ),
  );
  app.patch<Id & { Body: PartyPatch }>(
    '/parties/:id',
    { schema: { ...V.patchParty, ...routeDocs(D.patchParty) }, preHandler: manage },
    (req, reply) =>
      sendIdempotent(req, reply, 'party.patch', 200, () =>
        req.diScope.cradle.accountsService.patchParty(callerOf(req), req.params.id, req.body),
      ),
  );
};
