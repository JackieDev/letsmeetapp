/** Write the full server error to stdout/stderr so Amplify can deliver it to CloudWatch. */
export function logServerError(context: string, error: unknown) {
  console.error(`[${context}]`, error);
  if (error instanceof Error && error.cause) {
    console.error(`[${context}] cause:`, error.cause);
  }
}

/** Prefer the underlying database error; Drizzle hides it on `cause`. */
export function getQueryErrorMessage(error: unknown, fallback: string): string {
  if (!(error instanceof Error)) return fallback;

  const cause = error.cause;
  if (cause instanceof Error && cause.message.trim()) {
    return cause.message;
  }

  return error.message.trim() || fallback;
}

export function isUniqueViolation(error: unknown): boolean {
  const messages: string[] = [];

  if (error instanceof Error) {
    messages.push(error.message);
    if (error.cause instanceof Error) messages.push(error.cause.message);
    const code =
      (error as { code?: string }).code ??
      (error.cause as { code?: string } | undefined)?.code;
    if (code === "23505") return true;
  }

  return messages.some((message) =>
    /duplicate key value|unique constraint/i.test(message)
  );
}
