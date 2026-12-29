// supabase/functions/translate-message/index.ts
// Diagnostic + hardened version for NexoraAI.
// Validates the caller's JWT, performs database queries in the user's auth context,
// calls the Lovable AI Gateway, and returns a useful stage-specific error.
//
// Required Supabase Edge Function secrets:
//   LOVABLE_API_KEY
//
// Supabase provides SUPABASE_URL and SUPABASE_ANON_KEY automatically.
// If your project uses a publishable key instead, SUPABASE_PUBLISHABLE_KEY is supported.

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

function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  return String(error);
}

serve(async (req: Request) => {
  if (req.method === "OPTIONS") {
    return new Response("ok", { headers: corsHeaders });
  }

  if (req.method !== "POST") {
    return jsonResponse({ error: "Method not allowed" }, 405);
  }

  let stage = "initialization";

  try {
    stage = "configuration";

    const supabaseUrl = Deno.env.get("SUPABASE_URL");
    const supabaseKey =
      Deno.env.get("SUPABASE_ANON_KEY") ??
      Deno.env.get("SUPABASE_PUBLISHABLE_KEY");
    const lovableApiKey = Deno.env.get("LOVABLE_API_KEY");

    if (!supabaseUrl || !supabaseKey) {
      console.error("translate-message: missing Supabase URL or anon/publishable key");
      return jsonResponse({ error: "Server configuration error" }, 500);
    }

    if (!lovableApiKey) {
      console.error("translate-message: LOVABLE_API_KEY is not configured");
      return jsonResponse({ error: "Translation service is not configured" }, 500);
    }

    stage = "authorization";

    const authorization = req.headers.get("Authorization") ?? "";
    const match = authorization.match(/^Bearer\s+(.+)$/i);

    if (!match) {
      return jsonResponse({ error: "Missing Bearer access token" }, 401);
    }

    const accessToken = match[1].trim();

    // Forward the caller's JWT so database queries are evaluated under that user.
    const supabase = createClient(supabaseUrl, supabaseKey, {
      global: {
        headers: { Authorization: `Bearer ${accessToken}` },
      },
      auth: {
        persistSession: false,
        autoRefreshToken: false,
        detectSessionInUrl: false,
      },
    });

    const { data: authData, error: authError } =
      await supabase.auth.getUser(accessToken);

    if (authError || !authData.user) {
      console.error("translate-message: JWT validation failed:", authError?.message);
      return jsonResponse(
        { error: "Unauthorized: invalid or expired session" },
        401,
      );
    }

    const user = authData.user;

    stage = "request-validation";

    let body: TranslateRequest;
    try {
      body = await req.json();
    } catch {
      return jsonResponse({ error: "Request body must be valid JSON" }, 400);
    }

    const text = typeof body.text === "string" ? body.text.trim() : "";
    const targetLanguage =
      typeof body.targetLanguage === "string"
        ? body.targetLanguage.trim().toLowerCase()
        : "";
    const messageId =
      typeof body.messageId === "string" && body.messageId.trim()
        ? body.messageId.trim()
        : crypto.randomUUID();

    if (!text) {
      return jsonResponse({ error: "Text cannot be empty" }, 400);
    }

    if (text.length > 5000) {
      return jsonResponse(
        { error: "Text is too long (maximum 5,000 characters)" },
        400,
      );
    }

    if (
      !VALID_LANGUAGES.includes(
        targetLanguage as (typeof VALID_LANGUAGES)[number],
      )
    ) {
      return jsonResponse({ error: "Unsupported target language" }, 400);
    }

    stage = "subscription-lookup";

    const { data: subscription, error: subscriptionError } = await supabase
      .from("user_subscriptions")
      .select("plan_type")
      .eq("user_id", user.id)
      .maybeSingle();

    if (subscriptionError) {
      console.error(
        "translate-message: subscription lookup failed:",
        subscriptionError.message,
        subscriptionError.code,
      );
      return jsonResponse(
        {
          error: "Unable to verify subscription",
          stage,
          detail: subscriptionError.message,
        },
        500,
      );
    }

    const planType = subscription?.plan_type;
    const isPremium = planType === "premium" || planType === "enterprise";

    stage = "daily-usage-check";

    // Free plan: 50 recorded translations per UTC calendar day.
    if (!isPremium) {
      const startOfToday = new Date();
      startOfToday.setUTCHours(0, 0, 0, 0);

      const { count, error: countError } = await supabase
        .from("message_translations")
        .select("user_id", { count: "exact", head: true })
        .eq("user_id", user.id)
        .gte("created_at", startOfToday.toISOString());

      if (countError) {
        console.error(
          "translate-message: daily usage lookup failed:",
          countError.message,
          countError.code,
        );
        return jsonResponse(
          {
            error: "Unable to check translation usage",
            stage,
            detail: countError.message,
          },
          500,
        );
      }

      if ((count ?? 0) >= 50) {
        return jsonResponse(
          {
            error: "Daily translation limit reached",
            limitReached: true,
            message:
              "Free users are limited to 50 translations per day. Upgrade to Premium for unlimited translations.",
          },
          429,
        );
      }
    }

    stage = "lovable-ai-request";

    let aiResponse: Response;

    try {
      aiResponse = await fetch(
        "https://ai.gateway.lovable.dev/v1/chat/completions",
        {
          method: "POST",
          headers: {
            Authorization: `Bearer ${lovableApiKey}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            model: "google/gemini-2.5-flash",
            messages: [
              {
                role: "system",
                content:
                  `You are a professional translator. Translate the user's text into ${targetLanguage}. ` +
                  "Return only the translated text. Preserve the original meaning, tone, formatting, and names. " +
                  "Do not add explanations or quotation marks.",
              },
              { role: "user", content: text },
            ],
            temperature: 0.3,
            max_tokens: 2000,
          }),
        },
      );
    } catch (providerFetchError) {
      console.error(
        "translate-message: Lovable gateway fetch failure:",
        errorMessage(providerFetchError),
      );
      return jsonResponse(
        {
          error: "Could not connect to the translation provider",
          stage,
          detail: errorMessage(providerFetchError),
        },
        502,
      );
    }

    if (!aiResponse.ok) {
      const providerError = await aiResponse.text();
      console.error(
        "translate-message: Lovable gateway returned HTTP",
        aiResponse.status,
        providerError.slice(0, 2000),
      );

      return jsonResponse(
        {
          error: "Translation provider request failed",
          stage,
          providerStatus: aiResponse.status,
          detail: providerError.slice(0, 1000),
        },
        502,
      );
    }

    stage = "provider-response";

    let aiData: {
      choices?: Array<{ message?: { content?: string } }>;
    };

    try {
      aiData = await aiResponse.json();
    } catch (parseError) {
      console.error(
        "translate-message: invalid JSON from AI gateway:",
        errorMessage(parseError),
      );
      return jsonResponse(
        { error: "Translation provider returned an invalid response", stage },
        502,
      );
    }

    const translatedText = aiData?.choices?.[0]?.message?.content?.trim();

    if (typeof translatedText !== "string" || !translatedText) {
      console.error(
        "translate-message: response did not contain choices[0].message.content",
      );
      return jsonResponse(
        { error: "No translation was returned by the provider", stage },
        502,
      );
    }

    stage = "save-translation-history";

    const { error: insertError } = await supabase
      .from("message_translations")
      .insert({
        user_id: user.id,
        message_id: messageId,
        source_language: "unknown",
        target_language: targetLanguage,
        original_text: text,
        translated_text: translatedText,
      });

    // History is non-critical: return the translation even if history saving fails.
    if (insertError) {
      console.error(
        "translate-message: translation succeeded but history insert failed:",
        insertError.message,
        insertError.code,
      );
    }

    return jsonResponse({
      success: true,
      messageId,
      targetLanguage,
      translatedText,
      historySaved: !insertError,
    });
  } catch (error) {
    console.error(
      `translate-message: unexpected failure at stage "${stage}":`,
      errorMessage(error),
      error instanceof Error ? error.stack : "",
    );

    return jsonResponse(
      {
        error: "Unable to complete translation",
        stage,
        detail: errorMessage(error),
      },
      500,
    );
  }
});