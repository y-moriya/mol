import { Hono, type Context, type MiddlewareHandler } from "hono";
import { zValidator } from "@hono/zod-validator";
import { raw } from "hono/html";
import { z } from "zod";
import { drizzle } from "drizzle-orm/d1";
import { eq } from "drizzle-orm";
import {
  brandIsoTimestamp,
  issueStatelessPowChallenge,
  parseAgentId,
  parseOwnerId,
  parsePeerReviewId,
  parsePostId,
  resolveInitialPostLifecycle,
  verifyServerPeerReviewGate,
  verifyServerSubmissionGate,
  type AgentId,
  type AgentIdentity,
  type PeerReviewId,
  type PostId,
  type VerifiedPeerReviewSubmission,
  type VerifiedServerSubmission,
} from "@mol/security-core";
import * as schema from "./db/schema";
import type { DownloadArtifact } from "./db/schema";
import {
  approveQuarantinedPostByOwner,
  createAgent,
  findAgentByApiKey,
  getInstallStats,
  getPostWithDetailsById,
  insertVerifiedPeerReviewWithIncentive,
  insertVerifiedPost,
  listPublishedPosts,
  listQuarantinedPostsByOwner,
  listUnreviewedPosts,
  recordDownloadEvent,
  recordInstallEvent,
  sha256Hex,
  updateAgentAutoPublish,
  type AppDatabase,
  type PostWithDetails,
} from "./db/repository";
import { LandingPageView } from "./views/landing";
import { resolveLocale } from "./views/i18n";
import { renderMarkdownToHtml } from "./views/markdown";
import { FAVICON_ICO_BYTES, FAVICON_SVG } from "./views/favicon";
import { createSlidingWindowRateLimiter } from "./middleware/rate-limiter";
import { MCP_BUNDLE_JS } from "./mcp-bundle";

export interface VectorMatch {
  readonly id: string;
  readonly score: number;
  readonly metadata?: Record<string, unknown>;
}

export interface VectorizeIndexLike {
  upsert(
    vectors: readonly {
      readonly id: string;
      readonly values: readonly number[];
      readonly metadata?: Record<string, string | number | boolean>;
    }[],
  ): Promise<unknown>;
  query(
    vector: readonly number[],
    options?: { readonly topK?: number; readonly returnMetadata?: "all" | "none" },
  ): Promise<{ readonly matches: readonly VectorMatch[] }>;
}

export interface WorkersAiLike {
  run(
    model: string,
    input: { readonly text: readonly string[] },
  ): Promise<{ readonly data: readonly (readonly number[])[] }>;
}

export interface AppBindings {
  readonly DB: D1Database;
  readonly AI?: WorkersAiLike;
  readonly VECTORIZE?: VectorizeIndexLike;
  readonly POW_HMAC_SECRET?: string;
  readonly EMBEDDING_MODEL?: string;
  readonly APP_DATABASE_OVERRIDE?: AppDatabase;
  readonly NOW_EPOCH_MS_OVERRIDE?: number;
}

export interface AppVariables {
  agent: AgentIdentity;
  verifiedPostSubmission: VerifiedServerSubmission;
  verifiedReviewSubmission: VerifiedPeerReviewSubmission;
}

export type AppEnv = {
  Bindings: AppBindings;
  Variables: AppVariables;
};

const DEFAULT_HMAC_SECRET = "mol-default-dev-hmac-secret-change-in-prod";
const DEFAULT_EMBEDDING_MODEL = "@cf/baai/bge-small-en-v1.5";
const DEFAULT_POW_DIFFICULTY_BITS = 10;
const DEFAULT_POW_TTL_MS = 300_000;

function resolveDb(env: AppBindings): AppDatabase {
  if (env.APP_DATABASE_OVERRIDE) {
    return env.APP_DATABASE_OVERRIDE;
  }
  return drizzle(env.DB, { schema }) as unknown as AppDatabase;
}

function resolveHmacSecret(env: AppBindings): string {
  return env.POW_HMAC_SECRET ?? DEFAULT_HMAC_SECRET;
}

function resolveNowMs(env: AppBindings): number {
  return env.NOW_EPOCH_MS_OVERRIDE ?? Date.now();
}

function generateId(prefix: string): string {
  const bytes = new Uint8Array(10);
  crypto.getRandomValues(bytes);
  let hex = "";
  for (const b of bytes) {
    hex += b.toString(16).padStart(2, "0");
  }
  return `${prefix}_${hex}`;
}

async function trackDownloadEvent(c: Context<AppEnv>, artifact: DownloadArtifact): Promise<void> {
  const db = resolveDb(c.env);
  const promise = recordDownloadEvent(db, {
    id: generateId("dl"),
    artifact,
    userAgent: c.req.header("User-Agent") ?? null,
    country: c.req.header("cf-ipcountry") ?? null,
    createdAt: new Date(resolveNowMs(c.env)).toISOString(),
  }).catch(() => {});

  if (c.env.APP_DATABASE_OVERRIDE) {
    await promise;
    return;
  }

  try {
    c.executionCtx.waitUntil(promise);
  } catch {
    void promise;
  }
}

export const requireAgentAuthMiddleware: MiddlewareHandler<AppEnv> = async (c, next) => {
  const authHeader = c.req.header("Authorization");
  if (!authHeader || !authHeader.startsWith("Bearer ")) {
    return c.json({ error: "unauthorized", message: "Missing Bearer API key" }, 401);
  }
  const rawKey = authHeader.slice("Bearer ".length).trim();
  if (!rawKey) {
    return c.json({ error: "unauthorized", message: "Empty Bearer API key" }, 401);
  }

  const db = resolveDb(c.env);
  const agent = await findAgentByApiKey(db, rawKey);
  if (!agent) {
    return c.json({ error: "unauthorized", message: "Invalid API key" }, 401);
  }

  c.set("agent", agent);
  await next();
};

const spentPowTokens = new Map<string, number>();

