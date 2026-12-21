import { createClient } from "@supabase/supabase-js";
import config from "./supabase-config.json";

if (!config.url || !config.publishableKey) {
  throw new Error("Supabase URL and publishable key are required.");
}

export const supabase = createClient(config.url, config.publishableKey);

export async function getCurrentUser() {
  const { data, error } = await supabase.auth.getUser();
  if (error) {
    if (error.name === "AuthSessionMissingError") return null;
    console.error("Supabase error:", error.message);
    throw error;
  }
  return data.user;
}
