// supabase/functions/translate-message/index.ts
// This version validates the user's access token inside the function.
// See the deployment notes in ChatGPT before deploying.

import { serve } from "https://deno.land/std@0.168.0/http/server.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

const VALID_LANGUAGES = [
  "en", "es", "fr", "de", "it", "ja", "ko", "ar", "hi", "ru", "nl", "pl", "tr",
] as const;

type TranslateRequest = {
  text?: string;
  targetLanguage?: string;
  messageId?: string;
};

function jsonResponse(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json" },
  });
}

serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: corsHeaders });
  if (req.method !== "POST") return jsonResponse({ error: "Method not allowed" }, 405);

  try {
    const supabaseUrl = Deno.env.get("SUPABASE_URL");
    const supabaseKey = Deno.env.get("SUPABASE_ANON_KEY") ?? Deno.env.get("SUPABASE_PUBLISHABLE_KEY");
    const lovableApiKey = Deno.env.get("LOVABLE_API_KEY");

    if (!supabaseUrl || !supabaseKey) {
      console.error("Missing SUPABASE_URL or Supabase anon/publishable key");
      return jsonResponse({ error: "Server configuration error" }, 500);
    }
    if (!lovableApiKey) {
      console.error("Missing LOVABLE_API_KEY");
      return jsonResponse({ error: "Translation service is not configured" }, 500);
    }

    const authorization = req.headers.get("Authorization") ?? "";
    const match = authorization.match(/^Bearer\s+(.+)$/i);
    if (!match) return jsonResponse({ error: "Missing Bearer access token" }, 401);
    const accessToken = match[1].trim();

    const supabase = createClient(supabaseUrl, supabaseKey, {
      auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
    });

    // Explicitly validate the signed-in user's access token.
    const { data: authData, error: authError } = await supabase.auth.getUser(accessToken);
    if (authError || !authData.user) {
      console.error("User authentication failed:", authError?.message);
      return jsonResponse({ error: "Unauthorized: invalid or expired session" }, 401);
    }
    const user = authData.user;

    let body: TranslateRequest;
    try {
      body = await req.json();
    } catch {
      return jsonResponse({ error: "Request body must be valid JSON" }, 400);
    }

    const text = typeof body.text === "string" ? body.text.trim() : "";
    const targetLanguage = typeof body.targetLanguage === "string"
      ? body.targetLanguage.trim().toLowerCase()
      : "";
    const messageId = typeof body.messageId === "string" ? body.messageId : crypto.randomUUID();

    if (!text) return jsonResponse({ error: "Text cannot be empty" }, 400);
    if (text.length > 5000) return jsonResponse({ error: "Text is too long (maximum 5,000 characters)" }, 400);
    if (!VALID_LANGUAGES.includes(targetLanguage as (typeof VALID_LANGUAGES)[number])) {
      return jsonResponse({ error: "Unsupported target language" }, 400);
    }

    const { data: subscription, error: subscriptionError } = await supabase
      .from("user_subscriptions")
      .select("plan_type")
      .eq("user_id", user.id)
      .maybeSingle();

    if (subscriptionError) {
      console.error("Subscription lookup failed:", subscriptionError.message);
      return jsonResponse({ error: "Unable to verify subscription" }, 500);
    }

    const isPremium = subscription?.plan_type === "premium" || subscription?.plan_type === "enterprise";

    // Free plan: 50 translations per UTC calendar day.
    if (!isPremium) {
      const startOfToday = new Date();
      startOfToday.setUTCHours(0, 0, 0, 0);
      const { count, error: countError } = await supabase
        .from("message_translations")
        .select("user_id", { count: "exact", head: true })
        .eq("user_id", user.id)
        .gte("created_at", startOfToday.toISOString());

      if (countError) {
        console.error("Daily usage lookup failed:", countError.message);
        return jsonResponse({ error: "Unable to check translation usage" }, 500);
      }
      if ((count ?? 0) >= 50) {
        return jsonResponse({
          error: "Daily translation limit reached",
          limitReached: true,
          message: "Free users are limited to 50 translations per day. Upgrade to Premium for unlimited translations.",
        }, 429);
      }
    }

    const aiResponse = await fetch("https://ai.gateway.lovable.dev/v1/chat/completions", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${lovableApiKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        model: "gpt-4o-mini",
        messages: [
          {
            role: "system",
            content: `You are a professional translator. Translate the user's text into ${targetLanguage}. Return only the translated text. Preserve the original meaning, tone, formatting, and names. Do not add explanations or quotation marks.`,
          },
          { role: "user", content: text },
        ],
        temperature: 0.3,
        max_tokens: 2000,
      }),
    });

    if (!aiResponse.ok) {
      const providerError = await aiResponse.text();
      console.error("Lovable AI gateway error:", aiResponse.status, providerError);
      return jsonResponse({ error: "Translation provider request failed", providerStatus: aiResponse.status }, 502);
    }

    const aiData = await aiResponse.json();
    const translatedText = aiData?.choices?.[0]?.message?.content?.trim();
    if (!translatedText) {
      console.error("AI gateway returned no translated text");
      return jsonResponse({ error: "No translation was returned" }, 502);
    }

    const { error: insertError } = await supabase.from("message_translations").insert({
      user_id: user.id,
      message_id: messageId,
      source_language: "unknown",
      target_language: targetLanguage,
      original_text: text,
      translated_text: translatedText,
    });
    if (insertError) console.error("Could not save translation history:", insertError.message);

    return jsonResponse({ success: true, messageId, targetLanguage, translatedText });
  } catch (error) {
    console.error("translate-message function error:", error);
    return jsonResponse({ error: "Unable to complete translation" }, 500);
  }
});