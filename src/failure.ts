export class SessionInUseError extends Error {}

// Only fixed reason codes can reach delivery records and logs.
export function failureReason(error: unknown) {
  return error instanceof SessionInUseError ? 'session_in_use' : 'handler_failure';
}