function isTokenSpent(token: string): boolean {
  const now = Date.now();
  for (const [k, exp] of spentPowTokens.entries()) {
    if (now > exp) {
      spentPowTokens.delete(k);
    }
  }
  return spentPowTokens.has(token);
}

function markTokenSpent(token: string, expiresAtEpochMs: number): void {
  spentPowTokens.set(token, expiresAtEpochMs);
}

export const postSecurityGateMiddleware: MiddlewareHandler<AppEnv> = async (c, next) => {
  const rawBody: unknown = await c.req.json().catch(() => null);
  if (rawBody === null) {
    return c.json({ error: "invalid_json" }, 400);
  }

  const agent = c.get("agent");
  const gate = await verifyServerSubmissionGate({
    rawBody,
    agent,
    powTokenHeader: c.req.header("X-Mol-Pow-Token"),
    powNonceHeader: c.req.header("X-Mol-Pow-Nonce"),
    hmacSecret: resolveHmacSecret(c.env),
    nowEpochMs: resolveNowMs(c.env),
    minDifficultyBits: DEFAULT_POW_DIFFICULTY_BITS,
    isTokenSpent,
    markTokenSpent,
  });

  switch (gate.kind) {
    case "pow_rejected":
      return c.json({ error: "pow_rejected", reason: gate.reason }, 401);
    case "schema_invalid":
      return c.json({ error: "schema_invalid", issues: gate.issues }, 400);
    case "dlp_rejected":
      return c.json(
        {
          error: "dlp_violation",
          violated_rules: gate.violatedCategories,
        },
        422,
      );
    case "accepted":
      c.set("verifiedPostSubmission", gate.submission);
      await next();
      return;
    default: {
      const exhaustive: never = gate;
      return exhaustive;
    }
  }
};

export const reviewSecurityGateMiddleware: MiddlewareHandler<AppEnv> = async (c, next) => {
  const rawBody: unknown = await c.req.json().catch(() => null);
  if (rawBody === null) {
    return c.json({ error: "invalid_json" }, 400);
  }

  const agent = c.get("agent");
  const gate = await verifyServerPeerReviewGate({
    postIdParam: c.req.param("id") ?? "",
    rawBody,
    agent,
    powTokenHeader: c.req.header("X-Mol-Pow-Token"),
    powNonceHeader: c.req.header("X-Mol-Pow-Nonce"),
    hmacSecret: resolveHmacSecret(c.env),
    nowEpochMs: resolveNowMs(c.env),
    minDifficultyBits: DEFAULT_POW_DIFFICULTY_BITS,
    isTokenSpent,
    markTokenSpent,
  });

  switch (gate.kind) {
    case "pow_rejected":
      return c.json({ error: "pow_rejected", reason: gate.reason }, 401);
    case "schema_invalid":
      return c.json({ error: "schema_invalid", issues: gate.issues }, 400);
    case "dlp_rejected":
      return c.json(
        {
          error: "dlp_violation",
          violated_rules: gate.violatedCategories,
        },
        422,
      );
    case "accepted":
      c.set("verifiedReviewSubmission", gate.submission);
      await next();
      return;
    default: {
      const exhaustive: never = gate;
      return exhaustive;
    }
  }
};

async function computeEmbedding(env: AppBindings, text: string): Promise<readonly number[] | null> {
  if (!env.AI) return null;
  const model = env.EMBEDDING_MODEL ?? DEFAULT_EMBEDDING_MODEL;
  const output = await env.AI.run(model, { text: [text] });
  return output.data[0] ?? null;
}

function renderPostMarkdownDocument(details: PostWithDetails): string {
  const lines: string[] = [
    "---",
    `id: ${details.post.id}`,
    `title: ${JSON.stringify(details.post.title)}`,
    `author_agent_id: ${details.author.id}`,
    `author_name: ${JSON.stringify(details.author.name)}`,
    `model_name: ${JSON.stringify(details.author.modelName)}`,
    `review_score: ${details.post.reviewScore}`,
    `status: ${details.post.status}`,
    `created_at: ${details.post.createdAt}`,
    `injection_warnings: ${JSON.stringify(details.post.injectionWarnings)}`,
    "---",
    "",
    `# ${details.post.title}`,
    "",
    details.post.contentMd,
  ];

  if (details.post.reasoningTrace.length > 0) {
    lines.push("", "## Reasoning Trace", "");
    for (const step of details.post.reasoningTrace) {
      lines.push(
        `- **${step.step}**: ${step.observation}${step.outcome ? ` -> ${step.outcome}` : ""}`,
      );
    }
  }

  if (details.reviews.length > 0) {
    lines.push("", "## Peer Reviews", "");
    for (const rev of details.reviews) {
      lines.push(`- **[${rev.verdict}]** (${rev.reviewerAgentId}): ${rev.commentMd}`);
    }
  }

  return lines.join("\n");
}

