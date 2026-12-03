export type AiProvider = "openai" | "gemini" | "anthropic";
export type AiEffort = "low" | "medium" | "high" | "xhigh";

export type ResolvedAiConfig = {
  provider: AiProvider;
  apiKey: string | undefined;
  source: "custom" | "server" | "none";
  model: string;
  effort: AiEffort;
};

export const PROVIDER_DEFAULT_MODELS: Record<AiProvider, string> = {
  openai: "gpt-6-luna",
  gemini: "gemini-4-hydrogen",
  anthropic: "claude-haiku-5-5",
};

export const PROVIDER_LABELS: Record<AiProvider, string> = {
  openai: "OpenAI",
  gemini: "Google Gemini",
  anthropic: "Anthropic Claude",
};

const MODEL_ID_RE = /^[a-zA-Z0-9._:/-]{2,80}$/;

function isAiProvider(value: unknown): value is AiProvider {
  return value === "openai" || value === "gemini" || value === "anthropic";
}

function isAiEffort(value: unknown): value is AiEffort {
  return value === "low" || value === "medium" || value === "high" || value === "xhigh";
}

function guessProviderFromKey(key: string): AiProvider {
  if (key.startsWith("sk-ant-")) return "anthropic";
  if (key.startsWith("AIza")) return "gemini";
  return "openai";
}

function serverEnvKeyFor(provider: AiProvider): string | undefined {
  if (provider === "openai") return process.env.OPENAI_API_KEY?.trim() || undefined;
  if (provider === "gemini") return process.env.GEMINI_API_KEY?.trim() || undefined;
  if (provider === "anthropic") return process.env.ANTHROPIC_API_KEY?.trim() || undefined;
  return undefined;
}

function firstHeader(
  headers: Record<string, string | string[] | undefined>,
  name: string,
): string | undefined {
  const raw = headers[name];
  const val = (Array.isArray(raw) ? raw[0] : raw)?.trim();
  return val || undefined;
}

export function resolveAiConfigFromRequest(req: {
  headers: Record<string, string | string[] | undefined>;
}): ResolvedAiConfig {
  const headerProvider = firstHeader(req.headers, "x-ai-provider")?.toLowerCase();
  const headerKey =
    firstHeader(req.headers, "x-ai-api-key") ?? firstHeader(req.headers, "x-openai-api-key");
  const headerModel = firstHeader(req.headers, "x-ai-model");
  const headerEffort = firstHeader(req.headers, "x-ai-effort")?.toLowerCase();

  const effort: AiEffort = isAiEffort(headerEffort) ? headerEffort : "medium";
  const pickModel = (provider: AiProvider) =>
    headerModel && MODEL_ID_RE.test(headerModel)
      ? headerModel
      : PROVIDER_DEFAULT_MODELS[provider];

  if (headerKey) {
    const provider: AiProvider = isAiProvider(headerProvider)
      ? headerProvider
      : guessProviderFromKey(headerKey);
    return {
      provider,
      apiKey: headerKey,
      source: "custom",
      model: pickModel(provider),
      effort,
    };
  }

  if (isAiProvider(headerProvider)) {
    const envKey = serverEnvKeyFor(headerProvider);
    return {
      provider: headerProvider,
      apiKey: envKey,
      source: envKey ? "server" : "none",
      model: pickModel(headerProvider),
      effort,
    };
  }

  for (const fallbackProvider of ["openai", "gemini", "anthropic"] as const) {
    const envKey = serverEnvKeyFor(fallbackProvider);
    if (envKey) {
      return {
        provider: fallbackProvider,
        apiKey: envKey,
        source: "server",
        model: pickModel(fallbackProvider),
        effort,
      };
    }
  }

  return {
    provider: "openai",
    apiKey: undefined,
    source: "none",
    model: pickModel("openai"),
    effort,
  };
}

export function scrubSecrets(text: string, extraSecrets: Array<string | undefined> = []): string {
  let out = text;
  const secrets = [
    ...extraSecrets,
    process.env.OPENAI_API_KEY,
    process.env.GEMINI_API_KEY,
    process.env.ANTHROPIC_API_KEY,
    process.env.GOOGLE_MAP_KEY,
  ];
  for (const s of secrets) {
    if (s && s.length > 4) out = out.replaceAll(s, "[비공개]");
  }
  return out;
}

export function extractJsonObject<T = unknown>(rawText: string): T {
  const trimmed = rawText.trim();
  try {
    return JSON.parse(trimmed) as T;
  } catch {
    const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(trimmed)?.[1];
    if (fenced) return JSON.parse(fenced.trim()) as T;
    const start = trimmed.indexOf("{");
    const end = trimmed.lastIndexOf("}");
    if (start !== -1 && end > start) {
      return JSON.parse(trimmed.slice(start, end + 1)) as T;
    }
    throw new Error("AI JSON 응답 파싱 실패");
  }
}

