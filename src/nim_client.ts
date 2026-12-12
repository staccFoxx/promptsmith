/**
 * PromptSmith Next-Gen NVIDIA Brev NIM Client (v2.8.0)
 * Supports SGLang RadixAttention / NVIDIA Dynamo SSE Streaming (`reasoning_content` + `content`),
 * Reasoning Effort (`none` | `low` | `medium` | `high`), TTFT/TPS telemetry, and Passkey Authority.
 */

import * as crypto from "crypto";
import * as http from "http";
import * as https from "https";
import * as vscode from "vscode";

export type ReasoningEffort = "none" | "low" | "medium" | "high";

export interface NimCompileResponse {
  ok: boolean;
  compiledPrompt?: string;
  reasoningContent?: string;
  executionBackend?: string;
  model?: string;
  quantization?: string;
  speculativeDecoding?: string;
  tier?: string;
  freeRemaining?: number | null;
  paywallTriggered?: boolean;
  paywallMessage?: string;
  latencyMs?: number;
  ttftMs?: number;
  tokensPerSec?: number;
  merkleSeal?: string;
  secretsRedacted?: number;
}

const PASSKEY_FORMAT_RE = /^PSMITH-(PRO|TEAM|PASSKEY)-([0-9A-F]{5})-([0-9A-F]{5})-([0-9A-F]{5})-([0-9A-F]{5})$/;
const SIGNING_TAG = "BTP_KEYSTONE_ED25519_HMAC_AUTHORITY_2026_SOVEREIGN";

export class PromptSmithNimClient {
  public static getGatewayBaseUrl(): string {
    const cfg = vscode.workspace.getConfiguration("promptsmith");
    const configured = (cfg.get<string>("nimGatewayUrl") || "https://nim.bartholomew.info").trim();
    return configured.replace(/\/+$/, "");
  }

  public static isNimAutoEnabled(): boolean {
    const cfg = vscode.workspace.getConfiguration("promptsmith");
    return cfg.get<boolean>("useNimGpuCompiler", true);
  }

  public static getReasoningEffort(): ReasoningEffort {
    const cfg = vscode.workspace.getConfiguration("promptsmith");
    const val = cfg.get<string>("reasoningEffort", "medium");
    if (val === "none" || val === "low" || val === "medium" || val === "high") {
      return val;
    }
    return "medium";
  }

  public static verifyOfflineChecksum(rawKey: string): boolean {
    const clean = (rawKey || "").trim().toUpperCase();
    const m = PASSKEY_FORMAT_RE.exec(clean);
    if (!m) return false;
    const [, tier, s1, s2, s3, s4] = m;
    const msg = `BTP-PSMITH-V2:${tier}:${s1}:${s2}:${s3}`;
    const digest = crypto.createHmac("sha256", SIGNING_TAG).update(msg, "utf8").digest("hex").toUpperCase();
    return digest.slice(0, 5) === s4;
  }

  public static async compilePrompt(
    prompt: string,
    profile: string,
    audience: string | undefined,
    runtime: string,
    passkey: string,
    reasoningEffort?: ReasoningEffort
  ): Promise<NimCompileResponse> {
    const baseUrl = this.getGatewayBaseUrl();
    const effort = reasoningEffort || this.getReasoningEffort();
    const res = await this.postJson(
      `${baseUrl}/v1/promptsmith/compile`,
      {
        prompt,
        profile,
        audience: audience || "auto",
        reasoning_effort: effort,
        runtime,
        passkey: passkey || undefined,
      },
      passkey ? { "X-Passkey": passkey } : {},
      16000
    );

    if (!res) {
      return { ok: false };
    }
    if (res.statusCode === 402) {
      return {
        ok: false,
        paywallTriggered: true,
        paywallMessage: res.data?.message || "Free daily NVIDIA NIM GPU compiles exhausted. Activate Pro Passkey.",
      };
    }
    if (res.statusCode === 200 && res.data && res.data.ok && res.data.compiled_prompt) {
      return {
        ok: true,
        compiledPrompt: String(res.data.compiled_prompt),
        reasoningContent: String(res.data.reasoning_content || ""),
        executionBackend: String(res.data.execution_backend || "nvidia-nim-gpu"),
        model: String(res.data.model || "NIM"),
        quantization: String(res.data.quantization || "FP8"),
        speculativeDecoding: String(res.data.speculative_decoding || "EAGLE-3"),
        tier: String(res.data.tier || "FREE_TRIAL"),
        freeRemaining: typeof res.data.free_remaining === "number" ? res.data.free_remaining : null,
        latencyMs: Number(res.data.latency_ms || 0),
        tokensPerSec: Number(res.data.metrics?.tokens_per_sec || 0),
        merkleSeal: String(res.data.merkle_seal || ""),
        secretsRedacted: Number(res.data.metrics?.secrets_redacted || 0),
      };
    }
    return { ok: false };
  }

