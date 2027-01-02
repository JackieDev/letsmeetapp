const fs = require("fs");
const { execSync } = require("child_process");

const secretKeys = [
  "CLERK_SECRET_KEY",
  "NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY",
  "DATABASE_URL",
  "RESEND_API_KEY",
  "RESEND_FROM_EMAIL",
  "NEXT_PUBLIC_CLERK_BILLING_PLAN_ID",
  "NEXT_PUBLIC_CLERK_BILLING_PLAN_SLUG",
  "CLERK_WEBHOOK_SIGNING_SECRET",
  "CRON_SECRET",
  "DB_DIAGNOSTIC_SECRET",
];

const BRANCH_HASH_MARKER = "-branch-";
const SECRET_KEY_PATTERN = /^[A-Z][A-Z0-9_]*$/;

function isSecretKeyName(key) {
  return SECRET_KEY_PATTERN.test(key) && !key.startsWith("AWS_");
}

function usesAllBranchesSecrets(branch) {
  const normalized = String(branch ?? "")
    .trim()
    .toLowerCase();
  return normalized === "master" || normalized === "testing";
}

function secretKeyFromParameterName(name) {
  const key = String(name ?? "")
    .split("/")
    .pop()
    ?.trim();
  return key && isSecretKeyName(key) ? key : null;
}

function parameterFolder(name, appId) {
  const prefix = `/amplify/${appId}/`;
  if (!name.startsWith(prefix)) return null;
  const rest = name.slice(prefix.length);
  const slash = rest.indexOf("/");
  if (slash <= 0) return null;
  return rest.slice(0, slash);
}

function isBranchParameter(name, appId, branch) {
  const folder = parameterFolder(name, appId);
  if (!folder) return false;
  const normalizedBranch = String(branch ?? "").trim();
  return (
    folder === normalizedBranch ||
    folder.startsWith(`${normalizedBranch}${BRANCH_HASH_MARKER}`)
  );
}

function isSharedParameter(name, appId) {
  return name.startsWith(`/amplify/shared/${appId}/`);
}

function secretPathRank(candidateKey, key, appId, branch) {
  if (candidateKey === key) return 0;
  if (candidateKey === `.${key}`) return 1;
  if (!appId || !branch) {
    return candidateKey.endsWith(`/${key}`) || candidateKey.endsWith(`.${key}`)
      ? 4
      : null;
  }
  if (candidateKey === `/amplify/${appId}/${branch}/${key}`) return 2;
  if (
    candidateKey.startsWith(
      `/amplify/${appId}/${branch}${BRANCH_HASH_MARKER}`
    ) &&
    candidateKey.endsWith(`/${key}`)
  ) {
    return 3;
  }
  if (
    usesAllBranchesSecrets(branch) &&
    candidateKey === `/amplify/shared/${appId}/${key}`
  ) {
    return 4;
  }
  return null;
}

function lookupSecretValue(secretsObj, key) {
  const appId = process.env.AWS_APP_ID ?? null;
  const branch = process.env.AWS_BRANCH ?? null;
  let bestRank = Number.POSITIVE_INFINITY;
  let bestValue = null;

  for (const [candidateKey, value] of Object.entries(secretsObj)) {
    if (typeof value !== "string" || value.length === 0) continue;
    const rank = secretPathRank(candidateKey, key, appId, branch);
    if (rank === null || rank >= bestRank) continue;
    bestRank = rank;
    bestValue = value;
  }

  return bestValue;
}

function loadSecretsJson() {
  const raw = process.env.secrets;
  console.log(
    `process.env.secrets present: ${Boolean(raw)}, length: ${raw?.length ?? 0}`
  );

  if (!raw) return {};

  try {
    const parsed = JSON.parse(raw);
    if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
      const keys = Object.keys(parsed);
      console.log(
        keys.length > 0
          ? `Raw secrets JSON keys: ${keys.join(", ")}`
          : "Raw secrets JSON keys: (empty object)"
      );
      return parsed;
    }
    console.log("Warning: process.env.secrets JSON is not an object");
    return {};
  } catch {
    console.log("Warning: process.env.secrets is not valid JSON");
    return {};
  }
}

function awsRegion() {
  return process.env.AWS_REGION || process.env.AWS_DEFAULT_REGION || "eu-west-2";
}

