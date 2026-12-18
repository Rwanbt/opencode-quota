/**
 * Anthropic Claude provider wrapper.
 *
 * Normalizes Claude CLI-exposed quota windows into generic toast entries.
 */

import {
  getAnthropicDiagnostics,
  hasAnthropicCredentialsConfigured,
  queryAnthropicQuota,
  queryAnthropicQuotaWithOAuth,
} from "../lib/anthropic.js";
import { resolveAnthropicOAuth } from "../lib/anthropic-auth.js";
import {
  parseClaudeAuthProfileKey,
  resolveClaudeAuthProfileCredential,
} from "../lib/claude-auth-profile.js";
import { sanitizeDisplayText } from "../lib/display-sanitize.js";
import type {
  QuotaProvider,
  QuotaProviderContext,
  QuotaProviderResult,
  QuotaToastEntry,
} from "../lib/entries.js";
import {
  credentialRowAuthEntry,
  formatCredentialDisplayNames,
  readCredentialRows,
} from "../lib/opencode-auth.js";
import { isCanonicalProviderAvailable } from "../lib/provider-availability.js";
import type { AuthData } from "../lib/types.js";
import {
  attemptedErrorResult,
  attemptedResult,
  notAttemptedResult,
  statusDetailsFromRecord,
  withStatusDetails,
} from "./result-helpers.js";

export function getAnthropicNoDataMessage(): string {
  return "Quota unavailable via local Claude CLI or OAuth credentials";
}

