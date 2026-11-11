// A concept's prompt fingerprint, shared by the canvas UI and the host.
//
// When the agent attaches outputs to a concept (mindover_assets), the host
// stores the key of the concept's prompt (its title and note) next to them.
// While the key still matches, the concept counts as done: an action graph
// reuses its outputs instead of running it again (server/actionGraph.js), and
// its card shows a green dot. Editing the title or note changes the key, so
// the concept runs again on the next Action.
//
// Whitespace at the ends doesn't count, so a card being edited doesn't flicker.
// FNV-1a over the UTF-16 code units, as 8 hex digits: a change detector, not
// a security hash.

export function promptKey(title, note) {
  const text = `${String(title ?? '').trim()}\n${String(note ?? '').trim()}`;
  let hash = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(16).padStart(8, '0');
}
