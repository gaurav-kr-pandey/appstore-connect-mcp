// Copyright 2026 Gaurav Pandey (https://github.com/gaurav-kr-pandey/appstore-connect-mcp)
// SPDX-License-Identifier: Apache-2.0

import { type CryptoKey, importPKCS8, type KeyObject, SignJWT } from "jose";
import type { AscCredentials } from "../config.js";

/**
 * App Store Connect JWTs have a maximum lifetime of 20 minutes.
 * We mint 15-minute tokens and proactively refresh at 12 minutes so long-running
 * build/media polls never hit a 401 mid-operation (NFR-01.1).
 */
export const TOKEN_LIFETIME_SECONDS = 15 * 60;
export const TOKEN_REFRESH_SECONDS = 12 * 60;

export class AscTokenManager {
  private cachedKey: CryptoKey | KeyObject | null = null;
  private cachedToken: string | null = null;
  private mintedAtSeconds = 0;

  constructor(
    private readonly credentials: AscCredentials,
    private readonly nowSeconds: () => number = () => Math.floor(Date.now() / 1000),
  ) {}

  private async getSigningKey(): Promise<CryptoKey | KeyObject> {
    if (!this.cachedKey) {
      this.cachedKey = await importPKCS8(this.credentials.privateKeyPem, "ES256");
    }
    return this.cachedKey;
  }

  async getToken(forceRefresh = false): Promise<string> {
    const now = this.nowSeconds();
    if (!forceRefresh && this.cachedToken && now - this.mintedAtSeconds < TOKEN_REFRESH_SECONDS) {
      return this.cachedToken;
    }

    const key = await this.getSigningKey();
    const token = await new SignJWT({})
      .setProtectedHeader({
        alg: "ES256",
        kid: this.credentials.keyId,
        typ: "JWT",
      })
      .setIssuer(this.credentials.issuerId)
      .setAudience("appstoreconnect-v1")
      .setIssuedAt(now)
      .setExpirationTime(now + TOKEN_LIFETIME_SECONDS)
      .sign(key);

    this.cachedToken = token;
    this.mintedAtSeconds = now;
    return token;
  }

  async verifyKeyCanSign(): Promise<{ ok: true; keyId: string; issuerId: string }> {
    await this.getToken(true);
    return {
      ok: true,
      keyId: this.credentials.keyId,
      issuerId: this.credentials.issuerId,
    };
  }
}
