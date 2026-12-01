import { GoogleGenAI } from "@google/genai";
import { NextResponse } from "next/server";
import { z } from "zod";
import { connectDb } from "@/lib/db";
import { rateLimit } from "@/lib/rate-limit";
import { Product } from "@/models";

export const runtime = "nodejs";
export const maxDuration = 60;

const MODEL = process.env.GEMINI_MODEL || "gemini-3.5-flash-lite";
const FALLBACK_MODEL = process.env.GEMINI_FALLBACK_MODEL || "gemini-3.5-flash";
const bodySchema = z.object({
  message: z.string().trim().min(1).max(1000),
  history: z.array(z.object({ role: z.enum(["user", "assistant"]), content: z.string().min(1).max(1000) }).strict()).max(12).optional().default([]),
}).strict();

type CatalogProduct = { name: string; slug: string; brand: string; description?: string; category?: string; specifications?: Map<string, string> | Record<string, string>; variants: { color: string; ram: string; storage: string; price: number; stock: number }[] };

function budgetFrom(text: string): number | undefined {
  const match = text.match(/(?:under|below|within|upto|up to|max(?:imum)?|budget(?: of)?|less than)\s*(?:₹|rs\.?\s*)?([\d,]+)\s*(k)?/i) ?? text.match(/₹\s*([\d,]+)\s*(k)?/i);
  if (!match) return undefined;
  const amount = Number(match[1].replaceAll(",", "")) * (match[2] ? 1000 : 1);
  return Number.isFinite(amount) && amount > 0 ? Math.min(amount, 2_000_000) : undefined;
}

function extractBudget(text: string): number | undefined {
  const currency = String.fromCharCode(0x20b9);
  const match = text.match(new RegExp(`(?:under|below|within|upto|up to|max(?:imum)?|budget(?: of)?|less than)\\s*(?:${currency}|rs\\.?\\s*)?([\\d,]+)\\s*(k)?`, "i")) ?? text.match(new RegExp(`${currency}\\s*([\\d,]+)\\s*(k)?`, "i"));
  if (!match) return undefined;
  const amount = Number(match[1].replaceAll(",", "")) * (match[2] ? 1000 : 1);
  return Number.isFinite(amount) && amount > 0 ? Math.min(amount, 2_000_000) : undefined;
}

function geminiStatus(error: unknown): number | undefined {
  if (!error || typeof error !== "object") return undefined;
  const candidate = error as { status?: number; statusCode?: number; code?: number | string };
  const status = candidate.status ?? candidate.statusCode ?? candidate.code;
  return typeof status === "number" ? status : typeof status === "string" && /^\d{3}$/.test(status) ? Number(status) : undefined;
}

function errorMessage(error: unknown): string {
  if (!error || typeof error !== "object") return String(error).slice(0, 200);
  const candidate = error as { body?: unknown; message?: string };
  const detail = typeof candidate.body === "string" ? candidate.body : candidate.body ? JSON.stringify(candidate.body) : candidate.message ?? String(error);
  const apiKey = process.env.GEMINI_API_KEY;
  return (apiKey ? detail.replaceAll(apiKey, "[REDACTED]") : detail).slice(0, 200);
}

function isGeminiTimeout(error: unknown): boolean {
  return error instanceof Error && (error.message === "ASTRA_GEMINI_TIMEOUT" || error.name === "AbortError" || /timed? ?out|timeout/i.test(error.message));
}

