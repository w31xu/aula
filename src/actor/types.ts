export type ActorRef = Readonly<{ id: string }>;
export type Receipt = Readonly<{ id: string; sequence: number }>;

export type Outgoing = Readonly<{
  receiver: ActorRef;
  content: string;
  inReplyTo?: string;
}>;

export type Message = Readonly<
  Outgoing & {
    id: string;
    sender: ActorRef | null;
    createdAt: number;
    causationId?: string;
  }
>;

export type ActorContext = Readonly<{
  self: ActorRef;
  signal: AbortSignal;
  send: (operationKey: string, message: Outgoing) => Receipt;
  spawn: (operationKey: string, behaviorKey: string) => ActorRef;
}>;

// biome-ignore lint/suspicious/noConfusingVoidType: Async handlers with no return infer Promise<void>.
export type Behavior = (message: Message, context: ActorContext) => Promise<Outgoing | void>;
export type BehaviorFactory = (self: ActorRef) => Behavior;
