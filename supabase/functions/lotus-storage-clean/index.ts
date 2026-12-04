import { handleStorageClean } from "./handler.ts";

Deno.serve((req) => handleStorageClean(req));
