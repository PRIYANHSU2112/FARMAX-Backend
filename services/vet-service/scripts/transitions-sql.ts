// Prints the SQL that seeds `vet_state_transitions` from the code tables (paste it into the
// migration that adds or changes a state machine). Usage:
//   pnpm --filter @farmx/vet-service transitions:sql [entity ...]
// With entity names, only those tables are printed (e.g. a new entity in a later migration).
import { transitionsSql } from '../src/adapters/transitions.js';
import { ALL_TRANSITIONS } from '../src/transitions.js';

const only = process.argv.slice(2);
const tables =
  only.length === 0 ? ALL_TRANSITIONS : ALL_TRANSITIONS.filter((t) => only.includes(t.entity));
process.stdout.write(`${transitionsSql(tables)}\n`);
