export type ActorRef = Readonly<{ id: string }>;
export type Receipt = Readonly<{ id: string; sequence: number }>;

export type Outgoing = Readonly<{
  receiver: ActorRef;
  content: string;
  inReplyTo?: string;
}>;

export type Reply = Readonly<{ type: 'reply'; content: string }>;

export type Message = Readonly<
  Outgoing & {
    id: string;
    sender: ActorRef | null;
    createdAt: number;
    causationId?: string;
    localInputId?: string;
    originalContent?: string;
    outcome?: 'reply' | 'silent' | 'discarded';
  }
>;

export type ActorContext = Readonly<{
  self: ActorRef;
  attempt: number;
  signal: AbortSignal;
  send: (operationKey: string, message: Outgoing) => Receipt;
  request: (operationKey: string, message: Outgoing) => Receipt;
  spawn: (operationKey: string, behaviorKey: string) => ActorRef;
}>;

// biome-ignore lint/suspicious/noConfusingVoidType: Async handlers with no return infer Promise<void>.
type BehaviorResult = Outgoing | Reply | Readonly<{ type: 'defer' }> | void;
export type Behavior = (message: Message, context: ActorContext) => Promise<BehaviorResult>;
export type BehaviorFactory = (self: ActorRef) => Behavior;
