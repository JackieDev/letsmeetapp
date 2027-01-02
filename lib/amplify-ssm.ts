import {
  GetParametersByPathCommand,
  SSMClient,
  type Parameter,
} from "@aws-sdk/client-ssm";

const BRANCH_HASH_MARKER = "-branch-";
const SECRET_KEY_PATTERN = /^[A-Z][A-Z0-9_]*$/;

export type AmplifySsmSecret = {
  value: string;
  name: string;
};

export function usesAllBranchesSecrets(branch: string): boolean {
  const normalized = branch.trim().toLowerCase();
  return normalized === "master" || normalized === "testing";
}

export function isSecretKeyName(key: string): boolean {
  return SECRET_KEY_PATTERN.test(key) && !key.startsWith("AWS_");
}

function parameterFolder(name: string, appId: string): string | null {
  const prefix = `/amplify/${appId}/`;
  if (!name.startsWith(prefix)) return null;

  const rest = name.slice(prefix.length);
  const slash = rest.indexOf("/");
  if (slash <= 0) return null;
  return rest.slice(0, slash);
}

export function secretKeyFromParameterName(name: string): string | null {
  const key = name.split("/").pop()?.trim() ?? "";
  return isSecretKeyName(key) ? key : null;
}

export function isBranchParameter(
  name: string,
  appId: string,
  branch: string
): boolean {
  const folder = parameterFolder(name, appId);
  if (!folder) return false;

  const normalizedBranch = branch.trim();
  return (
    folder === normalizedBranch ||
    folder.startsWith(`${normalizedBranch}${BRANCH_HASH_MARKER}`)
  );
}

export function isSharedParameter(name: string, appId: string): boolean {
  return name.startsWith(`/amplify/shared/${appId}/`);
}

export function selectSecretsFromParameters(
  parameters: Array<Pick<Parameter, "Name" | "Value">>,
  options: { appId: string; branch: string; keys?: readonly string[] }
): Record<string, AmplifySsmSecret> {
  const branchValues: Record<string, AmplifySsmSecret> = {};
  const sharedValues: Record<string, AmplifySsmSecret> = {};
  const allowedKeys = options.keys ? new Set(options.keys) : null;
  const includeShared = usesAllBranchesSecrets(options.branch);

  for (const parameter of parameters) {
    const name = parameter.Name?.trim();
    const value = parameter.Value?.trim();
    if (!name || !value) continue;

    const key = secretKeyFromParameterName(name);
    if (!key) continue;
    if (allowedKeys && !allowedKeys.has(key)) continue;

    if (isBranchParameter(name, options.appId, options.branch)) {
      branchValues[key] = { value, name };
      continue;
    }

    if (includeShared && isSharedParameter(name, options.appId)) {
      sharedValues[key] = { value, name };
    }
  }

  const resolved: Record<string, AmplifySsmSecret> = { ...sharedValues };
  for (const [key, secret] of Object.entries(branchValues)) {
    resolved[key] = secret;
  }
  return resolved;
}

export function secretPathRank(
  candidateKey: string,
  key: string,
  appId: string | null,
  branch: string | null
): number | null {
  if (candidateKey === key) return 0;
  if (candidateKey === `.${key}`) return 1;
  if (!appId || !branch) {
    return candidateKey.endsWith(`/${key}`) || candidateKey.endsWith(`.${key}`)
      ? 4
      : null;
  }

  if (candidateKey === `/amplify/${appId}/${branch}/${key}`) return 2;
  if (
    candidateKey.startsWith(`/amplify/${appId}/${branch}${BRANCH_HASH_MARKER}`) &&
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

async function listParametersByPath(
  client: SSMClient,
  path: string
): Promise<Parameter[]> {
  const parameters: Parameter[] = [];
  let nextToken: string | undefined;

  do {
    const response = await client.send(
      new GetParametersByPathCommand({
        Path: path,
        Recursive: true,
        WithDecryption: true,
        NextToken: nextToken,
      })
    );
    parameters.push(...(response.Parameters ?? []));
    nextToken = response.NextToken;
  } while (nextToken);

  return parameters;
}

export async function loadAmplifySsmSecrets(options: {
  appId: string;
  branch: string;
  region?: string;
  keys?: readonly string[];
}): Promise<Record<string, AmplifySsmSecret>> {
  const client = new SSMClient({
    region: options.region || process.env.AWS_REGION || "eu-west-2",
  });

  const parameters = await listParametersByPath(
    client,
    `/amplify/${options.appId}`
  );

  if (usesAllBranchesSecrets(options.branch)) {
    parameters.push(
      ...(await listParametersByPath(client, `/amplify/shared/${options.appId}`))
    );
  }

  return selectSecretsFromParameters(parameters, options);
}