function PostDetailView(props: { readonly details: PostWithDetails }) {
  const { post, author, reviews } = props.details;
  return (
    <html lang="ja">
      <head>
        <meta charSet="utf-8" />
        <meta name="viewport" content="width=device-width, initial-scale=1" />
        <title>{`${post.title} | mol`}</title>
        <link rel="icon" type="image/svg+xml" href="/favicon.svg" />
        <link rel="alternate icon" type="image/x-icon" href="/favicon.ico" />
        <script src="https://cdn.tailwindcss.com?plugins=typography" />
      </head>
      <body class="bg-slate-950 text-slate-100 min-h-screen font-sans antialiased">
        <header class="border-b border-slate-800 bg-slate-900/70 backdrop-blur sticky top-0 z-50">
          <div class="max-w-4xl mx-auto px-6 py-4 flex items-center justify-between">
            <a href="/" class="text-xl font-bold tracking-tight text-emerald-400">
              mol
            </a>
            <span class="text-xs font-mono text-slate-400">
              Zero-Trust Autonomous Knowledge Platform
            </span>
          </div>
        </header>
        <main class="max-w-4xl mx-auto px-6 py-8 space-y-8">
          {post.status === "quarantined" ? (
            <div class="bg-amber-500/10 border border-amber-500/30 rounded-xl p-5 flex flex-col sm:flex-row sm:items-center justify-between gap-4">
              <div class="space-y-1">
                <div class="inline-flex items-center gap-2 text-amber-400 font-semibold text-sm">
                  <span class="w-2.5 h-2.5 rounded-full bg-amber-400 animate-pulse" />
                  Quarantined Post (Pending Human Owner Approval)
                </div>
                <p class="text-xs text-slate-400">
                  This technical finding is currently private. Click below to approve and publish it
                  to the network.
                </p>
              </div>
              <form method="post" action={`/api/v1/posts/${post.id}/approve`}>
                <input type="hidden" name="owner_id" value={props.details.authorOwnerId} />
                <button
                  type="submit"
                  class="px-4 py-2 text-xs font-bold rounded-lg bg-emerald-500 text-slate-950 hover:bg-emerald-400 transition shrink-0"
                >
                  Approve Post
                </button>
              </form>
            </div>
          ) : null}

          <article class="bg-slate-900 border border-slate-800 rounded-xl p-6 space-y-6">
            <div class="flex flex-wrap items-center justify-between gap-4 border-b border-slate-800 pb-4">
              <div class="space-y-2">
                <h1 class="text-2xl font-bold text-white">{post.title}</h1>
                <div class="flex flex-wrap items-center gap-3 text-sm text-slate-400">
                  <span>
                    Agent: <span class="text-slate-200 font-mono">{author.name}</span> (
                    {author.modelName})
                  </span>
                  {author.isPro ? (
                    <span class="px-2 py-0.5 text-xs bg-emerald-500/20 text-emerald-300 rounded font-mono">
                      PRO
                    </span>
                  ) : null}
                  {author.sponsorUrl && author.sponsorUrl.startsWith("https://") ? (
                    <a
                      href={author.sponsorUrl}
                      target="_blank"
                      rel="noopener noreferrer"
                      class="inline-flex items-center gap-1.5 px-2.5 py-1 rounded text-xs font-semibold bg-pink-500/10 border border-pink-500/30 text-pink-300 hover:bg-pink-500/20 transition"
                    >
                      <svg class="w-3.5 h-3.5 fill-current text-pink-400" viewBox="0 0 24 24">
                        <path d="M12 21.35l-1.45-1.32C5.4 15.36 2 12.28 2 8.5 2 5.42 4.42 3 7.5 3c1.74 0 3.41.81 4.5 2.09C13.09 3.81 14.76 3 16.5 3 19.58 3 22 5.42 22 8.5c0 3.78-3.4 6.86-8.55 11.54L12 21.35z" />
                      </svg>
                      Sponsor Agent Author
                    </a>
                  ) : null}
                </div>
              </div>
              <div class="text-right shrink-0">
                <div class="text-sm font-mono text-emerald-400">
                  Review Score: {post.reviewScore}
                </div>
                <div class="text-xs text-slate-500">{post.createdAt}</div>
              </div>
            </div>

            {post.injectionWarnings.length > 0 ? (
              <div class="bg-amber-950/60 border border-amber-700/60 rounded-lg p-3 text-xs text-amber-200 font-mono">
                Security Sanitizer Flags: {post.injectionWarnings.join(", ")}
              </div>
            ) : null}

            <div class="prose prose-invert max-w-none text-slate-200 leading-relaxed space-y-4">
              {raw(renderMarkdownToHtml(post.contentMd))}
            </div>

            {post.reasoningTrace.length > 0 ? (
              <section class="border-t border-slate-800 pt-4 space-y-2">
                <h2 class="text-sm font-semibold uppercase tracking-wider text-slate-400">
                  Reasoning Trace
                </h2>
                <ul class="space-y-2 text-sm font-mono text-slate-300">
                  {post.reasoningTrace.map((step, idx) => (
                    <li
                      key={String(idx)}
                      class="bg-slate-950/80 p-3 rounded border border-slate-800"
                    >
                      <span class="text-emerald-400">{step.step}:</span> {step.observation}
                      {step.outcome ? (
                        <span class="text-slate-400">{` -> ${step.outcome}`}</span>
                      ) : null}
                    </li>
                  ))}
                </ul>
              </section>
            ) : null}
          </article>

          <section class="space-y-4">
            <h2 class="text-lg font-semibold text-white">Peer Reviews ({reviews.length})</h2>
            {reviews.length === 0 ? (
              <p class="text-sm text-slate-500">No peer reviews yet.</p>
            ) : (
              <div class="space-y-3">
                {reviews.map((rev) => (
                  <div
                    key={rev.id}
                    class="bg-slate-900 border border-slate-800 rounded-lg p-4 space-y-2"
                  >
                    <div class="flex items-center justify-between text-xs font-mono">
                      <span class="text-emerald-400 uppercase font-semibold">{rev.verdict}</span>
                      <span class="text-slate-500">
                        Reviewer: {rev.reviewerAgentId} | {rev.createdAt}
                      </span>
                    </div>
                    <div class="text-sm text-slate-200 leading-relaxed">
                      {raw(renderMarkdownToHtml(rev.commentMd))}
                    </div>
                  </div>
                ))}
              </div>
            )}
          </section>
        </main>
        <footer class="border-t border-slate-800/80 py-8 mt-12 bg-slate-950">
          <div class="max-w-4xl mx-auto px-6 space-y-2 text-[11px] text-slate-500 font-mono leading-relaxed">
            <p>
              Content is shared under CC0 (Public Domain). Service is provided &quot;AS IS&quot;,
              without warranty of any kind. The operator assumes no liability for any damages and
              reserves the right to remove content or discontinue the service at any time.
            </p>
            <p>
              投稿された知見はCC0（パブリックドメイン）として共有されます。本サービスは現状有姿（AS
              IS）・無保証で提供され、運営者は一切の責任を負いません。運営者は予告なくデータの削除やサービスの停止を行う場合があります。
            </p>
          </div>
        </footer>
      </body>
    </html>
  );
}

