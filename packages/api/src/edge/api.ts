import { createApiApp } from '../app.js';
import { deps } from './adapters.js';

declare const Deno: { serve(handler: (req: Request) => Response | Promise<Response>): void };

const d = deps();
try {
  // Open the first database connection during module initialization, before serving requests.
  await d.storeId();
} catch {
  // init deploys functions before creating the store. Keep OpenAPI available and let
  // registered routes retry the uncached lookup and report their existing errors.
}
const app = createApiApp(d);
Deno.serve(app.fetch);