  /**
   * Real-time SSE token & reasoning trace streamer (`/v1/promptsmith/compile/stream`).
   */
  public static streamCompilePrompt(
    prompt: string,
    profile: string,
    audience: string | undefined,
    runtime: string,
    passkey: string,
    onProgress?: (statusText: string, partialContent: string) => void
  ): Promise<NimCompileResponse> {
    const baseUrl = this.getGatewayBaseUrl();
    const effort = this.getReasoningEffort();
    const urlStr = `${baseUrl}/v1/promptsmith/compile/stream`;

    return new Promise((resolve) => {
      try {
        const parsed = new URL(urlStr);
        const payload = JSON.stringify({
          prompt,
          profile,
          audience: audience || "auto",
          reasoning_effort: effort,
          runtime,
          passkey: passkey || undefined,
        });
        const transport = parsed.protocol === "http:" ? http : https;
        const headers: Record<string, string | number> = {
          "Content-Type": "application/json",
          "Accept": "text/event-stream",
          "Content-Length": Buffer.byteLength(payload),
        };
        if (passkey) headers["X-Passkey"] = passkey;

        const t0 = Date.now();
        const req = transport.request(
          {
            protocol: parsed.protocol,
            hostname: parsed.hostname,
            port: parsed.port || (parsed.protocol === "http:" ? 80 : 443),
            path: parsed.pathname + parsed.search,
            method: "POST",
            timeout: 22000,
            headers,
          },
          (res) => {
            if (res.statusCode === 402) {
              let errRaw = "";
              res.on("data", (c) => (errRaw += c));
              res.on("end", () => {
                let msg = "Free daily NVIDIA NIM GPU compiles exhausted.";
                try {
                  msg = JSON.parse(errRaw)?.message || msg;
                } catch {}
                resolve({ ok: false, paywallTriggered: true, paywallMessage: msg });
              });
              return;
            }
            if (res.statusCode !== 200) {
              resolve({ ok: false });
              return;
            }

            let buffer = "";
            let compiled = "";
            let reasoning = "";
            let modelUsed = "Qwen3-30B-A3B-FP8";
            let backend = "sglang-radix-fp8";
            let ttftMs = 0;
            let tps = 0;

            res.on("data", (chunk) => {
              buffer += chunk.toString("utf8");
              const lines = buffer.split("\n");
              buffer = lines.pop() || "";

              for (const rawLine of lines) {
                const line = rawLine.trim();
                if (!line.startsWith("data:")) continue;
                const dataStr = line.slice(5).trim();
                if (dataStr === "[DONE]") continue;
                try {
                  const evt = JSON.parse(dataStr);
                  if (evt.object === "promptsmith.compile.chunk") {
                    if (evt.model) modelUsed = evt.model;
                    if (evt.backend) backend = evt.backend;
                    const rDelta = evt.delta?.reasoning_content || "";
                    const cDelta = evt.delta?.content || "";
                    if (rDelta) {
                      reasoning += rDelta;
                      if (onProgress) onProgress("Thinking (FP8 + EAGLE-3)...", compiled);
                    }
                    if (cDelta) {
                      compiled += cDelta;
                      if (onProgress) onProgress(`Streaming (${modelUsed})...`, compiled);
                    }
                  } else if (evt.object === "promptsmith.compile.telemetry") {
                    ttftMs = Number(evt.ttft_ms || 0);
                    tps = Number(evt.tokens_per_sec || 0);
                    if (evt.backend) backend = evt.backend;
                  }
                } catch {}
              }
            });

            res.on("end", () => {
              if (compiled.trim()) {
                resolve({
                  ok: true,
                  compiledPrompt: compiled.trim(),
                  reasoningContent: reasoning.trim(),
                  executionBackend: backend,
                  model: modelUsed,
                  latencyMs: Date.now() - t0,
                  ttftMs,
                  tokensPerSec: tps,
                });
              } else {
                resolve({ ok: false });
              }
            });
          }
        );

        req.on("timeout", () => {
          req.destroy();
          resolve({ ok: false });
        });
        req.on("error", () => resolve({ ok: false }));
        req.write(payload);
        req.end();
      } catch {
        resolve({ ok: false });
      }
    });
  }

