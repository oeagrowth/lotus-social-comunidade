import { handlePublishMeta } from "./handler.ts";

Deno.serve((req) => handlePublishMeta(req));
