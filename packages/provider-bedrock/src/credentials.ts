/**
 * Credential resolution shared by the Bedrock provider and embedder.
 *
 * Credentials come from explicit static keys, a caller-supplied AWS credential
 * provider, or — by default — the AWS SDK's node provider chain (env → shared
 * `~/.aws` → ECS container creds → EC2 IMDS / task role), resolved per request so
 * rotating credentials keep working.
 */

import { fromNodeProviderChain } from "@aws-sdk/credential-providers";
import type { AwsCredentialIdentity, AwsCredentialIdentityProvider } from "@aws-sdk/types";

/** The credential-related fields shared by Bedrock configs. */
export interface CredentialConfig {
  /** AWS access key id. Optional; when set with {@link CredentialConfig.secretAccessKey}, takes precedence. */
  accessKeyId?: string;
  /** AWS secret access key. Optional; see {@link CredentialConfig.accessKeyId}. */
  secretAccessKey?: string;
  /** Temporary-credential session token; only used with static keys. */
  sessionToken?: string;
  /** An AWS credential provider to resolve from per request; ignored when static keys are given. */
  credentials?: AwsCredentialIdentityProvider;
}

/**
 * Resolve the credential provider to use, applying precedence: explicit static
 * keys → supplied provider → default node chain.
 *
 * @throws {Error} When exactly one of `accessKeyId` / `secretAccessKey` is set.
 */
export function resolveCredentialProvider(cfg: CredentialConfig): AwsCredentialIdentityProvider {
  const hasId = !!cfg.accessKeyId && cfg.accessKeyId.trim() !== "";
  const hasSecret = !!cfg.secretAccessKey && cfg.secretAccessKey.trim() !== "";
  if (hasId !== hasSecret) {
    throw new Error("bedrock: accessKeyId and secretAccessKey must be provided together");
  }
  if (hasId && hasSecret) {
    const identity: AwsCredentialIdentity = {
      accessKeyId: cfg.accessKeyId!,
      secretAccessKey: cfg.secretAccessKey!,
      ...(cfg.sessionToken ? { sessionToken: cfg.sessionToken } : {}),
    };
    return async () => identity;
  }
  return cfg.credentials ?? fromNodeProviderChain();
}
