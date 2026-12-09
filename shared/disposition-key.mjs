// Ledger key of one cockpit attention item, shared by the Node store (`server/dispositions.mjs`)
// and the cockpit page (`src/cockpit.ts`) so both sides always compute the same string.
//
// The three parts are joined with "|". A part that itself contains "|" used to collide with a
// different item (`("a|b", "c")` and `("a", "b|c")` both gave `kind|a|b|c`, so claiming one
// overwrote the other's record). "%" and "|" inside a part are now percent-escaped, which makes
// the key injective; parts without those two characters keep exactly the key they always had.

function escapePart(value) {
  return String(value ?? "").replace(/[%|]/g, (ch) => (ch === "%" ? "%25" : "%7C"));
}

export function dispositionKey(kind, projectId, threadId) {
  return `${escapePart(kind)}|${escapePart(projectId)}|${escapePart(threadId)}`;
}
