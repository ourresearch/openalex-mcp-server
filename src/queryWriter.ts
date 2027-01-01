/** Entry for the openalex-query-writer Worker (oxjob #1494); everything else is in queryText.ts and querySort.ts. */
import { handleSort, isSortRequest } from "./querySort";
import { handle, type QueryWriterEnv } from "./queryText";

export default {
  fetch(req: Request, env: QueryWriterEnv, ctx: ExecutionContext): Promise<Response> {
    // one outcome line per request, to Better Stack
    if (isSortRequest(req)) return handleSort(req, env, { waitUntil: (p) => ctx.waitUntil(p) }, console.log);
    return handle(req, env, {}, console.log);
  },
};
