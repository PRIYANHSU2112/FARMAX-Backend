import type { preValidationAsyncHookHandler } from 'fastify';
import Joi from 'joi';

/** Most ids one name lookup takes. */
export const MAX_LOOKUP_IDS = 100;

export interface LookupQuery {
  ids: string[];
}

/** `ids` of a name lookup: 1–100 uuids, each once, comma separated (`?ids=a,b,c`). */
export const lookupIds = Joi.array()
  .items(Joi.string().guid())
  .min(1)
  .max(MAX_LOOKUP_IDS)
  .unique()
  .description(`1–${String(MAX_LOOKUP_IDS)} ids, comma separated`);

/** Query of a lookup route. Use with {@link splitIds} as `preValidation`. */
export const lookupQuery = Joi.object({ ids: lookupIds.required() });

/** `?ids=a,b` (or repeated `ids`) → array, before validation. */
export const splitIds: preValidationAsyncHookHandler = async (request) => {
  const query = request.query as { ids?: string | string[] };
  if (query.ids !== undefined)
    query.ids = [query.ids].flat().flatMap((part) => part.split(',').filter((id) => id !== ''));
};