export const anthropicProvider: QuotaProvider = {
  id: "anthropic",
  guiOAuth: true,
  guiKeyCredential: {
    matches: (row) => parseClaudeAuthProfileKey(row.value.key) !== undefined,
    providerIds: (row, linkedProviderIds) => {
      const key = parseClaudeAuthProfileKey(row.value.key);
      if (!key) return [];
      const suffix = `-${key.profileId.toLowerCase()}`;
      return linkedProviderIds.filter((id) => id.toLowerCase().endsWith(suffix));
    },
    resolve: async (row) => {
      const key = parseClaudeAuthProfileKey(row.value.key);
      if (!key) return undefined;
      const credential = await resolveClaudeAuthProfileCredential(key);
      return {
        ...row,
        value: {
          type: "oauth",
          access: credential.accessToken,
          expires: credential.expiresAt,
          methodID: "claude-code",
        },
      };
    },
  },

  async isAvailable(ctx: QuotaProviderContext): Promise<boolean> {
    if (ctx.gui)
      return (await readCredentialRows(["anthropic"], { methods: ["oauth"] })).some(
        (row) => row.integrationId === "anthropic",
      );
    const providerAvailable = await isCanonicalProviderAvailable({
      ctx,
      providerId: "anthropic",
      fallbackOnError: false,
    });
    if (!providerAvailable) {
      return false;
    }

    return await hasAnthropicCredentialsConfigured({
      binaryPath: ctx.config?.anthropicBinaryPath,
    });
  },

  matchesCurrentModel(model: string): boolean {
    return model.toLowerCase().startsWith("anthropic/");
  },

  async fetch(ctx: QuotaProviderContext): Promise<QuotaProviderResult> {
    const options = {
      binaryPath: ctx.config?.anthropicBinaryPath,
      requestTimeoutMs: ctx.config?.requestTimeoutMs,
    };
    let statusDetails: NonNullable<QuotaProviderResult["statusDetails"]> = [];
    let acquisitionMethod: QuotaToastEntry["accounting"]["acquisitionMethod"] = "local_cli";
    // A failed login stays in the list so it shows as its own error row.
    let expired = false;
    const databaseCredentials = (
      ctx.guiCredential
        ? [ctx.guiCredential]
        : await readCredentialRows(["anthropic"], { methods: ["oauth"] })
    ).flatMap((row) => {
      if (row.integrationId !== "anthropic") return [];
      const auth = resolveAnthropicOAuth({ anthropic: credentialRowAuthEntry(row) } as AuthData);
      if (auth.state === "expired") expired = true;
      return auth.state === "configured" || auth.state === "failed" ? [{ row, auth }] : [];
    });
    if (ctx.gui && !databaseCredentials.length)
      return attemptedErrorResult("Claude", "OAuth login required");
    if (!ctx.gui)
      try {
        const diagnostics = await getAnthropicDiagnostics(options);
        const quota = diagnostics.quotaSupported ? diagnostics.quota : undefined;
        if (diagnostics.quotaSupported && diagnostics.quotaSource !== "claude-auth-status-json") {
          acquisitionMethod = "remote_api";
        }
        statusDetails = statusDetailsFromRecord({
          cli_installed: diagnostics.installed ? "true" : "false",
          cli_version: diagnostics.version ?? "(none)",
          binary_path: diagnostics.binaryPath ?? "(none)",
          auth_status: diagnostics.authStatus,
          quota_supported: diagnostics.quotaSupported ? "true" : "false",
          quota_source: diagnostics.quotaSource === "none" ? "(none)" : diagnostics.quotaSource,
          oauth_credential_source: diagnostics.oauthCredentialSource ?? "(none)",
          checked_commands: diagnostics.checkedCommands.join(" | ") || "(none)",
          message: diagnostics.message,
          five_hour_remaining: quota
            ? `${quota.five_hour.percentRemaining}% reset_at=${quota.five_hour.resetTimeIso ?? "(none)"}`
            : undefined,
          seven_day_remaining: quota
            ? `${quota.seven_day.percentRemaining}% reset_at=${quota.seven_day.resetTimeIso ?? "(none)"}`
            : undefined,
          fable_weekly_remaining: quota?.fable_weekly
            ? `${quota.fable_weekly.percentRemaining}% reset_at=${quota.fable_weekly.resetTimeIso ?? "(none)"}`
            : undefined,
        });
      } catch (error) {
        statusDetails = statusDetailsFromRecord({
          cli_installed: "false",
          message: `failed to probe Claude CLI: ${sanitizeDisplayText(error instanceof Error ? error.message : String(error))}`,
        });
      }

    if (databaseCredentials.length > 0) {
      const results = await Promise.all(
        databaseCredentials.map(async ({ row, auth }) => ({
          row,
          result:
            auth.state === "failed"
              ? {
                  success: false as const,
                  error: `Anthropic sign-in could not be read: ${auth.error}. Run \`opencode auth login anthropic\`.`,
                }
              : await queryAnthropicQuotaWithOAuth(auth.accessToken, options.requestTimeoutMs),
        })),
      );
      const names = formatCredentialDisplayNames(
        "Claude",
        results.map(({ row }) => ({ row, fallbackName: "Claude" })),
      );
      const entries: QuotaToastEntry[] = [];
      const errors: QuotaProviderResult["errors"] =
        ctx.gui && expired ? [{ label: "Claude", message: "Token expired" }] : [];
      for (const [index, { row, result }] of results.entries()) {
        const group = names[index] ?? "Claude";
        if (!result?.success) {
          if (result) errors.push({ label: group, message: result.error });
          continue;
        }
        entries.push(
          ...[["5h", result.five_hour] as const, ["Weekly", result.seven_day] as const].map(
            ([label, window]) => ({
              accounting: {
                resultType: "quota" as const,
                acquisitionMethod: "remote_api" as const,
                ownership: "maintained" as const,
                authority: "provider_reported" as const,
                sourceId: row.id,
              },
              name: `${group} ${label}`,
              group,
              label: `${label}:`,
              percentRemaining: window.percentRemaining,
              resetTimeIso: window.resetTimeIso,
            }),
          ),
        );
        if (result.extra_usage) {
          entries.push({
            accounting: {
              resultType: "quota",
              acquisitionMethod: "remote_api",
              ownership: "maintained",
              authority: "provider_reported",
              sourceId: row.id,
            },
            name: `${group} Usage Credits`,
            group: `${group} Usage Credits`,
            label: "Monthly:",
            percentRemaining: result.extra_usage.percentRemaining,
          });
        }
        if (result.fable_weekly) {
          entries.push({
            accounting: {
              resultType: "quota",
              acquisitionMethod: "remote_api",
              ownership: "maintained",
              authority: "provider_reported",
              sourceId: row.id,
            },
            name: `${group} Fable Weekly`,
            group,
            label: "Fable:",
            semantic: {
              metric: { kind: "named", name: "Fable weekly" },
              prominence: "primary",
            },
            percentRemaining: result.fable_weekly.percentRemaining,
            resetTimeIso: result.fable_weekly.resetTimeIso,
          });
        }
      }
      return withStatusDetails(attemptedResult(entries, errors), statusDetails);
    }

    const result = await queryAnthropicQuota(options);
    if (!result) {
      return withStatusDetails(notAttemptedResult(), statusDetails);
    }

    if (!result.success) {
      return withStatusDetails(attemptedErrorResult("Claude", result.error), statusDetails);
    }

    const entries: QuotaToastEntry[] = [
      {
        accounting: {
          resultType: "quota",
          acquisitionMethod,
          ownership: "maintained",
          authority: "provider_reported",
        },
        name: "Claude 5h",
        group: "Claude",
        label: "5h:",
        percentRemaining: result.five_hour.percentRemaining,
        resetTimeIso: result.five_hour.resetTimeIso,
      },
      {
        accounting: {
          resultType: "quota",
          acquisitionMethod,
          ownership: "maintained",
          authority: "provider_reported",
        },
        name: "Claude Weekly",
        group: "Claude",
        label: "Weekly:",
        percentRemaining: result.seven_day.percentRemaining,
        resetTimeIso: result.seven_day.resetTimeIso,
      },
    ];

    if (result.extra_usage) {
      entries.push({
        accounting: {
          resultType: "quota",
          acquisitionMethod,
          ownership: "maintained",
          authority: "provider_reported",
        },
        name: "Claude Usage Credits",
        group: "Claude Usage Credits",
        label: "Monthly:",
        percentRemaining: result.extra_usage.percentRemaining,
      });
    }

    if (result.fable_weekly) {
      entries.push({
        accounting: {
          resultType: "quota",
          acquisitionMethod,
          ownership: "maintained",
          authority: "provider_reported",
        },
        name: "Claude Fable Weekly",
        group: "Claude",
        label: "Fable:",
        semantic: {
          metric: { kind: "named", name: "Fable weekly" },
          prominence: "primary",
        },
        percentRemaining: result.fable_weekly.percentRemaining,
        resetTimeIso: result.fable_weekly.resetTimeIso,
      });
    }

    return withStatusDetails(attemptedResult(entries), statusDetails);
  },
};
