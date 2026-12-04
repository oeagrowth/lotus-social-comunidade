import { handleWebhook } from "./handler.ts";

Deno.serve((req) => handleWebhook(req));
