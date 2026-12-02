import { realpathSync, statSync } from "node:fs";
import path from "node:path";
import { safeStorage } from "electron";
import type Database from "better-sqlite3";
import type { AppSettings, UpdateSettingsInput, AIProvider } from "../src/types/electron";
import { AI_PROVIDERS, OLLAMA_DEFAULTS } from "../src/constants";

/**
 * Settings are persisted in the key/value `settings` table. The Gemini API key
 * is the only sensitive value: it is encrypted with Electron `safeStorage`
 * (OS keychain-backed) before being written, and is NEVER returned to the
 * renderer — only `hasGeminiKey` is exposed.
 */

const KEYS = {
  provider: "provider",
  geminiApiKey: "gemini_api_key", // stored encrypted, prefixed (see encode/decode)
  ollamaBaseUrl: "ollama_base_url",
  ollamaTextModel: "ollama_text_model",
  ollamaVisionModel: "ollama_vision_model",
  ffmpegPath: "ffmpeg_path",
} as const;

const ENC_PREFIX = "enc:";
const PLAIN_PREFIX = "plain:";
const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]", "::1"]);
const ALLOWED_FFMPEG_BASENAMES = new Set(["ffmpeg", "ffmpeg.exe"]);

/**
 * Validate and canonicalize a custom FFmpeg executable path.
 * Returns `""` for empty input (clears override). Throws if the path is not a
 * canonical absolute path to an existing regular file named `ffmpeg` or `ffmpeg.exe`.
 */
export function validateFfmpegPath(rawPath: string): string {
  const trimmed = (rawPath ?? "").trim();
  if (trimmed === "") return "";

  if (trimmed.includes("\0") || !path.isAbsolute(trimmed)) {
    throw new Error("FFmpeg path must be an absolute path.");
  }

  const resolved = path.resolve(trimmed);
  if (!ALLOWED_FFMPEG_BASENAMES.has(path.basename(resolved).toLowerCase())) {
    throw new Error("FFmpeg path must point to an executable named ffmpeg or ffmpeg.exe.");
  }

  let canonical: string;
  try {
    canonical = realpathSync(resolved);
  } catch (err) {
    throw new Error("FFmpeg path does not exist or cannot be resolved.", { cause: err });
  }

  if (!ALLOWED_FFMPEG_BASENAMES.has(path.basename(canonical).toLowerCase())) {
    throw new Error("Canonical FFmpeg target must be named ffmpeg or ffmpeg.exe.");
  }

  if (!statSync(canonical).isFile()) {
    throw new Error("FFmpeg path must point to a regular file.");
  }

  return canonical;
}

/**
 * Validate and normalize an Ollama base URL.
 * Allows `http://` only for loopback hosts (`localhost`, `127.0.0.1`, `[::1]`)
 * and requires `https://` for all remote hosts.
 */
export function validateOllamaBaseUrl(rawUrl: string): string {
  const trimmed = (rawUrl ?? "").trim();
  if (!trimmed) {
    return OLLAMA_DEFAULTS.baseUrl;
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch (err) {
    throw new Error("Ollama URL must be a valid http:// or https:// URL.", { cause: err });
  }

  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error("Ollama URL must use http:// or https://");
  }

  if (parsed.pathname.includes("..") || trimmed.includes("@") || parsed.username || parsed.password) {
    throw new Error("Invalid Ollama URL");
  }

  const hostname = parsed.hostname.toLowerCase();
  if (parsed.protocol === "http:" && !LOOPBACK_HOSTS.has(hostname)) {
    throw new Error(
      `Ollama URL must use https:// for non-loopback host "${hostname}" (http:// is restricted to loopback).`
    );
  }

  return `${parsed.protocol}//${parsed.host}`;
}

function readRaw(db: Database.Database, key: string): string | null {
  const row = db.prepare("SELECT value FROM settings WHERE key = ?").get(key) as
    | { value: string }
    | undefined;
  return row?.value ?? null;
}

function writeRaw(db: Database.Database, key: string, value: string): void {
  db.prepare(
    "INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value"
  ).run(key, value);
}

