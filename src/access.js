// Connector treats an empty list as unrestricted. A Weixin DM's peer is its sender.
export function accessError(access, platform = 'telegram') {
  if (!access.users?.length) return 'Set allowed sender IDs before enabling this bot.'
  if (platform === 'telegram' && !access.chats?.length) return 'Set allowed Telegram chat IDs.'
  if (access.dispatch !== undefined) return 'Remove the bot dispatcher to use chat-router.'
}

export function assertAccess(access, platform) {
  const error = accessError(access, platform)
  if (error) throw new Error(error)
}
