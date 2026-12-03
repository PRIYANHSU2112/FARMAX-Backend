import type { RouteDocs } from '@farmx/common/server';

import { AUTH_DRIVER, DRIVER_TAG, IDS } from '../../docs/shared.js';

export const HOME_AREA = 'Home';

export const homeDocs: { home: RouteDocs; contacts: RouteDocs } = {
  home: {
    tag: DRIVER_TAG(HOME_AREA),
    summary: 'Home screen',
    description:
      'One call for the home screen: driver, shift state, node, today\'s tiles (`counters`: to pick up, in transit, delivered, failed — India day), the "First collect your load" card (`nextPickup`, before departure), route progress with the next 3 stops, the 3 latest deliveries, eligibility and whether consent is needed. Parts that come from warehouse are null / empty while it is unreachable. `weather` (Phase 8), `earnings` (Phase 6), slot times and `referral` (Future) are null.',
    auth: AUTH_DRIVER,
    rateLimit: '120 reads per user per minute',
    success: {
      status: 200,
      description: 'Home',
      example: {
        success: true,
        data: {
          driver: { driverId: IDS.driver, name: 'Ravi Kumar', photoUrl: null },
          shift: {
            active: false,
            shift: null,
            vehicle: {
              vehicleId: IDS.vehicle,
              regNo: 'AP39TX4521',
              vehicleClass: 'LCV',
              refrigerated: true,
            },
          },
          node: {
            id: IDS.warehouse,
            code: 'TNK',
            name: 'Tanuku Depot',
            city: 'Tanuku',
            district: 'West Godavari',
            stateCode: 'AP',
          },
          weather: null,
          counters: { toPickUp: 9, inTransit: 0, delivered: 0, failed: 0 },
          nextPickup: {
            tripId: IDS.trip,
            tripNo: 'TRP-2612-0042',
            nodeName: 'Tanuku Depot',
            slotFrom: null,
            slotTo: null,
            readyAt: '2026-12-03T03:30:00.000Z',
            distanceKm: 4.2,
            shipperCount: 22,
            coldShipperCount: 6,
            driverResponse: null,
            canDecline: true,
          },
          route: {
            tripId: IDS.trip,
            done: 0,
            total: 9,
            stops: [
              {
                stopType: 'FARM',
                shipmentId: IDS.shipment,
                name: 'Devi Poultry Farms',
                village: 'Bhimadole',
                windowFrom: null,
                windowTo: null,
                boxes: 4,
                cold: true,
                holdActive: false,
              },
            ],
          },
          deliveries: [],
          earnings: null,
          referral: null,
          eligibility: {
            eligible: true,
            coldEligible: true,
            reasons: [],
            validUntil: '2027-01-31',
          },
          consentRequired: false,
        },
      },
    },
  },
  contacts: {
    tag: DRIVER_TAG(HOME_AREA),
    summary: 'Help contacts',
    description:
      "My home warehouse's dispatcher, FarmX support and emergency numbers (admin setting `contacts`; null when not set).",
    auth: AUTH_DRIVER,
    rateLimit: '120 reads per user per minute',
    success: {
      status: 200,
      description: 'Contacts',
      example: {
        success: true,
        data: {
          dispatcher: { name: 'Tanuku Dispatch', phone: '+919800011111' },
          support: { name: 'FarmX Support', phone: '+918000000000' },
          emergency: { name: 'Emergency', phone: '112' },
        },
      },
    },
  },
};
