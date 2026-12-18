import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import test from "node:test";
import type { Env } from "../src/types.ts";

registerHooks({
  resolve(specifier, context, next) {
    try {
      return next(specifier, context);
    } catch (error) {
      if (specifier.startsWith(".") && !/\.[a-z]+$/i.test(specifier)) {
        return next(`${specifier}.ts`, context);
      }
      throw error;
    }
  }
});

const { setupPage } = await import("../src/setup.ts");
const { createSetupSession, verifySetupSession } = await import("../src/setup-session.ts");

const SECRET = "a-test-secret-long-enough-to-represent-production-use";
const NOW = Date.UTC(2026, 7, 31, 12, 0, 0);

async function testPrivateKeyPem(): Promise<string> {
  const { privateKey } = await crypto.subtle.generateKey(
    { name: "ECDSA", namedCurve: "P-256" },
    true,
    ["sign", "verify"]
  );
  const pkcs8 = new Uint8Array(await crypto.subtle.exportKey("pkcs8", privateKey));
  const base64 = Buffer.from(pkcs8).toString("base64");
  const lines = base64.match(/.{1,64}/g) ?? [];
  return `-----BEGIN PRIVATE KEY-----\n${lines.join("\n")}\n-----END PRIVATE KEY-----`;
}

test("setup sessions validate only with the signing secret", async () => {
  const token = await createSetupSession(SECRET, NOW);

  assert.ok(await verifySetupSession(token, SECRET, NOW + 1_000));
  assert.equal(await verifySetupSession(token, `${SECRET}-different`, NOW + 1_000), undefined);
});

test("setup sessions reject tampering and expiration", async () => {
  const token = await createSetupSession(SECRET, NOW);
  const tampered = `${token.slice(0, -1)}${token.endsWith("a") ? "b" : "a"}`;

  assert.equal(await verifySetupSession(tampered, SECRET, NOW + 1_000), undefined);
  assert.equal(await verifySetupSession(token, SECRET, NOW + 10 * 60 * 1_000 + 1), undefined);
});

test("authenticated setup page sends origin referrer policy for Apple MusicKit popup callback", async () => {
  const savedConfig = new Map<string, string>();
  const env = {
    SETUP_TOKEN: SECRET,
    APPLE_TEAM_ID: "TEAM123456",
    APPLE_KEY_ID: "KEY1234567",
    APPLE_PRIVATE_KEY: await testPrivateKeyPem(),
    DB: {
      prepare() {
        return {
          bind(key: string, value: string) {
            return {
              async run() {
                savedConfig.set(key, value);
                return { success: true };
              }
            };
          }
        };
      }
    }
  } as unknown as Env;

  const loginResponse = await setupPage(new Request("https://example.test/setup"), env);
  assert.equal(loginResponse.headers.get("Referrer-Policy"), "no-referrer");

  const authResponse = await setupPage(
    new Request("https://example.test/setup", {
      headers: { Authorization: `Bearer ${SECRET}` }
    }),
    env
  );
  assert.equal(authResponse.status, 200);
  assert.equal(authResponse.headers.get("Referrer-Policy"), "strict-origin-when-cross-origin");
  assert.match(authResponse.headers.get("Content-Security-Policy") ?? "", /https:\/\/\*\.itunes\.apple\.com/);
  assert.ok(savedConfig.has("apple_auth_state_v2"));
});