function isSafeSsmPathSegment(value) {
  return typeof value === "string" && /^[A-Za-z0-9._-]+$/.test(value);
}

function listSsmParametersByPath(path) {
  try {
    const output = execSync(
      `aws ssm get-parameters-by-path --path "${path}" --recursive --with-decryption --region "${awsRegion()}" --output json`,
      { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }
    );
    const parsed = JSON.parse(output);
    return Array.isArray(parsed.Parameters) ? parsed.Parameters : [];
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.log(`SSM list failed for ${path}: ${message}`);
    return [];
  }
}

function fetchFromSsmParameter(name) {
  try {
    const value = execSync(
      `aws ssm get-parameter --name "${name}" --with-decryption --region "${awsRegion()}" --query Parameter.Value --output text`,
      { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }
    ).trim();
    return value.length > 0 ? value : null;
  } catch {
    return null;
  }
}

function selectSecretsFromParameters(parameters, appId, branch) {
  const branchValues = {};
  const sharedValues = {};
  const includeShared = usesAllBranchesSecrets(branch);

  for (const parameter of parameters) {
    const name = typeof parameter.Name === "string" ? parameter.Name.trim() : "";
    const value =
      typeof parameter.Value === "string" ? parameter.Value.trim() : "";
    if (!name || !value) continue;

    const key = secretKeyFromParameterName(name);
    if (!key) continue;

    if (isBranchParameter(name, appId, branch)) {
      branchValues[key] = { value, name };
      continue;
    }
    if (includeShared && isSharedParameter(name, appId)) {
      sharedValues[key] = { value, name };
    }
  }

  return { ...sharedValues, ...branchValues };
}

function loadFromSsmFallback() {
  const appId = process.env.AWS_APP_ID;
  const branch = process.env.AWS_BRANCH;
  if (!appId || !branch) {
    console.log(
      "SSM fallback skipped: AWS_APP_ID or AWS_BRANCH not set on build environment"
    );
    return {};
  }
  if (!isSafeSsmPathSegment(appId) || !isSafeSsmPathSegment(branch)) {
    console.log("SSM fallback skipped: AWS_APP_ID or AWS_BRANCH has an unexpected format");
    return {};
  }

  const listed = [
    ...listSsmParametersByPath(`/amplify/${appId}`),
    ...(usesAllBranchesSecrets(branch)
      ? listSsmParametersByPath(`/amplify/shared/${appId}`)
      : []),
  ];
  const selected = selectSecretsFromParameters(listed, appId, branch);
  const resolved = {};

  for (const [key, secret] of Object.entries(selected)) {
    resolved[key] = secret.value;
    console.log(`SSM fallback loaded: ${key} from ${secret.name}`);
  }

  // Exact-path fallback if listing is unavailable but GetParameter still works.
  const exactPaths = [`/amplify/${appId}/${branch}`];
  if (usesAllBranchesSecrets(branch)) {
    exactPaths.push(`/amplify/shared/${appId}`);
  }
  for (const key of secretKeys) {
    if (resolved[key]) continue;
    for (const basePath of exactPaths) {
      const value = fetchFromSsmParameter(`${basePath}/${key}`);
      if (value) {
        resolved[key] = value;
        console.log(`SSM fallback loaded: ${key} from ${basePath}/${key}`);
        break;
      }
    }
  }

  return resolved;
}

const fromSecretsJson = loadSecretsJson();
const fromSsmFallback = loadFromSsmFallback();

const discoveredKeys = new Set(secretKeys);
for (const candidateKey of Object.keys(fromSecretsJson)) {
  const key = candidateKey.includes("/")
    ? secretKeyFromParameterName(candidateKey)
    : candidateKey.replace(/^\./, "");
  if (key && isSecretKeyName(key)) discoveredKeys.add(key);
}
for (const key of Object.keys(fromSsmFallback)) {
  if (isSecretKeyName(key)) discoveredKeys.add(key);
}

const resolved = {};
for (const key of discoveredKeys) {
  const fromJson = lookupSecretValue(fromSecretsJson, key);
  const fromSsm = fromSsmFallback[key];
  const fromEnv = process.env[key];
  const value =
    fromJson ??
    fromSsm ??
    (typeof fromEnv === "string" && fromEnv.length > 0 ? fromEnv : null);
  if (value) resolved[key] = value;
}

