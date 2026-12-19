export class ConflictError extends Error {
  override readonly name = 'ConflictError';
}

export class InvalidMessageError extends Error {
  override readonly name = 'InvalidMessageError';
}

export class SessionInUseError extends Error {
  override readonly name: string = 'SessionInUseError';
}

// Only fixed reason codes can reach delivery records and logs.
export function failureReason(error: unknown) {
  return error instanceof SessionInUseError ? 'session_in_use' : 'handler_failure';
}