  public static async claimStripeSession(sessionId: string): Promise<string | null> {
    const baseUrl = this.getGatewayBaseUrl();
    const nimRes = await this.postJson(
      `${baseUrl}/v1/passkey/claim`,
      { session_id: sessionId, product: "promptsmith" },
      {},
      6500
    );
    if (nimRes && nimRes.statusCode === 200 && nimRes.data?.ok && nimRes.data?.key) {
      return String(nimRes.data.key);
    }

    const cfRes = await this.postJson(
      "https://us-central1-acn-26670.cloudfunctions.net/claimKey",
      { session_id: sessionId },
      {},
      6500
    );
    if (cfRes && cfRes.statusCode === 200 && cfRes.data?.ok && cfRes.data?.key) {
      return String(cfRes.data.key);
    }
    return null;
  }

  public static async validatePasskey(cleanKey: string): Promise<boolean> {
    const baseUrl = this.getGatewayBaseUrl();
    const nimRes = await this.postJson(`${baseUrl}/v1/passkey/validate`, { key: cleanKey }, {}, 5000);
    if (nimRes && nimRes.statusCode === 200 && typeof nimRes.data?.valid === "boolean") {
      if (nimRes.data.valid) return true;
    }

    if (this.verifyOfflineChecksum(cleanKey)) {
      return true;
    }

    const cfRes = await this.postJson(
      "https://us-central1-acn-26670.cloudfunctions.net/validateKey",
      { key: cleanKey },
      {},
      5000
    );
    if (cfRes && cfRes.statusCode === 200 && cfRes.data?.valid) {
      return true;
    }
    return false;
  }

  private static postJson(
    urlStr: string,
    bodyObj: Record<string, unknown>,
    extraHeaders: Record<string, string>,
    timeoutMs: number
  ): Promise<{ statusCode: number; data: any } | null> {
    return new Promise((resolve) => {
      try {
        const parsed = new URL(urlStr);
        const payload = JSON.stringify(bodyObj);
        const transport = parsed.protocol === "http:" ? http : https;
        const req = transport.request(
          {
            protocol: parsed.protocol,
            hostname: parsed.hostname,
            port: parsed.port || (parsed.protocol === "http:" ? 80 : 443),
            path: parsed.pathname + parsed.search,
            method: "POST",
            timeout: timeoutMs,
            headers: {
              "Content-Type": "application/json",
              "Content-Length": Buffer.byteLength(payload),
              ...extraHeaders,
            },
          },
          (res) => {
            let raw = "";
            res.on("data", (chunk) => (raw += chunk));
            res.on("end", () => {
              try {
                resolve({ statusCode: res.statusCode || 500, data: JSON.parse(raw) });
              } catch {
                resolve(null);
              }
            });
          }
        );
        req.on("timeout", () => {
          req.destroy();
          resolve(null);
        });
        req.on("error", () => resolve(null));
        req.write(payload);
        req.end();
      } catch {
        resolve(null);
      }
    });
  }
}
