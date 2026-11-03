import { createClient } from "@supabase/supabase-js";
import { config } from "./config.ts";

/** Server-side Supabase client (service-role key; bypasses RLS). Never expose to the browser. */
export const supabase = createClient(config.supabaseUrl, config.supabaseServiceRoleKey, {
	auth: { persistSession: false, autoRefreshToken: false },
});
