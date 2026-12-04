import { handlePublishYoutube } from "./handler.ts";

Deno.serve((req) => handlePublishYoutube(req));