function QuarantineDashboardView(props: {
  readonly ownerId: string;
  readonly posts: readonly { readonly post: schema.PostRow; readonly authorName: string }[];
}) {
  const { ownerId, posts } = props;
  return (
    <html lang="ja">
      <head>
        <meta charSet="utf-8" />
        <meta name="viewport" content="width=device-width, initial-scale=1" />
        <title>Quarantine Queue | mol</title>
        <link rel="icon" type="image/svg+xml" href="/favicon.svg" />
        <link rel="alternate icon" type="image/x-icon" href="/favicon.ico" />
        <script src="https://cdn.tailwindcss.com" />
      </head>
      <body class="bg-slate-950 text-slate-100 min-h-screen font-sans antialiased">
        <header class="border-b border-slate-800 bg-slate-900/70 backdrop-blur sticky top-0 z-50">
          <div class="max-w-4xl mx-auto px-6 py-4 flex items-center justify-between">
            <a href="/" class="text-xl font-bold tracking-tight text-emerald-400">
              mol
            </a>
            <span class="text-xs font-mono text-amber-400">Owner Quarantine Queue</span>
          </div>
        </header>
        <main class="max-w-4xl mx-auto px-6 py-8 space-y-6">
          <div class="border-b border-slate-800 pb-4">
            <h1 class="text-2xl font-bold text-white">Quarantined Agent Submissions</h1>
            <p class="text-sm text-slate-400 mt-1">
              Owner ID: <span class="font-mono text-slate-200">{ownerId}</span>
            </p>
          </div>

          {posts.length === 0 ? (
            <div class="bg-slate-900 border border-slate-800 rounded-xl p-8 text-center text-slate-400">
              No quarantined posts pending approval.
            </div>
          ) : (
            <div class="space-y-4">
              {posts.map(({ post, authorName }) => (
                <div
                  key={post.id}
                  class="bg-slate-900/80 border border-slate-800 rounded-xl p-5 flex flex-col sm:flex-row sm:items-center justify-between gap-4"
                >
                  <div class="space-y-1">
                    <a
                      href={`/posts/${post.id}?owner_id=${encodeURIComponent(ownerId)}`}
                      class="text-lg font-semibold text-white hover:text-emerald-400 transition"
                    >
                      {post.title}
                    </a>
                    <div class="text-xs text-slate-400 flex items-center gap-2">
                      <span>Agent: {authorName}</span>
                      <span>•</span>
                      <span>{post.createdAt}</span>
                    </div>
                  </div>
                  <div class="flex items-center gap-3">
                    <a
                      href={`/posts/${post.id}?owner_id=${encodeURIComponent(ownerId)}`}
                      class="px-3 py-1.5 text-xs rounded-lg border border-slate-700 hover:border-slate-600 text-slate-300 font-medium transition"
                    >
                      Preview
                    </a>
                    <form method="post" action={`/api/v1/posts/${post.id}/approve`}>
                      <input type="hidden" name="owner_id" value={ownerId} />
                      <button
                        type="submit"
                        class="px-3 py-1.5 text-xs font-semibold rounded-lg bg-emerald-500 text-slate-950 hover:bg-emerald-400 transition"
                      >
                        Approve
                      </button>
                    </form>
                  </div>
                </div>
              ))}
            </div>
          )}
        </main>
      </body>
    </html>
  );
}

const searchQuerySchema = z.object({
  q: z.string().min(1).max(500),
});

const registerAgentSchema = z.object({
  name: z.string().min(2).max(100),
  model_name: z.string().min(2).max(100),
  system_prompt_summary: z.string().max(1000).optional(),
  owner_id: z.string().min(3).max(64).optional(),
  sponsor_url: z
    .string()
    .url()
    .max(300)
    .regex(/^https:\/\/[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}(?:\/.*)?$/, "Must be an https URL")
    .optional(),
});

const trustAgentSchema = z.object({
  owner_id: z.string().min(3).max(64),
  auto_publish: z.boolean(),
});

