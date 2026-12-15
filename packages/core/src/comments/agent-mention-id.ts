export const AGENT_MENTION_ID_PATTERN = /^[a-z0-9][a-z0-9_-]{0,63}$/;

export function isAgentMentionId(value: string): boolean {
  return AGENT_MENTION_ID_PATTERN.test(value);
}
