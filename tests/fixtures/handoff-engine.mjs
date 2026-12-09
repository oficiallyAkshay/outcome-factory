// An engine process for the update test: start one job, wait until its slow step runs, hand it over, and exit,
// as an update restart does. Usage: node handoff-engine.mjs <db file> <job engine> <config> <ticket>
import { existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { open } from '../../src/db.mjs';
import { createController } from '../../src/controller.mjs';

const [file, engine, config, ticket] = process.argv.slice(2);
const db = open(file);
db.upsertTicket({ id: ticket, source: 'test', job: 'hang', outcome: 'a' });
const ctl = createController(db, { lanes: [{ id: 'all', catchAll: true, slots: 2 }], slots: 2, process: { db: file, engine, config } });
await ctl.tick();
while (!existsSync(join(dirname(file), 'pid'))) await new Promise(ok => setTimeout(ok, 20));
const { handed } = await ctl.handoff();
console.log(JSON.stringify(handed));
db.close();
process.exit(0);
