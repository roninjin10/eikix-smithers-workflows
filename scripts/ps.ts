/**
 * `smithers ps`, as a query.
 *
 * Prints the workspace's runs as the JSON shape `scripts/supervisor.ts`
 * consumes. The legacy command asked the CLI; there is no CLI, so this asks the
 * engine's own tables.
 */
import { join } from "node:path";

import { listRuns } from "../dashboard/flows-db.ts";

const databasePath = process.env.FLOWS_DB ?? join(process.cwd(), "flows.db");

const runs = listRuns(databasePath, 0).map((row) => ({
  id: row.run_id,
  workflow: row.flow_name ?? row.run_id,
  status: row.status,
}));

console.log(JSON.stringify({ runs }, null, 2));
