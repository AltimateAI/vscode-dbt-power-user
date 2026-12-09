import { randomBytes } from "crypto";

/**
 * Nonce for a webview's Content-Security-Policy `script-src 'nonce-...'` and
 * its `<script nonce>` tags. Uses the cryptographic RNG so the value cannot be
 * predicted; 16 random bytes as 32 hex characters.
 */
export function getNonce(): string {
  return randomBytes(16).toString("hex");
}
