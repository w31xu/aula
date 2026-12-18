export type ActorRef = Readonly<{ id: string }>;
export type Receipt = Readonly<{ id: string; sequence: number }>;

export type Outgoing = Readonly<{
  receiver: ActorRef;
  content: string;
  inReplyTo?: string;
}>;