export async function verifyAiConfig(config: ResolvedAiConfig): Promise<{
  ok: boolean;
  provider: AiProvider;
  model: string;
  effort: AiEffort;
  source: "custom" | "server" | "none";
  message: string;
}> {
  const label = PROVIDER_LABELS[config.provider];
  if (!config.apiKey) {
    return {
      ok: false,
      provider: config.provider,
      model: config.model,
      effort: config.effort,
      source: "none",
      message: `${label} API 키가 설정되지 않았어요. 키를 입력해 주세요.`,
    };
  }

  const okMsg =
    config.source === "custom"
      ? `입력한 ${label} 키 정상 연결 (${config.model} · effort: ${config.effort})`
      : `서버 기본(.env) ${label} 키 정상 연결 (${config.model} · effort: ${config.effort})`;

  try {
    let r: Response;
    if (config.provider === "openai") {
      r = await fetch("https://api.openai.com/v1/models", {
        headers: { Authorization: `Bearer ${config.apiKey}` },
        signal: AbortSignal.timeout(10000),
      });
    } else if (config.provider === "gemini") {
      r = await fetch("https://generativelanguage.googleapis.com/v1beta/models?pageSize=1", {
        headers: { "x-goog-api-key": config.apiKey },
        signal: AbortSignal.timeout(10000),
      });
    } else {
      r = await fetch("https://api.anthropic.com/v1/models", {
        headers: {
          "x-api-key": config.apiKey,
          "anthropic-version": "2023-06-01",
        },
        signal: AbortSignal.timeout(10000),
      });
    }

    if (r.ok) {
      return {
        ok: true,
        provider: config.provider,
        model: config.model,
        effort: config.effort,
        source: config.source,
        message: okMsg,
      };
    }
    const reason =
      r.status === 401 || r.status === 403
        ? `${label} 인증 실패 (HTTP ${r.status}) · 키가 만료되었거나 권한이 없어요.`
        : r.status === 429
          ? `${label} 할당량 초과 또는 속도 제한 (HTTP 429) · 결제/한도를 확인해 주세요.`
          : `${label} 연결 오류 (HTTP ${r.status})`;
    return {
      ok: false,
      provider: config.provider,
      model: config.model,
      effort: config.effort,
      source: config.source,
      message: reason,
    };
  } catch {
    return {
      ok: false,
      provider: config.provider,
      model: config.model,
      effort: config.effort,
      source: config.source,
      message: `${label} 서버에 연결하지 못했어요. 네트워크를 확인해 주세요.`,
    };
  }
}

function extractOpenAiResponsesText(data: any): string {
  if (typeof data?.output_text === "string" && data.output_text.trim()) return data.output_text;
  const contents = (data?.output ?? []).flatMap((x: any) =>
    x?.type === "message" ? (x.content ?? []) : [],
  );
  return contents
    .filter((x: any) => x?.type === "output_text" || typeof x?.text === "string")
    .map((x: any) => x.text ?? "")
    .join("");
}

function extractGeminiInteractionText(data: any): string {
  if (typeof data?.output_text === "string" && data.output_text.trim()) return data.output_text;
  if (Array.isArray(data?.outputs)) {
    const parts = data.outputs
      .filter((o: any) => o?.type === "text" && typeof o.text === "string")
      .map((o: any) => o.text);
    if (parts.length) return parts.join("");
  }
  if (Array.isArray(data?.candidates)) {
    return (
      data.candidates[0]?.content?.parts?.map((p: any) => p?.text ?? "").join("") ?? ""
    );
  }
  return "";
}

