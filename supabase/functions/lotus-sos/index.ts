import { handleSos } from "./handler.ts";

Deno.serve((req) => handleSos(req));
