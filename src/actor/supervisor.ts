import type { ActorRef, Behavior, BehaviorFactory } from './types.ts';

export function createSupervisor(factories: ReadonlyMap<string, BehaviorFactory>) {
  const instances = new Map<string, Behavior>();

  function acquire(self: ActorRef, key: string) {
    const existing = instances.get(self.id);
    if (existing) {
      return existing;
    }
    const factory = factories.get(key);
    if (!factory) {
      throw new Error('Missing behavior factory');
    }
    const behavior = factory(self);
    instances.set(self.id, behavior);
    return behavior;
  }

  return {
    acquire,
    discard(id: string) {
      instances.delete(id);
    },
  };
}
