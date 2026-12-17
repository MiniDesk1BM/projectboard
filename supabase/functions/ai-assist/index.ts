// Point d'entrée Supabase Edge Functions (Deno). Déploiement : « supabase functions deploy ai-assist » (voir README).
import { createHandler } from './handler.mjs';

Deno.serve(createHandler({ env: Deno.env.toObject() }));
