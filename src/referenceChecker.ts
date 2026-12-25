/** Entry for the openalex-reference-checker Worker (oxjob #3401); everything else is in referenceCheckApi.ts. */
import { handle, type ReferenceCheckerEnv } from "./referenceCheckApi";

export default {
  fetch(req: Request, env: ReferenceCheckerEnv): Promise<Response> {
    return handle(req, env, console.log);   // one outcome line per request, to Better Stack
  },
};
