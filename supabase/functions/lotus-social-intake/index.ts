import { handleIntake } from "./handler.ts";

Deno.serve((req) => handleIntake(req));
