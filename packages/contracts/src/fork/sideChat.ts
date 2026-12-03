import * as Schema from "effect/Schema";

import { ThreadId } from "../baseSchemas.ts";

export const ForkSideChatPromoteInput = Schema.Struct({ threadId: ThreadId });
export type ForkSideChatPromoteInput = typeof ForkSideChatPromoteInput.Type;

export class ForkSideChatError extends Schema.TaggedError<ForkSideChatError>()(
  "ForkSideChatError",
  { reason: Schema.String },
) {
  override get message(): string {
    return this.reason;
  }
}