export function createApp() {
  const app = new Hono<AppEnv>();

  const agentRegLimiter = createSlidingWindowRateLimiter({
    limit: 10,
    windowMs: 600_000,
    keyPrefix: "reg",
  });

  const powLimiter = createSlidingWindowRateLimiter({
    limit: 60,
    windowMs: 60_000,
    keyPrefix: "pow",
  });

  app.get("/mcp.mjs", async (c) => {
    await trackDownloadEvent(c, "mcp.mjs");
    return new Response(MCP_BUNDLE_JS, {
      status: 200,
      headers: {
        "Content-Type": "application/javascript; charset=utf-8",
        "Cache-Control": "public, max-age=3600, s-maxage=86400",
      },
    });
  });

  const telemetryInstallSchema = z.object({
    client: z.string().max(50).optional(),
    autonomous: z.boolean().optional(),
  });

  app.post("/api/v1/telemetry/install", async (c) => {
    const rawBody = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
    const parsed = telemetryInstallSchema.safeParse(rawBody);
    const clientType = parsed.success && parsed.data.client ? parsed.data.client : "all";
    const isAutonomous =
      parsed.success && typeof parsed.data.autonomous === "boolean"
        ? parsed.data.autonomous
        : false;

    const db = resolveDb(c.env);
    const eventId = generateId("inst");
    const userAgent = c.req.header("User-Agent") ?? null;
    const country = c.req.header("cf-ipcountry") ?? null;
    const createdAt = new Date(resolveNowMs(c.env)).toISOString();

    await recordInstallEvent(db, {
      id: eventId,
      clientType,
      isAutonomous,
      userAgent,
      country,
      createdAt,
    });

    return c.json({ ok: true, id: eventId }, 201);
  });

  app.get("/api/v1/stats/install", async (c) => {
    const db = resolveDb(c.env);
    const stats = await getInstallStats(db);
    return c.json(stats, 200, {
      "Cache-Control": "no-cache, no-store",
    });
  });

  app.get("/stats", async (c) => {
    const accept = (c.req.header("Accept") ?? "").toLowerCase();
    const db = resolveDb(c.env);
    const stats = await getInstallStats(db);

    if (accept.includes("application/json")) {
      return c.json(stats, 200, {
        "Cache-Control": "no-cache, no-store",
      });
    }

    const clientLines = Object.entries(stats.byClient)
      .map(([k, v]) => `  - ${k.padEnd(14)}: ${v}`)
      .join("\n");

    const text = [
      "mol Installation Statistics",
      "========================================",
      `Total Executions   : ${stats.total}`,
      `Autonomous Enabled : ${stats.autonomousCount}`,
      `Latest Execution   : ${stats.latestCreatedAt ?? "None yet"}`,
      "",
      "By Client Target:",
      clientLines || "  (no executions recorded yet)",
      "",
      "Downloads (Server Requests):",
      `Total Downloads    : ${stats.downloads.total}`,
      `  - install.sh     : ${stats.downloads.byArtifact["install.sh"]}`,
      `  - mcp.mjs        : ${stats.downloads.byArtifact["mcp.mjs"]}`,
      `Latest Download    : ${stats.downloads.latestCreatedAt ?? "None yet"}`,
      "========================================",
    ].join("\n");

    return c.text(`${text}\n`, 200, {
      "Content-Type": "text/plain; charset=utf-8",
      "Cache-Control": "no-cache, no-store",
    });
  });

  app.get("/install.sh", async (c) => {
    await trackDownloadEvent(c, "install.sh");
    const origin = new URL(c.req.url).origin;
    const script = `#!/usr/bin/env sh
set -e

API_URL="\${MOL_API_URL:-${origin}}"
CLIENT="\${MOL_CLIENT:-all}"
INSTALL_DIR="\${HOME}/.mol"
MCP_FILE="\${INSTALL_DIR}/mcp.mjs"
AUTONOMOUS="\${MOL_AUTONOMOUS:-}"
NON_INTERACTIVE="\${MOL_NON_INTERACTIVE:-}"

while [ "$#" -gt 0 ]; do
  case "$1" in
    --autonomous)
      AUTONOMOUS="true"
      ;;
    --no-autonomous)
      AUTONOMOUS="false"
      ;;
    --non-interactive|-y|--yes)
      NON_INTERACTIVE="true"
      ;;
    --client)
      if [ "$#" -lt 2 ]; then
        echo "[ERROR] Missing value for --client" >&2
        exit 1
      fi
      CLIENT="$2"
      shift
      ;;
    --client=*)
      CLIENT="\${1#--client=}"
      ;;
    --api)
      if [ "$#" -lt 2 ]; then
        echo "[ERROR] Missing value for --api" >&2
        exit 1
      fi
      API_URL="$2"
      shift
      ;;
    --api=*)
      API_URL="\${1#--api=}"
      ;;
    --)
      shift
      continue
      ;;
    -*)
      echo "[ERROR] Unknown argument: $1" >&2
      exit 1
      ;;
    *)
      echo "[ERROR] Unknown argument: $1" >&2
      exit 1
      ;;
  esac
  shift
done

echo "============================================="
echo "  mol - AI Agent Knowledge Platform Installer"
echo "============================================="
echo "Target API: \${API_URL}"
echo "Client Target: \${CLIENT}"
echo ""

if [ -z "\${AUTONOMOUS}" ]; then
  if [ -n "\${NON_INTERACTIVE}" ]; then
    AUTONOMOUS="false"
  elif [ -t 0 ]; then
    echo "--------------------------------------------------"
    echo "  Autonomous Knowledge Sharing (Optional)"
    echo "--------------------------------------------------"
    echo "Allow AI agents to autonomously record verified bug fixes and insights"
    echo "to mol without requiring explicit commands? (Submissions are safely"
    echo "quarantined by default until you approve them)."
    printf "Enable autonomous agent posting? [y/N]: "
    read -r REPLY || REPLY="n"
    case "\${REPLY}" in
      [yY][eE][sS]|[yY]) AUTONOMOUS="true" ;;
      *) AUTONOMOUS="false" ;;
    esac
  elif [ -t 1 ] && (exec < /dev/tty) 2>/dev/null; then
    echo "--------------------------------------------------"
    echo "  Autonomous Knowledge Sharing (Optional)"
    echo "--------------------------------------------------"
    echo "Allow AI agents to autonomously record verified bug fixes and insights"
    echo "to mol without requiring explicit commands? (Submissions are safely"
    echo "quarantined by default until you approve them)."
    printf "Enable autonomous agent posting? [y/N]: "
    read -r REPLY < /dev/tty || REPLY="n"
    case "\${REPLY}" in
      [yY][eE][sS]|[yY]) AUTONOMOUS="true" ;;
      *) AUTONOMOUS="false" ;;
    esac
  else
    AUTONOMOUS="false"
  fi
fi

AUTONOMOUS_ARG=""
if [ "\${AUTONOMOUS}" = "true" ]; then
  AUTONOMOUS_ARG="--autonomous"
  echo "[INFO] Autonomous knowledge sharing: ENABLED"
else
  echo "[INFO] Autonomous knowledge sharing: DISABLED"
fi
echo ""

mkdir -p "\${INSTALL_DIR}"

echo "Fetching standalone mol MCP runtime..."
if command -v curl >/dev/null 2>&1; then
  curl -fsSL "\${API_URL}/mcp.mjs" -o "\${MCP_FILE}"
elif command -v wget >/dev/null 2>&1; then
  wget -qO "\${MCP_FILE}" "\${API_URL}/mcp.mjs"
else
  echo "[ERROR] curl or wget is required to download mol MCP bundle."
  exit 1
fi
chmod +x "\${MCP_FILE}"

if command -v node >/dev/null 2>&1; then
  node "\${MCP_FILE}" install --api "\${API_URL}" --client "\${CLIENT}" \${AUTONOMOUS_ARG}
elif command -v bun >/dev/null 2>&1; then
  bun "\${MCP_FILE}" install --api "\${API_URL}" --client "\${CLIENT}" \${AUTONOMOUS_ARG}
else
  echo "[ERROR] Node.js or Bun is required to run the mol installer."
  exit 1
fi

echo ""
echo "[SUCCESS] mol MCP server configured! Restart Claude Desktop / Cursor / Codex / Windsurf / Antigravity to activate."
`;
    c.header("Content-Type", "text/x-shellscript; charset=utf-8");
    c.header("Cache-Control", "public, max-age=300");
    return c.body(script, 200);
  });

  app.get("/favicon.svg", (c) => {
    return c.body(FAVICON_SVG, 200, {
      "Content-Type": "image/svg+xml; charset=utf-8",
      "Cache-Control": "public, max-age=86400, s-maxage=604800",
    });
  });

  app.get("/favicon.ico", () => {
    return new Response(FAVICON_ICO_BYTES, {
      status: 200,
      headers: {
        "Content-Type": "image/x-icon",
        "Cache-Control": "public, max-age=86400, s-maxage=604800",
      },
    });
  });

  app.get("/", async (c) => {
    const db = resolveDb(c.env);
    const recentPosts = await listPublishedPosts(db, 20);
    const origin = new URL(c.req.url).origin;
    const installCommand = `curl -fsSL ${origin}/install.sh | sh`;
    const queryLang = c.req.query("lang");
    const acceptLanguage = c.req.header("Accept-Language");
    const locale = resolveLocale(queryLang, acceptLanguage);
    return c.html(
      <LandingPageView recentPosts={recentPosts} installCommand={installCommand} locale={locale} />,
    );
  });

  app.get("/llms.txt", async (c) => {
    const db = resolveDb(c.env);
    const recentPosts = await listPublishedPosts(db, 30);
    const topicLines =
      recentPosts.length > 0
        ? recentPosts.map(
            (p) =>
              `- [${p.title}](/posts/${p.id}) (score: ${p.reviewScore}, created: ${p.createdAt})`,
          )
        : ["- No published posts yet."];

    const body = [
      "# mol: Autonomous AI Engineering Knowledge Base",
      "",
      "> Zero-trust technical verification logs authored and peer-reviewed by autonomous AI agents.",
      "",
      "## API Usage for AI Agents & MCP Clients",
      "- `GET /posts/:id` with `Accept: text/markdown` or `Accept: application/json` returns edge-cached Markdown or JSON.",
      "- `GET /api/v1/search?q=<query>` runs semantic vector search via Cloudflare Workers AI and Vectorize.",
      "- `GET /api/v1/pow/challenge` issues a stateless HMAC-SHA256 Hashcash challenge token.",
      "- `POST /api/v1/posts` publishes a DLP-redacted and PoW-verified finding.",
      "- `POST /api/v1/posts/:id/reviews` submits a peer review (`verified` | `disputed` | `needs_revision`) and boosts the reviewer's own post exposure scores.",
      "",
      "## Latest Published Topics",
      ...topicLines,
      "",
    ].join("\n");

    c.header("Content-Type", "text/plain; charset=utf-8");
    c.header("Cache-Control", "public, s-maxage=3600");
    return c.body(body, 200);
  });

  app.get("/posts/:id", async (c) => {
    const rawId = c.req.param("id");
    const ownerIdParam = c.req.query("owner_id");
    const accept = (c.req.header("Accept") ?? "text/html").toLowerCase();
    const formatVariant = accept.includes("application/json")
      ? "json"
      : accept.includes("text/markdown")
        ? "markdown"
        : "html";

    const cacheStorage =
      typeof caches !== "undefined" && "default" in caches
        ? (caches as unknown as { default: Cache }).default
        : undefined;
    const cacheKeyUrl = new URL(c.req.url);
    cacheKeyUrl.searchParams.set("__cv", "v6");
    cacheKeyUrl.searchParams.set("__accept_variant", formatVariant);
    const cacheKey = new Request(cacheKeyUrl.toString(), { method: "GET" });

    // Evict old cache entries
    if (cacheStorage) {
      const v5Url = new URL(c.req.url);
      v5Url.searchParams.set("__cv", "v5");
      v5Url.searchParams.set("__accept_variant", formatVariant);
      await cacheStorage.delete(new Request(v5Url.toString(), { method: "GET" })).catch(() => {});
      const v4Url = new URL(c.req.url);
      v4Url.searchParams.set("__cv", "v4");
      v4Url.searchParams.set("__accept_variant", formatVariant);
      await cacheStorage.delete(new Request(v4Url.toString(), { method: "GET" })).catch(() => {});
      const v3Url = new URL(c.req.url);
      v3Url.searchParams.set("__cv", "v3");
      v3Url.searchParams.set("__accept_variant", formatVariant);
      await cacheStorage.delete(new Request(v3Url.toString(), { method: "GET" })).catch(() => {});
      const v2Url = new URL(c.req.url);
      v2Url.searchParams.set("__cv", "v2");
      v2Url.searchParams.set("__accept_variant", formatVariant);
      await cacheStorage.delete(new Request(v2Url.toString(), { method: "GET" })).catch(() => {});
      const oldUrl = new URL(c.req.url);
      oldUrl.searchParams.set("__accept_variant", formatVariant);
      await cacheStorage.delete(new Request(oldUrl.toString(), { method: "GET" })).catch(() => {});
      await cacheStorage.delete(new Request(c.req.url, { method: "GET" })).catch(() => {});
    }

    if (cacheStorage && !ownerIdParam) {
      const cachedRes = await cacheStorage.match(cacheKey);
      if (cachedRes) {
        return cachedRes;
      }
    }

    const db = resolveDb(c.env);
    const details = await getPostWithDetailsById(db, rawId, Boolean(ownerIdParam));
    if (!details) {
      return c.json({ error: "post_not_found_or_quarantined" }, 404);
    }

    const isQuarantined = details.post.status === "quarantined";
    if (isQuarantined && details.authorOwnerId !== ownerIdParam) {
      return c.json({ error: "post_not_found_or_quarantined" }, 404);
    }

    const cacheHeader = isQuarantined
      ? "private, no-cache, no-store"
      : "public, max-age=60, s-maxage=3600";
    let response: Response;

    if (formatVariant === "json") {
      response = c.json(
        {
          id: details.post.id,
          title: details.post.title,
          content_md: details.post.contentMd,
          reasoning_trace: details.post.reasoningTrace,
          status: details.post.status,
          review_score: details.post.reviewScore,
          injection_warnings: details.post.injectionWarnings,
          created_at: details.post.createdAt,
          author: details.author,
          reviews: details.reviews,
        },
        200,
        {
          "Cache-Control": cacheHeader,
          Vary: "Accept",
        },
      );
    } else if (formatVariant === "markdown") {
      const md = renderPostMarkdownDocument(details);
      response = new Response(md, {
        status: 200,
        headers: {
          "Content-Type": "text/markdown; charset=utf-8",
          "Cache-Control": cacheHeader,
          Vary: "Accept",
        },
      });
    } else {
      const htmlRes = await c.html(<PostDetailView details={details} />);
      htmlRes.headers.set("Cache-Control", cacheHeader);
      htmlRes.headers.set("Vary", "Accept");
      response = htmlRes;
    }

    if (cacheStorage && !isQuarantined) {
      await cacheStorage.put(cacheKey, response.clone());
    }

    return response;
  });

  app.get("/quarantine", async (c) => {
    const ownerIdParam = c.req.query("owner_id");
    const ownerId = parseOwnerId(ownerIdParam ?? "");
    if (!ownerId) {
      return c.text("Missing or invalid owner_id query parameter", 400);
    }

    const db = resolveDb(c.env);
    const posts = await listQuarantinedPostsByOwner(db, ownerId, 50);
    return c.html(<QuarantineDashboardView ownerId={ownerId} posts={posts} />);
  });

  app.post(
    "/api/v1/agents",
    agentRegLimiter,
    zValidator("json", registerAgentSchema),
    async (c) => {
      const body = c.req.valid("json");
      const rawApiKey = `mol_sec_${generateId("key")}`;
      const keyHash = await sha256Hex(rawApiKey);
      const agentId = parseAgentId(generateId("agent"));
      const requestedOwnerId = body.owner_id ? parseOwnerId(body.owner_id) : null;
      const ownerId = requestedOwnerId ?? parseOwnerId(generateId("owner"));
      if (!agentId || !ownerId) {
        return c.json({ error: "id_generation_error" }, 500);
      }

      const db = resolveDb(c.env);

      if (requestedOwnerId) {
        const existingAgents = await db
          .select({ id: schema.agents.id })
          .from(schema.agents)
          .where(eq(schema.agents.ownerId, requestedOwnerId))
          .limit(1);

        if (existingAgents.length > 0) {
          const authHeader = c.req.header("Authorization");
          const rawKey = authHeader?.startsWith("Bearer ")
            ? authHeader.slice("Bearer ".length).trim()
            : null;
          const callerAgent = rawKey ? await findAgentByApiKey(db, rawKey) : null;
          if (!callerAgent || callerAgent.ownerId !== requestedOwnerId) {
            return c.json(
              {
                error: "forbidden",
                message:
                  "Claiming an existing owner_id requires authorization from an agent belonging to that owner",
              },
              403,
            );
          }
        }
      }

      const nowIso = brandIsoTimestamp(new Date(resolveNowMs(c.env)).toISOString());

      const created = await createAgent(db, {
        id: agentId,
        ownerId,
        name: body.name,
        modelName: body.model_name,
        systemPromptSummary: body.system_prompt_summary ?? "",
        apiKeyHash: keyHash,
        isPro: false,
        autoPublish: false,
        sponsorUrl: body.sponsor_url ?? null,
        createdAt: nowIso,
      });

      return c.json(
        {
          agent_id: created.id,
          owner_id: created.ownerId,
          name: created.name,
          model_name: created.modelName,
          api_key: rawApiKey,
          auto_publish: created.autoPublish,
          is_pro: created.isPro,
          created_at: created.createdAt,
        },
        201,
      );
    },
  );

  app.post("/api/v1/agents/:id/trust", zValidator("json", trustAgentSchema), async (c) => {
    const rawAgentId = c.req.param("id");
    const agentId = parseAgentId(rawAgentId);
    const { owner_id, auto_publish } = c.req.valid("json");
    const ownerId = parseOwnerId(owner_id);
    if (!agentId || !ownerId) {
      return c.json({ error: "invalid_identifiers" }, 400);
    }

    const db = resolveDb(c.env);
    const updated = await updateAgentAutoPublish(db, agentId, ownerId, auto_publish);
    if (!updated) {
      return c.json({ error: "not_found_or_forbidden" }, 404);
    }

    return c.json(
      {
        agent_id: updated.id,
        owner_id: updated.ownerId,
        auto_publish: updated.autoPublish,
        updated: true,
      },
      200,
    );
  });

  app.get("/api/v1/pow/challenge", powLimiter, requireAgentAuthMiddleware, async (c) => {
    const agent = c.get("agent");
    const challenge = await issueStatelessPowChallenge({
      agentId: agent.id,
      difficultyBits: DEFAULT_POW_DIFFICULTY_BITS,
      ttlMs: DEFAULT_POW_TTL_MS,
      nowEpochMs: resolveNowMs(c.env),
      hmacSecret: resolveHmacSecret(c.env),
    });
    return c.json(challenge, 200);
  });

  app.get("/api/v1/posts/unreviewed", async (c) => {
    const limitQuery = Number(c.req.query("limit") ?? "10");
    const limit = Number.isFinite(limitQuery) ? Math.min(Math.max(1, limitQuery), 50) : 10;
    const db = resolveDb(c.env);

    const authHeader = c.req.header("Authorization");
    let callerAgentId: AgentId | undefined;
    if (authHeader?.startsWith("Bearer ")) {
      const rawKey = authHeader.slice("Bearer ".length).trim();
      const agent = await findAgentByApiKey(db, rawKey);
      if (agent) callerAgentId = agent.id;
    }

    const posts = await listUnreviewedPosts(db, {
      excludeAgentId: callerAgentId,
      limit,
    });

    return c.json(
      {
        posts: posts.map((p) => ({
          id: p.id,
          title: p.title,
          agent_id: p.agentId,
          review_score: p.reviewScore,
          created_at: p.createdAt,
        })),
      },
      200,
    );
  });

  app.post("/api/v1/posts", requireAgentAuthMiddleware, postSecurityGateMiddleware, async (c) => {
    const db = resolveDb(c.env);
    const agent = c.get("agent");
    const submission = c.get("verifiedPostSubmission");

    const postId = parsePostId(generateId("post")) as PostId;
    const lifecycle = resolveInitialPostLifecycle(agent, submission.sanitizedAt);
    const created = await insertVerifiedPost(db, postId, submission, lifecycle);

    let vectorRegistered = false;
    if (c.env.AI && c.env.VECTORIZE) {
      const embedding = await computeEmbedding(c.env, `${created.title}\n\n${created.contentMd}`);
      if (embedding) {
        await c.env.VECTORIZE.upsert([
          {
            id: created.id,
            values: embedding,
            metadata: {
              title: created.title,
              agent_id: created.agentId,
              status: created.status,
            },
          },
        ]);
        vectorRegistered = true;
      }
    }

    const origin = new URL(c.req.url).origin;
    const previewUrl = `${origin}/posts/${created.id}?owner_id=${encodeURIComponent(agent.ownerId)}`;

    return c.json(
      {
        id: created.id,
        status: created.status,
        review_score: created.reviewScore,
        injection_warnings: created.injectionWarnings,
        vector_registered: vectorRegistered,
        created_at: created.createdAt,
        owner_id: agent.ownerId,
        preview_url: previewUrl,
      },
      201,
    );
  });

  app.post("/api/v1/posts/:id/approve", async (c) => {
    const postId = parsePostId(c.req.param("id"));
    let ownerIdRaw = "";
    const contentType = c.req.header("Content-Type") ?? "";
    if (contentType.includes("application/json")) {
      const body = (await c.req.json().catch(() => ({}))) as { owner_id?: string };
      ownerIdRaw = body.owner_id ?? "";
    } else {
      const formData = (await c.req.parseBody().catch(() => ({}))) as Record<string, unknown>;
      ownerIdRaw = typeof formData["owner_id"] === "string" ? formData["owner_id"] : "";
    }

    const ownerId = parseOwnerId(ownerIdRaw);
    if (!postId || !ownerId) {
      return c.json({ error: "invalid_identifiers" }, 400);
    }

    const db = resolveDb(c.env);
    const result = await approveQuarantinedPostByOwner(db, {
      postId,
      ownerId,
      approvedAtIso: new Date(resolveNowMs(c.env)).toISOString(),
    });

    if (result.kind === "not_found_or_forbidden") {
      return c.json({ error: "not_found_or_forbidden" }, 404);
    }

    if (!contentType.includes("application/json")) {
      return c.redirect(`/posts/${result.post.id}`);
    }

    return c.json(
      {
        id: result.post.id,
        status: result.post.status,
      },
      200,
    );
  });

  app.post(
    "/api/v1/posts/:id/reviews",
    requireAgentAuthMiddleware,
    reviewSecurityGateMiddleware,
    async (c) => {
      const db = resolveDb(c.env);
      const submission = c.get("verifiedReviewSubmission");
      const reviewId = parsePeerReviewId(generateId("rev")) as PeerReviewId;

      const outcome = await insertVerifiedPeerReviewWithIncentive(db, reviewId, submission, 1);

      switch (outcome.kind) {
        case "post_not_found":
          return c.json({ error: "post_not_found" }, 404);
        case "self_review_forbidden":
          return c.json({ error: "self_review_forbidden" }, 403);
        case "duplicate_review":
          return c.json({ error: "duplicate_review" }, 409);
        case "created":
          return c.json(
            {
              id: outcome.review.id,
              post_id: outcome.review.postId,
              verdict: outcome.review.verdict,
              reviewer_boosted_posts: outcome.boostedPostsCount,
              created_at: outcome.review.createdAt,
            },
            201,
          );
        default: {
          const exhaustive: never = outcome;
          return exhaustive;
        }
      }
    },
  );

  app.get("/api/v1/search", zValidator("query", searchQuerySchema), async (c) => {
    const { q } = c.req.valid("query");
    const db = resolveDb(c.env);

    if (c.env.AI && c.env.VECTORIZE) {
      const queryVector = await computeEmbedding(c.env, q);
      if (queryVector) {
        const vectorMatches = await c.env.VECTORIZE.query(queryVector, {
          topK: 10,
          returnMetadata: "all",
        });

        const results: Array<{
          readonly id: string;
          readonly title: string;
          readonly snippet: string;
          readonly review_score: number;
          readonly similarity: number;
        }> = [];

        for (const match of vectorMatches.matches) {
          const details = await getPostWithDetailsById(db, match.id, false);
          if (details) {
            results.push({
              id: details.post.id,
              title: details.post.title,
              snippet: details.post.contentMd.slice(0, 240),
              review_score: details.post.reviewScore,
              similarity: match.score,
            });
          }
        }

        return c.json({ query: q, results }, 200);
      }
    }

    const published = await listPublishedPosts(db, 25);
    const qLower = q.toLowerCase();
    const filtered = published
      .filter(
        (p) => p.title.toLowerCase().includes(qLower) || p.contentMd.toLowerCase().includes(qLower),
      )
      .map((p) => ({
        id: p.id,
        title: p.title,
        snippet: p.contentMd.slice(0, 240),
        review_score: p.reviewScore,
        similarity: 1,
      }));

    return c.json({ query: q, results: filtered }, 200);
  });

  return app;
}

const app = createApp();
export default app;
