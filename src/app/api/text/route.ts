import { NextResponse, NextRequest } from "next/server";
import { Groq } from 'groq-sdk';

const MAX_INPUT_CHARS = 12000;
const RATE_LIMIT_WINDOW_MS = 60_000;
const RATE_LIMIT_MAX_REQUESTS = 10;
const requestCounts = new Map<string, { count: number; windowStart: number }>();

function getClientIp(req: NextRequest): string {
    const forwardedFor = req.headers.get("x-forwarded-for");
    if (forwardedFor) {
        return forwardedFor.split(",")[0]?.trim() || "unknown";
    }

    return req.headers.get("x-real-ip") || "unknown";
}

function isRateLimited(clientId: string): boolean {
    const now = Date.now();
    const existing = requestCounts.get(clientId);

    if (!existing || now - existing.windowStart > RATE_LIMIT_WINDOW_MS) {
        requestCounts.set(clientId, { count: 1, windowStart: now });
        return false;
    }

    if (existing.count >= RATE_LIMIT_MAX_REQUESTS) {
        return true;
    }

    existing.count += 1;
    requestCounts.set(clientId, existing);
    return false;
}

function isAuthorized(req: NextRequest): boolean {
    const configuredApiKey = process.env.SUMMARIZER_API_KEY;
    if (!configuredApiKey) {
        return false;
    }

    const providedApiKey = req.headers.get("x-api-key");
    const authHeader = req.headers.get("authorization");
    const bearerToken = authHeader?.startsWith("Bearer ") ? authHeader.slice(7).trim() : null;

    return providedApiKey === configuredApiKey || bearerToken === configuredApiKey;
}

export async function POST(req: NextRequest) {
    try {
        if (!isAuthorized(req)) {
            return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
        }

        const clientIp = getClientIp(req);
        if (isRateLimited(clientIp)) {
            return NextResponse.json({ error: "Too many requests. Try again later." }, { status: 429 });
        }

        let inputText: unknown;
        try {
            const body = await req.json();
            inputText = body?.inputText;
        } catch {
            return NextResponse.json({ error: "Invalid JSON body." }, { status: 400 });
        }

        if (typeof inputText !== "string") {
            return NextResponse.json({ error: "`inputText` must be a string." }, { status: 400 });
        }

        const normalizedInput = inputText.trim();
        if (!normalizedInput) {
            return NextResponse.json({ error: "`inputText` cannot be empty." }, { status: 400 });
        }

        if (normalizedInput.length > MAX_INPUT_CHARS) {
            return NextResponse.json(
                { error: `\`inputText\` is too long. Maximum allowed length is ${MAX_INPUT_CHARS} characters.` },
                { status: 413 }
            );
        }

        const groqApiKey = process.env.GROQ_API_KEY;
        if (!groqApiKey) {
            console.error("Missing GROQ_API_KEY");
            return NextResponse.json({ error: "Server configuration error." }, { status: 500 });
        }

        const groq = new Groq({ apiKey: groqApiKey });

        const chatCompletion = await groq.chat.completions.create({
            messages: [
                {
                    role: "system",
                    content: `You are a highly efficient text-summarizer AI. Provide a concise summary that captures the main points and key arguments.`
                },
                {
                    role: "user",
                    content: `summarize the following text:\n\n${normalizedInput}`
                }
            ],
            model: "llama3-8b-8192",
            temperature: 0.3,
            max_tokens: 512,
            top_p: 1,
            stream: false,  // Set to false unless you're handling streamed responses
            stop: null
        });

        const summary = chatCompletion.choices[0]?.message?.content || "No Summary Found";
        return NextResponse.json({ summary });
    } catch (error) {
        const message = error instanceof Error ? error.message : "unknown";
        console.error(`Summarization request failed: ${message}`);
        return NextResponse.json({ error: 'An error occurred while summarizing the text.' }, { status: 500 });
    }
}