export async function POST(request: Request) {
  console.info("chat: start");
  const requestStartedAt = performance.now();
  const timings: Record<string, number> & { applicationRateLimitPassed?: boolean } = {};
  let geminiRequestFailed = false;
  let geminiRequestTimedOut = false;
  let bothModelsQuotaLimited = false;
  let modelUsed: string | null = null;
  let fallbackUsed = false;
  let geminiStatusCode: number | null = null;
  const elapsed = (startedAt: number) => Math.round(performance.now() - startedAt);
  const logTimings = (outcome: "success" | "failure", source: string) => {
    console.info("ASTRA AI chat timing", {
      outcome,
      source,
      applicationRateLimitPassed: timings.applicationRateLimitPassed ?? null,
      applicationRateLimitMs: timings.applicationRateLimitMs ?? null,
      mongoConnectionMs: timings.mongoConnectionMs ?? null,
      mongoProductRetrievalMs: timings.mongoProductRetrievalMs ?? null,
      geminiRequestMs: timings.geminiRequestMs ?? null,
      modelUsed,
      fallbackUsed,
      geminiStatus: geminiStatusCode,
      totalMs: elapsed(requestStartedAt),
    });
  };
  const parsed = bodySchema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) return NextResponse.json({ error: "Please enter a message up to 1,000 characters." }, { status: 400 });
  if (!process.env.GEMINI_API_KEY) return NextResponse.json({ error: "ASTRA AI is not configured yet. Please try again later." }, { status: 503 });

  const work = (async () => {
  try {
    let operationStartedAt = performance.now();
    try {
      timings.applicationRateLimitPassed = await rateLimit(request, "astra-ai-chat", 12, 60_000);
    } finally {
      timings.applicationRateLimitMs = elapsed(operationStartedAt);
    }
    if (!timings.applicationRateLimitPassed) {
      logTimings("failure", "application_rate_limit");
      return NextResponse.json({ error: "You’ve sent several messages. Please wait a minute and try again." }, { status: 429 });
    }
    operationStartedAt = performance.now();
    try {
      await connectDb();
    } finally {
      timings.mongoConnectionMs = elapsed(operationStartedAt);
    }
    console.info("chat: mongo done");
    const conversation = [...parsed.data.history, { role: "user" as const, content: parsed.data.message }].slice(-13);
    const queryText = conversation.slice(-4).map((item) => item.content).join(" ");
    const budget = extractBudget(queryText) ?? budgetFrom(queryText);
    const searchTerms = [...new Set(queryText.match(/[\p{L}\p{N}]{3,}/gu) ?? [])].slice(0, 8);
    const filter: Record<string, unknown> = { published: true };
    if (budget) filter.variants = { $elemMatch: { price: { $lte: budget } } };
    const isSimpleGreeting = /^(hi|hello|hey|good morning|good afternoon|good evening|thanks|thank you)[!.\s]*$/i.test(parsed.data.message);
    let docs: CatalogProduct[] = [];
    if (!isSimpleGreeting && searchTerms.length) {
      const alternatives = searchTerms.map((term) => ({ $or: ["name", "brand", "category", "description"].map((field) => ({ [field]: { $regex: term.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), $options: "i" } })) }));
      operationStartedAt = performance.now();
      try {
        docs = await Product.find({ ...filter, $or: alternatives }).select("name slug brand category description specifications variants.color variants.ram variants.storage variants.price variants.stock").sort({ bestseller: -1, featured: -1, rating: -1 }).limit(10).maxTimeMS(5000).lean() as unknown as CatalogProduct[];
      } finally {
        timings.mongoProductRetrievalMs = elapsed(operationStartedAt);
      }
    }
    if (!isSimpleGreeting && !docs.length) {
      operationStartedAt = performance.now();
      try {
        docs = await Product.find(filter).select("name slug brand category description specifications variants.color variants.ram variants.storage variants.price variants.stock").sort({ bestseller: -1, featured: -1, rating: -1 }).limit(10).maxTimeMS(5000).lean() as unknown as CatalogProduct[];
      } finally {
        timings.mongoProductRetrievalMs = (timings.mongoProductRetrievalMs ?? 0) + elapsed(operationStartedAt);
      }
    }
    console.info(`chat: products done (${docs.length} docs)`);

    const catalog = docs.slice(0, 5).map((product) => ({
      name: product.name,
      brand: product.brand,
      priceINR: product.variants.filter((variant) => !budget || variant.price <= budget).map((variant) => variant.price),
      keySpecs: Object.fromEntries(Object.entries(product.specifications instanceof Map ? Object.fromEntries(product.specifications) : product.specifications ?? {}).slice(0, 8).map(([key, value]) => [key, String(value).slice(0, 120)])),
    }));
    const systemInstruction = `You are ASTRA AI for ASTRA MOBILE in India. Be concise, friendly, and explain phone terms simply. Use only this catalog for product facts; never invent products, prices, specs, stock, or URLs. Mention prices in INR and ask a follow-up if needed. Catalog: ${JSON.stringify(catalog)}`;
    const ai = new GoogleGenAI({ apiKey: process.env.GEMINI_API_KEY, httpOptions: { retryOptions: { attempts: 1 } } });
    console.info("chat: gemini start");
    operationStartedAt = performance.now();
    let response;
    let primaryError: unknown;
    const geminiInput = conversation.map((item) => ({
      type: item.role === "assistant" ? "model_output" as const : "user_input" as const,
      content: [{ type: "text" as const, text: item.content }],
    }));
    const requestModel = async (model: string, isFallback: boolean) => {
      modelUsed = model;
      fallbackUsed = isFallback;
      const requestStarted = performance.now();
      const abortController = new AbortController();
      let timeoutTimer: ReturnType<typeof setTimeout> | undefined;
      try {
        const timeout = new Promise<never>((_, reject) => {
          timeoutTimer = setTimeout(() => {
            abortController.abort();
            reject(new Error("ASTRA_GEMINI_TIMEOUT"));
          }, 12_000);
        });
        const response = await Promise.race([
          ai.interactions.create({
            model,
            input: geminiInput,
            system_instruction: systemInstruction,
            generation_config: { max_output_tokens: 600, temperature: 0.55, thinking_level: "minimal" },
            store: false,
          }, { timeout_ms: 12_000, signal: abortController.signal }),
          timeout,
        ]);
        geminiStatusCode = null;
        return response;
      } catch (error) {
        const status = geminiStatus(error);
        geminiStatusCode = status ?? null;
        if (isGeminiTimeout(error)) geminiRequestTimedOut = true;
        console.error("ASTRA AI Gemini request failed", {
          model,
          status: status ?? null,
          message: errorMessage(error),
          elapsedMs: elapsed(requestStarted),
          fallbackUsed: isFallback,
        });
        throw error;
      } finally {
        if (timeoutTimer) clearTimeout(timeoutTimer);
      }
    };
    try {
      response = await requestModel(MODEL, false);
    } catch (error) {
      geminiRequestFailed = true;
      primaryError = error;
      const status = geminiStatus(error);
      if (status === 400 || status === 401 || status === 403) {
        timings.geminiRequestMs = elapsed(operationStartedAt);
        geminiStatusCode = status;
        logTimings("failure", "gemini_request_error");
        return NextResponse.json({ error: status === 400 ? "ASTRA AI could not process that request. Please rephrase and try again." : "ASTRA AI is not authorized to use Gemini. Please check the API key configuration." }, { status });
      }
      if (status !== 429 && status !== 500 && status !== 503 && !isGeminiTimeout(error)) throw error;
      try {
        geminiRequestTimedOut = false;
        response = await requestModel(FALLBACK_MODEL, true);
        geminiRequestFailed = false;
        geminiRequestTimedOut = false;
      } catch (fallbackError) {
        geminiRequestFailed = true;
        const fallbackStatus = geminiStatus(fallbackError);
        geminiStatusCode = fallbackStatus ?? null;
        if (fallbackStatus === 400 || fallbackStatus === 401 || fallbackStatus === 403) {
          timings.geminiRequestMs = elapsed(operationStartedAt);
          logTimings("failure", "gemini_request_error");
          return NextResponse.json({ error: fallbackStatus === 400 ? "ASTRA AI could not process that request. Please rephrase and try again." : "ASTRA AI is not authorized to use Gemini. Please check the API key configuration." }, { status: fallbackStatus });
        }
        if (geminiStatus(primaryError) === 429 && fallbackStatus === 429) {
          bothModelsQuotaLimited = true;
          timings.geminiRequestMs = elapsed(operationStartedAt);
          logTimings("failure", "gemini_quota");
          return NextResponse.json({ error: "ASTRA AI is busy right now. Please try again in a minute." }, { status: 429 });
        }
        throw fallbackError;
      }
    } finally {
      timings.geminiRequestMs = elapsed(operationStartedAt);
      console.info("chat: gemini done");
    }
    const reply = response.output_text?.trim();
    if (!reply) return NextResponse.json({ error: "I couldn’t form an answer just now. Please try again." }, { status: 502 });
    const products = docs.flatMap((product) => product.variants.filter((variant) => !budget || variant.price <= budget).map((variant) => ({ name: product.name, slug: product.slug, brand: product.brand, price: variant.price, color: variant.color, ram: variant.ram, storage: variant.storage, inStock: variant.stock > 0 }))).slice(0, 8);
    logTimings("success", "complete");
    return NextResponse.json({ reply, products });
  } catch (error) {
    const failureStatus = geminiStatus(error);
    if (failureStatus === 400 || failureStatus === 401 || failureStatus === 403) {
      logTimings("failure", "gemini_request_error");
      return NextResponse.json({ error: failureStatus === 400 ? "ASTRA AI could not process that request. Please rephrase and try again." : "ASTRA AI is not authorized to use Gemini. Please check the API key configuration." }, { status: failureStatus });
    }
    if (geminiRequestTimedOut || isGeminiTimeout(error)) {
      logTimings("failure", "gemini_timeout");
      return NextResponse.json({ error: "ASTRA AI is taking longer than usual. Please try again." }, { status: 504 });
    }
    if (geminiRequestFailed && bothModelsQuotaLimited) {
      logTimings("failure", "gemini_quota");
      return NextResponse.json({ error: "ASTRA AI is busy right now. Please try again in a minute." }, { status: 429 });
    }
    logTimings("failure", "unexpected");
    console.error("ASTRA AI chat failed", { phase: error instanceof Error ? error.name : "unknown" });
    return NextResponse.json({ error: "ASTRA AI is temporarily unavailable. Please try again shortly." }, { status: 503 });
  }
  })();
  let deadlineTimer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<NextResponse>((resolve) => {
    deadlineTimer = setTimeout(() => {
      logTimings("failure", "deadline");
      resolve(NextResponse.json({ error: "ASTRA AI is taking longer than usual. Please try again." }, { status: 504 }));
    }, 38_000);
  });
  try {
    return await Promise.race([work, deadline]);
  } finally {
    if (deadlineTimer) clearTimeout(deadlineTimer);
  }
}