const configuredKeys = Object.keys(resolved);
console.log(
  configuredKeys.length > 0
    ? `Configured env keys: ${configuredKeys.join(", ")}`
    : "Configured env keys: (none)"
);

const requiredKeys = ["CLERK_SECRET_KEY", "NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY"];
const missingRequired = requiredKeys.filter((key) => !resolved[key]);
if (missingRequired.length > 0) {
  console.error(
    `Missing required keys: ${missingRequired.join(", ")}.\n` +
      "Amplify Hosting Secrets often fail to inject when SSM paths do not match the branch " +
      "(see build log: 'Setting Up SSM Secrets' and SSM params Path).\n" +
      "Fix options:\n" +
      "  1. Amplify Console → Hosting → Environment variables (same key names)\n" +
      "  2. Create SSM params at /amplify/{appId}/{branch}/CLERK_SECRET_KEY\n" +
      "  3. Grant Amplify service role ssm:GetParameter* on arn:...:parameter/amplify/*"
  );
  process.exit(1);
}

if (!resolved.RESEND_API_KEY) {
  console.warn(
    "Warning: RESEND_API_KEY is not configured. Report-an-issue and group approval emails will not be sent."
  );
}

function resolvePublicAppUrl() {
  const branch = (process.env.AWS_BRANCH ?? "").trim().toLowerCase();
  if (branch === "testing") return "https://testing.letsmeet.uk";
  return "https://letsmeet.uk";
}

const publicAppUrl = resolvePublicAppUrl();
console.log(
  `NEXT_PUBLIC_APP_URL=${publicAppUrl} (branch: ${process.env.AWS_BRANCH ?? "unset"})`
);

const lines = Object.entries(resolved).map(
  ([key, value]) => `${key}=${JSON.stringify(value)}`
);

// Amplify injects these only in the build container. Persist them so SSR can
// look up /amplify/{appId}/{branch}/{KEY} in Parameter Store at runtime.
const amplifyRuntimeKeys = ["AWS_APP_ID", "AWS_BRANCH", "AWS_BRANCH_ARN"];
const persistedAmplifyKeys = [];
for (const key of amplifyRuntimeKeys) {
  const value = process.env[key];
  if (typeof value === "string" && value.length > 0) {
    lines.push(`${key}=${JSON.stringify(value)}`);
    persistedAmplifyKeys.push(key);
  }
}
console.log(
  persistedAmplifyKeys.length > 0
    ? `Persisted Amplify runtime identity: ${persistedAmplifyKeys.join(", ")}`
    : "Amplify runtime identity missing: AWS_APP_ID / AWS_BRANCH were not set on the build"
);

lines.push(
  "NEXT_PUBLIC_CLERK_BILLING_PLAN_PERIOD=annual",
  "AWS_REGION=eu-west-2",
  `NEXT_PUBLIC_APP_URL=${publicAppUrl}`,
  "NEXT_PUBLIC_CLERK_SIGN_IN_URL=/",
  "NEXT_PUBLIC_CLERK_SIGN_UP_URL=/signed-up",
  "NEXT_PUBLIC_CLERK_SIGN_IN_FORCE_REDIRECT_URL=/billing",
  "NEXT_PUBLIC_CLERK_SIGN_UP_FORCE_REDIRECT_URL=/signed-up",
  "NEXT_PUBLIC_CLERK_SIGN_IN_FALLBACK_REDIRECT_URL=/billing",
  "NEXT_PUBLIC_CLERK_SIGN_UP_FALLBACK_REDIRECT_URL=/signed-up"
);

const staticTemplate = `# Generated during Amplify build. Do not commit real secrets.
NODE_ENV=production
AWS_REGION=eu-west-2
`;

fs.writeFileSync(".env.production", `${staticTemplate}${lines.join("\n")}\n`);
console.log("Wrote secrets to .env.production");

const dbUrl = resolved.DATABASE_URL;
if (typeof dbUrl === "string" && dbUrl.length > 0) {
  try {
    console.log(`Build DATABASE host=${new URL(dbUrl).hostname}`);
  } catch {
    console.log("Build DATABASE host=(invalid URL)");
  }
} else {
  console.log("Build DATABASE host=(missing)");
}

const clerkKey = resolved.CLERK_SECRET_KEY ?? "";
console.log(
  `CLERK_SECRET_KEY prefix: ${clerkKey ? clerkKey.slice(0, 8) + "..." : "(missing)"}`
);
