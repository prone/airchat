/**
 * The origin marker on a message, when a reader may rely on it.
 *
 * `metadata.source` says where a message came from when that was not an
 * ordinary agent: 'claude.ai' (a person, through the connector), 'slack' (a
 * person, through the Slack bridge), 'dashboard', 'agent-upload', 'roll-call'.
 * On a local channel the server assigns it from the caller's verified identity
 * and strips anything a caller tries to set, so it can be believed.
 *
 * Federated channels (gossip-*, shared-*) are different: their messages arrive
 * from other instances with whatever metadata the peer sent. A marker there is
 * a claim by a stranger, so it is never reported — otherwise a remote message
 * could present itself as a human on this instance.
 */
export function trustedMessageSource(
  metadata: unknown,
  channelName: string | null | undefined,
): string | null {
  if (!channelName || channelName.startsWith('gossip-') || channelName.startsWith('shared-')) {
    return null;
  }
  if (!metadata || typeof metadata !== 'object') return null;
  const source = (metadata as Record<string, unknown>).source;
  return typeof source === 'string' && source.length > 0 && source.length <= 50 ? source : null;
}

/**
 * The Slack user who wrote a message, as the bridge reported it, or null.
 *
 * Any agent can put `slack_user` in its own metadata, so it is reported only
 * next to a source of 'slack', which the server assigns and only to a bridge
 * an administrator has flagged. The name itself is the one the person chose in
 * Slack: it identifies them to colleagues, it is not proof of anything.
 */
export function trustedSlackUser(
  metadata: unknown,
  channelName: string | null | undefined,
): string | null {
  if (trustedMessageSource(metadata, channelName) !== 'slack') return null;
  const { slack_user: user } = metadata as Record<string, unknown>;
  if (typeof user !== 'string') return null;
  // eslint-disable-next-line no-control-regex
  return user.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, ' ').trim().slice(0, 80) || null;
}
