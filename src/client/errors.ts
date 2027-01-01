// Copyright 2026 Gaurav Pandey (https://github.com/gaurav-kr-pandey/appstore-connect-mcp)
// SPDX-License-Identifier: Apache-2.0

import { redactSecrets, redactString } from "../security/redactor.js";

export interface AppleErrorDetail {
  id?: string;
  status?: string;
  code?: string;
  title?: string;
  detail?: string;
  source?: { pointer?: string; parameter?: string };
}

export class AscApiError extends Error {
  constructor(
    public readonly status: number,
    public readonly errorCode: string,
    message: string,
    public readonly options: {
      appleErrors?: AppleErrorDetail[];
      remediation?: string;
      method?: string;
      path?: string;
    } = {},
  ) {
    super(redactString(message));
    this.name = "AscApiError";
  }

  toStructuredError(): Record<string, unknown> {
    return redactSecrets({
      errorCode: this.errorCode,
      httpStatus: this.status,
      method: this.options.method,
      path: this.options.path,
      message: this.message,
      appleErrors: this.options.appleErrors,
      remediation: this.options.remediation,
    });
  }
}

export class ReadOnlyBlockedError extends AscApiError {
  constructor(method: string, path: string) {
    super(403, "READ_ONLY_MODE", `Read-only mode (ASC_READ_ONLY=1) blocks ${method} ${path}`, {
      method,
      path,
      remediation:
        "Unset ASC_READ_ONLY (or set ASC_READ_ONLY=0) in your MCP client config to allow write operations.",
    });
    this.name = "ReadOnlyBlockedError";
  }
}

export class RateLimitError extends AscApiError {
  constructor(
    public readonly retryAfterSeconds: number,
    method: string,
    path: string,
  ) {
    super(
      429,
      "RATE_LIMITED",
      `App Store Connect rate limit exceeded on ${method} ${path} (retry after ${retryAfterSeconds}s).`,
      {
        method,
        path,
        remediation: `Wait ${retryAfterSeconds} seconds before retrying.`,
      },
    );
    this.name = "RateLimitError";
  }
}

export class BuildNotFoundError extends AscApiError {
  constructor(message: string) {
    super(404, "BUILD_NOT_INDEXED", message, {
      remediation:
        "Apple can take 1-5 minutes after upload to index a new build. Continue polling with asc_wait_for_build.",
    });
    this.name = "BuildNotFoundError";
  }
}

export class RedirectBlockedError extends AscApiError {
  constructor(status: number, method: string, path: string) {
    super(
      status,
      "REDIRECT_BLOCKED",
      `Refused automatic HTTP ${status} redirect on authenticated request ${method} ${path} to protect Bearer credentials.`,
      {
        method,
        path,
        remediation:
          "Verify the endpoint path is canonical (/v1/..., /v2/...) and does not trigger cross-origin redirects.",
      },
    );
    this.name = "RedirectBlockedError";
  }
}

/**
 * Translates Apple App Store Connect API error responses (especially opaque 409 Conflicts)
 * into concrete, actionable guidance (NFR-03.3).
 */
export function translateAscHttpError(
  status: number,
  method: string,
  path: string,
  rawBody: string,
): AscApiError {
  let appleErrors: AppleErrorDetail[] = [];
  try {
    const parsed = JSON.parse(rawBody) as { errors?: AppleErrorDetail[] };
    if (Array.isArray(parsed.errors)) {
      appleErrors = parsed.errors.map((e) => redactSecrets(e));
    }
  } catch {
    // Non-JSON error body
  }

  const primary = appleErrors[0];
  const combined = appleErrors
    .map((e) => `${e.code ?? ""} ${e.title ?? ""} ${e.detail ?? ""} ${e.source?.pointer ?? ""}`)
    .join(" ")
    .trim();

  let remediation: string | undefined;

  if (status === 401) {
    remediation =
      "Check ASC_ISSUER_ID, ASC_KEY_ID, and your .p8 private key, and verify your system clock is synchronized. Run 'asc_doctor' to diagnose.";
  } else if (status === 403) {
    if (/salesReports|financeReports/i.test(path)) {
      remediation =
        "Downloading Sales/Finance reports requires an API key with the Admin, Finance, or Sales role and a valid ASC_VENDOR_NUMBER.";
    } else if (/certificates|profiles|bundleIds/i.test(path)) {
      remediation =
        "Inspecting Signing Inventory (Bundle IDs, Provisioning Profiles, Certificates) requires an API key with the Admin or Developer role (App Manager/Finance keys cannot read signing assets).";
    } else if (/reviewSubmissions|appPriceSchedules|appStoreVersionReleaseRequests/i.test(path)) {
      remediation =
        "This operation requires an App Store Connect API key with the App Manager or Admin role (Developer-role keys can only upload TestFlight builds).";
    } else {
      remediation =
        "Your App Store Connect API key lacks permission for this resource (or a pending Apple Developer Program License Agreement requires acceptance under App Store Connect -> Business). Check its role under Users and Access -> Integrations -> App Store Connect API.";
    }
  } else if (status === 409) {
    if (/IS_FAMILY_SHAREABLE/i.test(combined)) {
      remediation =
        "Family Sharing cannot be toggled while the IAP is locked in WAITING_FOR_REVIEW / IN_REVIEW, and once enabled it cannot be turned off. Wait for Apple approval (with MANUAL release) or explicitly cancel the active review submission first.";
    } else if (
      /STATE_ERROR|cannot be modified|not editable|WAITING_FOR_REVIEW|IN_REVIEW/i.test(combined)
    ) {
      remediation =
        "Resource is locked because the app version or IAP is currently in review (WAITING_FOR_REVIEW / IN_REVIEW). Queue this edit for the next version, or explicitly cancel the submission with asc_cancel_review_submission before editing.";
    } else if (
      /subscriptionPricePoint|inAppPurchasePricePoint/i.test(combined) &&
      /INVALID/i.test(combined)
    ) {
      remediation =
        "Apple often returns RELATIONSHIP.INVALID on price points when territory availability has not been configured yet. Configure availability first (asc_set_iap_availability), then set pricing.";
    } else if (/Invalid startDate|starting price/i.test(combined)) {
      remediation =
        "Omit startDate for the opening baseline price in a territory; only future scheduled price changes accept a startDate.";
    } else if (/screenshot|review/i.test(combined) && /MISSING|REQUIRED/i.test(combined)) {
      remediation =
        "A required Review Information screenshot is missing or still in PROCESSING state. Wait until assetDeliveryState reaches COMPLETE before submitting.";
    } else if (/DUPLICATE|already exists/i.test(combined)) {
      remediation =
        "A resource with this identifier/locale already exists. Inspect existing records first and use PATCH/update instead of POST.";
    }
  }

  const summary = primary?.detail
    ? `${primary.title ? `${primary.title}: ` : ""}${primary.detail}`
    : primary?.title || (rawBody ? redactString(rawBody.slice(0, 300)) : `HTTP ${status}`);

  return new AscApiError(
    status,
    primary?.code ?? `ASC_HTTP_${status}`,
    `App Store Connect API ${status} on ${method} ${path}: ${summary}`,
    {
      appleErrors: appleErrors.length > 0 ? appleErrors : undefined,
      remediation,
      method,
      path,
    },
  );
}
