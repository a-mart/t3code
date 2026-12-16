import * as Schema from "effect/Schema";

import { ThreadId } from "../baseSchemas.ts";

export const ForkDelegatedThreadPromoteInput = Schema.Struct({ threadId: ThreadId });
export type ForkDelegatedThreadPromoteInput = typeof ForkDelegatedThreadPromoteInput.Type;

export class ForkDelegatedThreadError extends Schema.TaggedError<ForkDelegatedThreadError>()(
  "ForkDelegatedThreadError",
  { reason: Schema.String },
) {
  override get message(): string {
    return this.reason;
  }
}
