import nibomoSenders from "./nibomoSenders.json";

// The HTTP Lambda is close to its environment limit. Keep one sender input for both roles.
export function resolveResendSenders(configured: string): Readonly<{ billing: string; feedback: string }> {
  return configured === nibomoSenders.configured
    ? nibomoSenders
    : { billing: configured, feedback: configured };
}