/**
 * Encrypt a secret for storage using OS keychain-backed `safeStorage`.
 * Fails closed when OS encryption is unavailable unless explicitly opted in
 * via `AI_VIDEO_CLIPS_ALLOW_INSECURE_KEY_STORAGE=1`.
 */
function encodeSecret(plaintext: string): string {
  if (safeStorage.isEncryptionAvailable()) {
    return ENC_PREFIX + safeStorage.encryptString(plaintext).toString("base64");
  }
  if (process.env.AI_VIDEO_CLIPS_ALLOW_INSECURE_KEY_STORAGE === "1") {
    console.warn(
      "safeStorage encryption is unavailable; storing API key without OS encryption due to explicit AI_VIDEO_CLIPS_ALLOW_INSECURE_KEY_STORAGE=1 opt-in."
    );
    return PLAIN_PREFIX + Buffer.from(plaintext, "utf-8").toString("base64");
  }
  throw new Error(
    "OS keychain encryption (safeStorage) is unavailable; refusing to store API key in plaintext. " +
      "Enable an OS keyring or use local Ollama instead."
  );
}

function decodeSecret(stored: string | null): string | null {
  if (!stored) return null;
  if (stored.startsWith(ENC_PREFIX)) {
    try {
      return safeStorage.decryptString(Buffer.from(stored.slice(ENC_PREFIX.length), "base64"));
    } catch {
      return null;
    }
  }
  if (stored.startsWith(PLAIN_PREFIX)) {
    return Buffer.from(stored.slice(PLAIN_PREFIX.length), "base64").toString("utf-8");
  }
  return null;
}

function normalizeProvider(value: string | null): AIProvider {
  return (AI_PROVIDERS as readonly string[]).includes(value ?? "")
    ? (value as AIProvider)
    : "ollama"; // default to the fully-local, no-key provider
}

/** Returns settings safe to send to the renderer (no secret material). */
export function getSettings(db: Database.Database): AppSettings {
  return {
    provider: normalizeProvider(readRaw(db, KEYS.provider)),
    hasGeminiKey: decodeSecret(readRaw(db, KEYS.geminiApiKey)) !== null,
    ollamaBaseUrl: readRaw(db, KEYS.ollamaBaseUrl) ?? OLLAMA_DEFAULTS.baseUrl,
    ollamaTextModel: readRaw(db, KEYS.ollamaTextModel) ?? OLLAMA_DEFAULTS.textModel,
    ollamaVisionModel: readRaw(db, KEYS.ollamaVisionModel) ?? OLLAMA_DEFAULTS.visionModel,
    ffmpegPath: readRaw(db, KEYS.ffmpegPath) ?? "",
  };
}

/** Applies a partial update and returns the renderer-safe settings. */
export function updateSettings(db: Database.Database, input: UpdateSettingsInput): AppSettings {
  if (input.provider !== undefined) {
    writeRaw(db, KEYS.provider, normalizeProvider(input.provider));
  }
  if (input.geminiApiKey !== undefined) {
    const trimmed = input.geminiApiKey.trim();
    if (trimmed === "") {
      db.prepare("DELETE FROM settings WHERE key = ?").run(KEYS.geminiApiKey);
    } else {
      writeRaw(db, KEYS.geminiApiKey, encodeSecret(trimmed));
    }
  }
  if (input.ollamaBaseUrl !== undefined) {
    writeRaw(db, KEYS.ollamaBaseUrl, validateOllamaBaseUrl(input.ollamaBaseUrl));
  }
  if (input.ollamaTextModel !== undefined) {
    writeRaw(db, KEYS.ollamaTextModel, input.ollamaTextModel.trim() || OLLAMA_DEFAULTS.textModel);
  }
  if (input.ollamaVisionModel !== undefined) {
    writeRaw(db, KEYS.ollamaVisionModel, input.ollamaVisionModel.trim() || OLLAMA_DEFAULTS.visionModel);
  }
  if (input.ffmpegPath !== undefined) {
    writeRaw(db, KEYS.ffmpegPath, validateFfmpegPath(input.ffmpegPath));
  }
  return getSettings(db);
}

/** Main-process only: returns the decrypted Gemini API key for outbound API calls. */
export function getGeminiApiKey(db: Database.Database): string | null {
  return decodeSecret(readRaw(db, KEYS.geminiApiKey));
}
