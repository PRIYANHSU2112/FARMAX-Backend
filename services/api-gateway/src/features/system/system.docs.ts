const status = (values: string[]) => ({ type: 'string', enum: values });

/**
 * OpenAPI fragment of the gateway's own route, merged into the single FarmX Swagger (D-29) under
 * the `/v1` prefix (the gateway serves no spec of its own).
 */
export const SYSTEM_OPENAPI = {
  tags: [
    {
      name: 'System Monitoring',
      description: 'Super Admin: live health of every FarmX service and its dependencies.',
    },
  ],
  paths: {
    '/admin/system/overview': {
      get: {
        tags: ['System Monitoring'],
        summary: 'Health of every service',
        operationId: 'getSystemOverview',
        description:
          'Super Admin only (role `super_admin`, GLOBAL scope). Calls `/health/live` and `/health/ready` of every service in parallel; the result is reused for 5 s. Status only, never error details. Infra: all services see it up = up, all down = down, mixed = degraded, nobody checks it = unknown. RabbitMQ = TCP connect.',
        security: [{ bearerAuth: [] }],
        responses: {
          200: {
            description: 'Health of every service',
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  properties: {
                    success: { type: 'boolean', enum: [true] },
                    data: {
                      type: 'object',
                      properties: {
                        checkedAt: { type: 'string', format: 'date-time' },
                        summary: {
                          type: 'object',
                          properties: {
                            total: { type: 'integer' },
                            up: { type: 'integer' },
                            degraded: { type: 'integer' },
                            down: { type: 'integer' },
                          },
                        },
                        services: {
                          type: 'array',
                          items: {
                            type: 'object',
                            properties: {
                              name: { type: 'string' },
                              status: status(['up', 'degraded', 'down']),
                              live: { type: 'boolean' },
                              ready: { type: 'boolean' },
                              latencyMs: { type: 'integer' },
                              checks: {
                                type: 'object',
                                additionalProperties: status(['up', 'down']),
                              },
                            },
                          },
                        },
                        infra: {
                          type: 'object',
                          properties: Object.fromEntries(
                            ['postgres', 'redis', 'opensearch', 'rabbitmq'].map((name) => [
                              name,
                              status(['up', 'degraded', 'down', 'unknown']),
                            ]),
                          ),
                        },
                      },
                    },
                  },
                },
                example: {
                  success: true,
                  data: {
                    checkedAt: '2026-12-03T09:30:00.000Z',
                    summary: { total: 19, up: 18, degraded: 1, down: 0 },
                    services: [
                      {
                        name: 'order-service',
                        status: 'degraded',
                        live: true,
                        ready: false,
                        latencyMs: 41,
                        checks: { postgres: 'up', redis: 'down' },
                      },
                    ],
                    infra: { postgres: 'up', redis: 'degraded', opensearch: 'up', rabbitmq: 'up' },
                  },
                },
              },
            },
          },
          401: { description: 'No token, or an invalid / expired / revoked token' },
          403: { description: 'Not a Super Admin (GLOBAL)' },
          503: { description: 'auth-service did not answer the sign-in check within 2 s' },
        },
      },
    },
    '/admin/system/top-apis': {
      get: {
        tags: ['System Monitoring'],
        summary: 'Slowest APIs and APIs with the most server errors',
        operationId: 'getSystemTopApis',
        description:
          'Super Admin only (role `super_admin`, GLOBAL scope). From Prometheus, per service (the gateway only knows URL prefixes): the 10 routes with the highest p95 time in the last 15 minutes, and the 10 routes with the most 5xx answers in the last hour. Cached 15 s. `available: false` (empty lists) when the monitoring stack is off or Prometheus does not answer.',
        security: [{ bearerAuth: [] }],
        responses: {
          200: {
            description: 'Top APIs',
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  properties: {
                    success: { type: 'boolean', enum: [true] },
                    data: {
                      type: 'object',
                      properties: {
                        available: { type: 'boolean' },
                        checkedAt: { type: 'string', format: 'date-time' },
                        slowest: {
                          type: 'array',
                          items: {
                            type: 'object',
                            properties: {
                              service: { type: 'string' },
                              method: { type: 'string' },
                              route: { type: 'string', description: 'Route pattern, never ids' },
                              p95Ms: { type: 'integer' },
                              calls: {
                                type: 'integer',
                                description: 'Calls in the last 15 minutes',
                              },
                            },
                          },
                        },
                        errors: {
                          type: 'array',
                          items: {
                            type: 'object',
                            properties: {
                              service: { type: 'string' },
                              method: { type: 'string' },
                              route: { type: 'string', description: 'Route pattern, never ids' },
                              errors: { type: 'integer', description: '5xx in the last hour' },
                              errorRatePct: { type: 'number', description: '0–100' },
                            },
                          },
                        },
                      },
                    },
                  },
                },
                example: {
                  success: true,
                  data: {
                    available: true,
                    checkedAt: '2026-12-03T09:30:00.000Z',
                    slowest: [
                      {
                        service: 'order-service',
                        method: 'GET',
                        route: '/admin/orders',
                        p95Ms: 412,
                        calls: 380,
                      },
                    ],
                    errors: [
                      {
                        service: 'payment-service',
                        method: 'POST',
                        route: '/payments/verify',
                        errors: 7,
                        errorRatePct: 2.3,
                      },
                    ],
                  },
                },
              },
            },
          },
          401: { description: 'No token, or an invalid / expired / revoked token' },
          403: { description: 'Not a Super Admin (GLOBAL)' },
          503: { description: 'auth-service did not answer the sign-in check within 2 s' },
        },
      },
    },
  },
};
