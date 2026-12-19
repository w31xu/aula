import type { failureReason } from './failure.ts';

type Failure =
  | { operation: 'factory'; reason: 'factory_failure' }
  | { operation: 'handler'; reason: ReturnType<typeof failureReason> | 'handler_timeout' }
  | { operation: 'storage'; reason: 'storage_failure' };

// Pick fields explicitly so an exception or payload cannot be serialized by accident.
export function logFailure({ operation, reason }: Failure, actorId?: string, messageId?: string) {
  process.stderr.write(
    `${JSON.stringify({ level: 'error', operation, reason, actorId, messageId })}\n`,
  );
}
