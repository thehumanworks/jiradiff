// Errors that mean "the input was wrong", as opposed to a failure of Jira or of jiradiff.

/** Bad input from the user: shown as a short message (exit code 2, HTTP 400, an MCP tool error). */
export class UsageError extends Error {}