export async function generateJsonWithAi<T = unknown>(
  config: ResolvedAiConfig,
  params: {
    system: string;
    user: string;
    maxTokens?: number;
    timeoutMs?: number;
  },
): Promise<T> {
  if (!config.apiKey) throw new Error(`${PROVIDER_LABELS[config.provider]} API 키 없음`);
  const maxTokens = Math.max(params.maxTokens ?? 3200, config.effort === "xhigh" ? 6000 : 3200);
  const timeoutMs = params.timeoutMs ?? (config.effort === "xhigh" ? 75000 : 45000);

  if (config.provider === "openai") {
    const openAiEffort = config.effort;
    const bodyBase: Record<string, unknown> = {
      model: config.model,
      store: false,
      instructions: params.system,
      input: params.user,
      max_output_tokens: maxTokens,
      reasoning: { effort: openAiEffort },
      text: { format: { type: "json_object" } },
    };
    let r = await fetch("https://api.openai.com/v1/responses", {
      method: "POST",
      signal: AbortSignal.timeout(timeoutMs),
      headers: {
        Authorization: `Bearer ${config.apiKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(bodyBase),
    });
    // Retry with "high" if a specific model does not accept "xhigh", or without reasoning for non-reasoning models.
    if (!r.ok && r.status === 400) {
      const retryBody = { ...bodyBase };
      if (openAiEffort === "xhigh") retryBody.reasoning = { effort: "high" };
      else delete retryBody.reasoning;
      r = await fetch("https://api.openai.com/v1/responses", {
        method: "POST",
        signal: AbortSignal.timeout(timeoutMs),
        headers: {
          Authorization: `Bearer ${config.apiKey}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify(retryBody),
      });
    }
    if (!r.ok) throw new Error(`OpenAI HTTP ${r.status}`);
    const data = await r.json();
    return extractJsonObject<T>(extractOpenAiResponsesText(data));
  }

  if (config.provider === "gemini") {
    // Use Gemini Interactions API (modern API for Gemini 4 Hydrogen / Neon with native thinking_level).
    const r = await fetch("https://generativelanguage.googleapis.com/v1beta/interactions", {
      method: "POST",
      signal: AbortSignal.timeout(timeoutMs),
      headers: {
        "x-goog-api-key": config.apiKey,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        model: config.model,
        system_instruction: `${params.system}\n\n중요: 순수 JSON 객체 하나만 출력하세요.`,
        input: params.user,
        generation_config: {
          thinking_level: config.effort,
          max_output_tokens: maxTokens,
        },
        response_mime_type: "application/json",
      }),
    });
    if (!r.ok) {
      // Graceful fallback to generateContent if a legacy/custom Gemini model ID is entered.
      const fallbackUrl = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(config.model)}:generateContent`;
      const fr = await fetch(fallbackUrl, {
        method: "POST",
        signal: AbortSignal.timeout(timeoutMs),
        headers: {
          "x-goog-api-key": config.apiKey,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          systemInstruction: { parts: [{ text: params.system }] },
          contents: [{ role: "user", parts: [{ text: params.user }] }],
          generationConfig: {
            maxOutputTokens: maxTokens,
            responseMimeType: "application/json",
            thinkingConfig: { thinkingLevel: config.effort.toUpperCase() },
          },
        }),
      });
      if (!fr.ok) throw new Error(`Gemini HTTP ${fr.status}`);
      return extractJsonObject<T>(extractGeminiInteractionText(await fr.json()));
    }
    return extractJsonObject<T>(extractGeminiInteractionText(await r.json()));
  }

  // Anthropic Claude Messages API (claude-haiku-5-5 / sonnet-5-5 / opus-5-5 with output_config.effort)
  const anthropicBody: Record<string, unknown> = {
    model: config.model,
    max_tokens: maxTokens,
    output_config: { effort: config.effort },
    system: `${params.system}\n\n중요: 설명이나 마크다운 코드펜스 없이 순수 JSON 객체만 출력하세요.`,
    messages: [{ role: "user", content: params.user }],
  };
  let r = await fetch("https://api.anthropic.com/v1/messages", {
    method: "POST",
    signal: AbortSignal.timeout(timeoutMs),
    headers: {
      "x-api-key": config.apiKey,
      "anthropic-version": "2023-06-01",
      "Content-Type": "application/json",
    },
    body: JSON.stringify(anthropicBody),
  });
  if (!r.ok && r.status === 400) {
    const retryBody = { ...anthropicBody };
    delete retryBody.output_config;
    r = await fetch("https://api.anthropic.com/v1/messages", {
      method: "POST",
      signal: AbortSignal.timeout(timeoutMs),
      headers: {
        "x-api-key": config.apiKey,
        "anthropic-version": "2023-06-01",
        "Content-Type": "application/json",
      },
      body: JSON.stringify(retryBody),
    });
  }
  if (!r.ok) throw new Error(`Anthropic HTTP ${r.status}`);
  const data = (await r.json()) as {
    content?: Array<{ type?: string; text?: string }>;
  };
  const text = (data.content ?? [])
    .filter(b => b.type === "text" && typeof b.text === "string")
    .map(b => b.text)
    .join("");
  return extractJsonObject<T>(text);
}

export async function searchSeasonalWithAi<T = unknown>(
  config: ResolvedAiConfig,
  params: {
    instructions: string;
    inputJson: string;
    timeoutMs?: number;
  },
): Promise<T> {
  if (!config.apiKey) throw new Error(`${PROVIDER_LABELS[config.provider]} API 키 없음`);
  const timeoutMs = params.timeoutMs ?? 28000;
  // Keep seasonal web search responsive (cap effort at "low" unless user explicitly picked low/medium).
  const searchEffort: AiEffort = config.effort === "low" ? "low" : "low";

  if (config.provider === "openai") {
    const bodyBase: Record<string, unknown> = {
      model: config.model,
      store: false,
      max_output_tokens: 1800,
      reasoning: { effort: searchEffort },
      tools: [{ type: "web_search", search_context_size: "low" }],
      instructions: params.instructions,
      input: params.inputJson,
      text: {
        format: {
          type: "json_schema",
          name: "seasonal_context",
          strict: true,
          schema: {
            type: "object",
            additionalProperties: false,
            properties: {
              seasonSummary: { type: "string" },
              events: {
                type: "array",
                items: {
                  type: "object",
                  additionalProperties: false,
                  properties: {
                    title: { type: "string" },
                    area: { type: "string" },
                    timing: { type: "string" },
                    tip: { type: "string" },
                    sourceUrl: { type: ["string", "null"] },
                  },
                  required: ["title", "area", "timing", "tip", "sourceUrl"],
                },
              },
            },
            required: ["seasonSummary", "events"],
          },
        },
      },
    };
    let r = await fetch("https://api.openai.com/v1/responses", {
      method: "POST",
      signal: AbortSignal.timeout(timeoutMs),
      headers: {
        Authorization: `Bearer ${config.apiKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(bodyBase),
    });
    if (!r.ok && r.status === 400) {
      const retryBody = { ...bodyBase };
      delete retryBody.reasoning;
      r = await fetch("https://api.openai.com/v1/responses", {
        method: "POST",
        signal: AbortSignal.timeout(timeoutMs),
        headers: {
          Authorization: `Bearer ${config.apiKey}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify(retryBody),
      });
    }
    if (!r.ok) throw new Error(`OpenAI HTTP ${r.status}`);
    return extractJsonObject<T>(extractOpenAiResponsesText(await r.json()));
  }

  const jsonFormatHint = `${params.instructions}\n반드시 다음 JSON 객체 형식으로만 응답하세요: { "seasonSummary": string, "events": [{ "title": string, "area": string, "timing": string, "tip": string, "sourceUrl": string | null }] }`;

  if (config.provider === "gemini") {
    const r = await fetch("https://generativelanguage.googleapis.com/v1beta/interactions", {
      method: "POST",
      signal: AbortSignal.timeout(timeoutMs),
      headers: {
        "x-goog-api-key": config.apiKey,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        model: config.model,
        system_instruction: jsonFormatHint,
        input: params.inputJson,
        tools: [{ type: "google_search" }],
        generation_config: {
          thinking_level: searchEffort,
          max_output_tokens: 1800,
        },
      }),
    });
    if (!r.ok) throw new Error(`Gemini HTTP ${r.status}`);
    return extractJsonObject<T>(extractGeminiInteractionText(await r.json()));
  }

  // Anthropic Claude with native web_search (graceful fallback if web_search disabled on account).
  const anthropicHeaders = {
    "x-api-key": config.apiKey,
    "anthropic-version": "2023-06-01",
    "Content-Type": "application/json",
  };
  let r = await fetch("https://api.anthropic.com/v1/messages", {
    method: "POST",
    signal: AbortSignal.timeout(timeoutMs),
    headers: anthropicHeaders,
    body: JSON.stringify({
      model: config.model,
      max_tokens: 1800,
      output_config: { effort: searchEffort },
      system: jsonFormatHint,
      tools: [{ type: "web_search_20250305", name: "web_search", max_uses: 3 }],
      messages: [{ role: "user", content: params.inputJson }],
    }),
  });
  if (!r.ok && r.status === 400) {
    r = await fetch("https://api.anthropic.com/v1/messages", {
      method: "POST",
      signal: AbortSignal.timeout(timeoutMs),
      headers: anthropicHeaders,
      body: JSON.stringify({
        model: config.model,
        max_tokens: 1800,
        system: jsonFormatHint,
        messages: [{ role: "user", content: params.inputJson }],
      }),
    });
  }
  if (!r.ok) throw new Error(`Anthropic HTTP ${r.status}`);
  const data = (await r.json()) as {
    content?: Array<{ type?: string; text?: string }>;
  };
  const text = (data.content ?? [])
    .filter(b => b.type === "text" && typeof b.text === "string")
    .map(b => b.text)
    .join("");
  return extractJsonObject<T>(text);
}
