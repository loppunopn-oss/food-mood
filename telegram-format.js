export function escapeHtml(value) {
  return String(value).replace(/[&<>"]/gu, (char) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;',
  })[char]);
}

export function splitText(value, limit = 4096) {
  const parts = [];
  let rest = value.trim();
  while (rest.length > limit) {
    let end = limit;
    if (/[\uD800-\uDBFF]/u.test(rest[end - 1])) end--;
    const window = rest.slice(0, end);
    if (!/\s/u.test(rest[end])) {
      const boundary = window.search(/\s\S*$/u);
      if (boundary > 0) end = boundary;
    }
    parts.push(rest.slice(0, end).trimEnd());
    rest = rest.slice(end).trimStart();
  }
  if (rest) parts.push(rest);
  return parts;
}

export async function replyText(ctx, value, { heading, replyMarkup } = {}) {
  const prefix = heading ? `<b>${escapeHtml(heading)}</b>\n\n` : '';
  const parts = splitText(value, 4096 - (heading ? heading.length + 2 : 0));
  if (!parts.length && heading) parts.push('');
  let sent;
  for (const [index, part] of parts.entries()) {
    sent = await ctx.reply((index === 0 ? prefix : '') + escapeHtml(part), {
      parse_mode: 'HTML',
      link_preview_options: { is_disabled: true },
      ...(index === parts.length - 1 && replyMarkup ? { reply_markup: replyMarkup } : {}),
    });
  }
  return sent;
}
