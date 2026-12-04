import { handleDispatch } from "./handler.ts";

Deno.serve((req) => handleDispatch(req));
